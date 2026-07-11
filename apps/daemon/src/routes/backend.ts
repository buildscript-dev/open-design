// Per-project backend connection routes (Lovable-style Supabase
// integration, claude-design-parity gap 2). Registered next to the deploy
// routes in server.ts — the backend connection is the runtime sibling of
// the deploy credential store, and both keep secrets in OD_USER_STATE_DIR.
//
// Responses go through `redactBackendConnection` (contracts) so key
// material never leaves the daemon; `POST …/backend/test` probes
// `<url>/rest/v1/` server-side so the browser never needs the anon key
// either.

import type { Express, Request, Response } from 'express';
import { redactBackendConnection } from '@open-design/contracts';
import {
  BackendError,
  clearBackendConfig,
  fetchBackendSchema,
  listBackendMigrations,
  mergeBackendConfig,
  readBackendConfig,
  runBackendMigration,
  testBackendConnection,
  writeBackendConfig,
  type BackendConfig,
} from '../integrations/supabase.js';
import {
  buildAuthorizeUrl,
  createOAuthState,
  createPkcePair,
  exchangeCode,
  refreshAccessToken,
  OAuthError,
} from '../integrations/supabase-oauth.js';
import { ManagementError } from '../integrations/supabase-management.js';
import {
  createProject,
  fetchProjectApiKeys,
  listOrganizations,
  listProjects,
  pollProjectHealthy,
  projectUrl,
  PROJECT_HEALTHY,
} from '../integrations/supabase-provision.js';
import {
  addManagedMigration,
  applyPendingMigrations,
  listManagedMigrations,
  rollbackLastMigration,
  MigrationError,
} from '../integrations/supabase-migrations.js';
import { getAuthConfig, updateAuthConfig } from '../integrations/supabase-authconfig.js';
import { deployFunction, listFunctions, deleteFunction } from '../integrations/supabase-edge.js';
import { createBucket, deleteBucket, listBuckets, StorageError } from '../integrations/supabase-storage.js';

// In-flight OAuth authorize flows, keyed by the anti-CSRF `state`. The callback
// (a fixed path, since the redirect URI must be registered) looks up the
// pending flow to recover which project + PKCE verifier the code belongs to.
interface PendingAuth {
  projectId: string;
  verifier: string;
  redirectUri: string;
}
const pendingAuth = new Map<string, PendingAuth>();

export interface RegisterBackendRoutesDeps {
  http: {
    sendApiError: (
      res: Response,
      status: number,
      code: string,
      message: string,
    ) => unknown;
  };
}

export function registerBackendRoutes(app: Express, ctx: RegisterBackendRoutesDeps) {
  const { sendApiError } = ctx.http;

  const handleError = (res: Response, err: unknown) => {
    if (
      err instanceof BackendError ||
      err instanceof OAuthError ||
      err instanceof ManagementError ||
      err instanceof MigrationError ||
      err instanceof StorageError
    ) {
      const code = err instanceof ManagementError && err.code === 'auth-failed' ? 'UNAUTHORIZED' : 'BAD_REQUEST';
      return sendApiError(res, err.status, code, err.message);
    }
    sendApiError(res, 500, 'INTERNAL_ERROR', String((err as Error)?.message || err));
  };

  // Resolve the project's Management-API access (token + ref), used by the
  // managed-migration apply/rollback routes.
  const requireProjectRef = async (projectId: string): Promise<string> => {
    const config = await readBackendConfig(projectId);
    if (!config.projectRef) throw new BackendError('Connect and provision a project first.', 400);
    return config.projectRef;
  };

  // Run a Management-API call with the project's access token, transparently
  // refreshing it once if Supabase rejects it as expired. Supabase rotates the
  // refresh token on use, so BOTH new tokens are persisted.
  const withAccessToken = async <T>(
    projectId: string,
    fn: (accessToken: string) => Promise<T>,
  ): Promise<T> => {
    const config = await readBackendConfig(projectId);
    if (!config.accessToken) {
      throw new BackendError('Connect your Supabase account first (OAuth).', 401);
    }
    try {
      return await fn(config.accessToken);
    } catch (err) {
      const expired = err instanceof ManagementError && err.code === 'auth-failed';
      if (!expired || !config.refreshToken || !config.oauthClientId || !config.oauthClientSecret) {
        throw err;
      }
      const tokens = await refreshAccessToken({
        clientId: config.oauthClientId,
        clientSecret: config.oauthClientSecret,
        refreshToken: config.refreshToken,
      });
      await mergeBackendConfig(projectId, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });
      return await fn(tokens.accessToken);
    }
  };

  const oauthCallbackUri = (req: Request): string =>
    `${req.protocol}://${req.get('host')}/api/backend/oauth/callback`;

  app.get('/api/projects/:id/backend', async (req, res) => {
    try {
      /** @type {import('@open-design/contracts').BackendConnectionResponse} */
      const body = redactBackendConnection(await readBackendConfig(req.params.id));
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.put('/api/projects/:id/backend', async (req, res) => {
    try {
      /** @type {import('@open-design/contracts').BackendConnectionResponse} */
      const body = redactBackendConnection(
        await writeBackendConfig(req.params.id, req.body || {}),
      );
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.delete('/api/projects/:id/backend', async (req, res) => {
    try {
      await clearBackendConfig(req.params.id);
      /** @type {import('@open-design/contracts').BackendConnectionResponse} */
      const body = redactBackendConnection(null);
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Management-API surface: agents evolve the database schema from chat via
  // `od backend migrate|schema`. Requires accessToken + projectRef; the
  // token never leaves the daemon.
  app.post('/api/projects/:id/backend/migrate', async (req, res) => {
    try {
      const config = await readBackendConfig(req.params.id);
      if (!config.accessToken || !config.projectRef) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'Migrations need a Supabase personal access token and project ref saved for this project.');
      }
      const sql = typeof req.body?.sql === 'string' ? req.body.sql : '';
      if (!sql.trim()) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'sql is required');
      }
      const name = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim() : undefined;
      /** @type {import('@open-design/contracts').BackendMigrateResponse} */
      const body = await runBackendMigration(req.params.id, config, { sql, name });
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/projects/:id/backend/migrations', async (req, res) => {
    try {
      /** @type {import('@open-design/contracts').BackendMigrationRecord[]} */
      const body = await listBackendMigrations(req.params.id);
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/projects/:id/backend/schema', async (req, res) => {
    try {
      const config = await readBackendConfig(req.params.id);
      if (!config.accessToken || !config.projectRef) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'Schema inspection needs a Supabase personal access token and project ref saved for this project.');
      }
      /** @type {import('@open-design/contracts').BackendSchemaResponse} */
      const body = await fetchBackendSchema(config);
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/projects/:id/backend/test', async (req, res) => {
    try {
      const config = await readBackendConfig(req.params.id);
      if (!config.url || !config.anonKey) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'No backend connection is configured for this project.');
      }
      /** @type {import('@open-design/contracts').BackendTestResponse} */
      const body = await testBackendConnection(config);
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---- OAuth connect (user-registered Supabase OAuth app) -----------------

  // Save the user's OAuth app credentials. Empty secret keeps the saved one
  // (mirrors the anon-key mask), so the browser never re-sends it.
  app.put('/api/projects/:id/backend/oauth/app', async (req, res) => {
    try {
      const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId.trim() : '';
      const clientSecret = typeof req.body?.clientSecret === 'string' ? req.body.clientSecret.trim() : '';
      if (!clientId) return sendApiError(res, 400, 'BAD_REQUEST', 'clientId is required');
      const config = await mergeBackendConfig(req.params.id, {
        oauthClientId: clientId,
        ...(clientSecret ? { oauthClientSecret: clientSecret } : {}),
      });
      res.json(redactBackendConnection(config));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/projects/:id/backend/oauth/status', async (req, res) => {
    try {
      const config = await readBackendConfig(req.params.id);
      const pending = [...pendingAuth.values()].some((p) => p.projectId === req.params.id);
      /** @type {import('@open-design/contracts').BackendOAuthStatusResponse} */
      const body = {
        hasOAuthApp: Boolean(config.oauthClientId && config.oauthClientSecret),
        hasRefreshToken: Boolean(config.refreshToken),
        pending,
      };
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Begin an authorize flow: mint PKCE + state, remember them, and hand back
  // the URL for the browser to open plus the redirect URI to register.
  app.post('/api/projects/:id/backend/oauth/start', async (req, res) => {
    try {
      const config = await readBackendConfig(req.params.id);
      if (!config.oauthClientId || !config.oauthClientSecret) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'Register your Supabase OAuth app (client id + secret) first.');
      }
      const { verifier, challenge } = createPkcePair();
      const state = createOAuthState();
      const redirectUri = oauthCallbackUri(req);
      pendingAuth.set(state, { projectId: req.params.id, verifier, redirectUri });
      /** @type {import('@open-design/contracts').BackendOAuthStartResponse} */
      const body = {
        authorizeUrl: buildAuthorizeUrl({ clientId: config.oauthClientId, redirectUri, state, codeChallenge: challenge }),
        redirectUri,
      };
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Fixed-path callback (the redirect URI must be stable/registered). Recovers
  // the pending flow from `state`, exchanges the code, and persists the tokens.
  app.get('/api/backend/oauth/callback', async (req, res) => {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const pending = state ? pendingAuth.get(state) : undefined;
    if (!pending || !code) {
      res.status(400).type('html').send('<p>Invalid or expired authorization. Close this tab and try again.</p>');
      return;
    }
    pendingAuth.delete(state);
    try {
      const config = await readBackendConfig(pending.projectId);
      const tokens = await exchangeCode({
        clientId: config.oauthClientId ?? '',
        clientSecret: config.oauthClientSecret ?? '',
        code,
        redirectUri: pending.redirectUri,
        codeVerifier: pending.verifier,
      });
      await mergeBackendConfig(pending.projectId, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });
      res.type('html').send('<p>Supabase connected. You can close this tab and return to Open Design.</p>');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).type('html').send(`<p>Authorization failed: ${message}. Close this tab and try again.</p>`);
    }
  });

  // ---- Provision (Management API) -----------------------------------------

  app.get('/api/projects/:id/backend/orgs', async (req, res) => {
    try {
      /** @type {import('@open-design/contracts').BackendOrg[]} */
      const body = await withAccessToken(req.params.id, (token) => listOrganizations(token));
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get('/api/projects/:id/backend/projects', async (req, res) => {
    try {
      /** @type {import('@open-design/contracts').BackendProjectSummary[]} */
      const body = await withAccessToken(req.params.id, (token) => listProjects(token));
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Create a new project (and poll to health) or link an existing one, then
  // read its keys into the connection so prototypes can use it immediately.
  app.post('/api/projects/:id/backend/provision', async (req, res) => {
    try {
      const mode = req.body?.mode === 'link' ? 'link' : req.body?.mode === 'create' ? 'create' : '';
      if (!mode) return sendApiError(res, 400, 'BAD_REQUEST', "mode must be 'create' or 'link'");

      const ref = await withAccessToken(req.params.id, async (token): Promise<string> => {
        if (mode === 'link') {
          const projectRef = typeof req.body?.projectRef === 'string' ? req.body.projectRef.trim() : '';
          if (!projectRef) throw new BackendError('projectRef is required to link a project.', 400);
          return projectRef;
        }
        const created = await createProject({
          accessToken: token,
          organizationId: String(req.body?.organizationId ?? ''),
          name: String(req.body?.name ?? ''),
          region: String(req.body?.region ?? 'us-east-1'),
          dbPass: String(req.body?.dbPass ?? ''),
          ...(req.body?.plan ? { plan: String(req.body.plan) } : {}),
        });
        return created.ref;
      });

      // Poll to health (create only; a linked project is presumably ready).
      const status = mode === 'create'
        ? await withAccessToken(req.params.id, (token) => pollProjectHealthy({ accessToken: token, ref }))
        : PROJECT_HEALTHY;

      const keys = await withAccessToken(req.params.id, (token) => fetchProjectApiKeys(token, ref));
      const patch: Partial<BackendConfig> = {
        url: projectUrl(ref),
        projectRef: ref,
        ...(keys.anonKey ? { anonKey: keys.anonKey } : {}),
        ...(keys.serviceRoleKey ? { serviceRoleKey: keys.serviceRoleKey } : {}),
      };
      const config = await mergeBackendConfig(req.params.id, patch);
      /** @type {import('@open-design/contracts').BackendProvisionResponse} */
      const body = {
        ok: status === PROJECT_HEALTHY,
        projectRef: ref,
        status,
        connection: redactBackendConnection(config),
        ...(status === PROJECT_HEALTHY ? {} : { error: `Project is still ${status}; retry once it is healthy.` }),
      };
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---- Managed migrations (versioned ledger) ------------------------------

  app.get('/api/projects/:id/backend/managed-migrations', async (req, res) => {
    try {
      /** @type {import('@open-design/contracts').ManagedMigration[]} */
      const body = await listManagedMigrations(req.params.id);
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/projects/:id/backend/managed-migrations', async (req, res) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name : '';
      const upSql = typeof req.body?.upSql === 'string' ? req.body.upSql : '';
      const downSql = typeof req.body?.downSql === 'string' ? req.body.downSql : undefined;
      /** @type {import('@open-design/contracts').ManagedMigration} */
      const body = await addManagedMigration(req.params.id, { name, upSql, downSql });
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/projects/:id/backend/managed-migrations/apply', async (req, res) => {
    try {
      const projectRef = await requireProjectRef(req.params.id);
      /** @type {import('@open-design/contracts').ManagedMigrationApplyResponse} */
      const body = await withAccessToken(req.params.id, (accessToken) =>
        applyPendingMigrations(req.params.id, { accessToken, projectRef }),
      );
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/projects/:id/backend/managed-migrations/rollback', async (req, res) => {
    try {
      const projectRef = await requireProjectRef(req.params.id);
      /** @type {import('@open-design/contracts').ManagedMigration} */
      const body = await withAccessToken(req.params.id, (accessToken) =>
        rollbackLastMigration(req.params.id, { accessToken, projectRef }),
      );
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---- Auth config --------------------------------------------------------

  app.get('/api/projects/:id/backend/auth-config', async (req, res) => {
    try {
      const projectRef = await requireProjectRef(req.params.id);
      const body = await withAccessToken(req.params.id, (accessToken) =>
        getAuthConfig(accessToken, projectRef),
      );
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.patch('/api/projects/:id/backend/auth-config', async (req, res) => {
    try {
      const patch = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
      if (!patch) return sendApiError(res, 400, 'BAD_REQUEST', 'a JSON object body is required');
      const projectRef = await requireProjectRef(req.params.id);
      const body = await withAccessToken(req.params.id, (accessToken) =>
        updateAuthConfig(accessToken, projectRef, patch),
      );
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---- Edge functions -----------------------------------------------------

  app.get('/api/projects/:id/backend/functions', async (req, res) => {
    try {
      const projectRef = await requireProjectRef(req.params.id);
      /** @type {import('@open-design/contracts').BackendEdgeFunction[]} */
      const body = await withAccessToken(req.params.id, (accessToken) =>
        listFunctions(accessToken, projectRef),
      );
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/projects/:id/backend/functions', async (req, res) => {
    try {
      const slug = typeof req.body?.slug === 'string' ? req.body.slug : '';
      const source = typeof req.body?.source === 'string' ? req.body.source : '';
      const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
      const verifyJwt = typeof req.body?.verifyJwt === 'boolean' ? req.body.verifyJwt : undefined;
      const projectRef = await requireProjectRef(req.params.id);
      /** @type {import('@open-design/contracts').BackendEdgeFunction} */
      const body = await withAccessToken(req.params.id, (accessToken) =>
        deployFunction({ accessToken, ref: projectRef, slug, source, ...(name ? { name } : {}), ...(verifyJwt !== undefined ? { verifyJwt } : {}) }),
      );
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.delete('/api/projects/:id/backend/functions/:slug', async (req, res) => {
    try {
      const projectRef = await requireProjectRef(req.params.id);
      await withAccessToken(req.params.id, (accessToken) =>
        deleteFunction(accessToken, projectRef, req.params.slug),
      );
      res.json({ ok: true });
    } catch (err) {
      handleError(res, err);
    }
  });

  // ---- Storage buckets (project service-role, not Management API) ----------

  const storageCtx = async (projectId: string) => {
    const config = await readBackendConfig(projectId);
    if (!config.url || !config.serviceRoleKey) {
      throw new BackendError('Storage needs a connected project with a service-role key.', 400);
    }
    return { url: config.url, serviceRoleKey: config.serviceRoleKey };
  };

  app.get('/api/projects/:id/backend/buckets', async (req, res) => {
    try {
      /** @type {import('@open-design/contracts').BackendStorageBucket[]} */
      const body = await listBuckets(await storageCtx(req.params.id));
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post('/api/projects/:id/backend/buckets', async (req, res) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name : '';
      const isPublic = Boolean(req.body?.public);
      const body = await createBucket(await storageCtx(req.params.id), { name, public: isPublic });
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.delete('/api/projects/:id/backend/buckets/:name', async (req, res) => {
    try {
      await deleteBucket(await storageCtx(req.params.id), req.params.name);
      res.json({ ok: true });
    } catch (err) {
      handleError(res, err);
    }
  });
}
