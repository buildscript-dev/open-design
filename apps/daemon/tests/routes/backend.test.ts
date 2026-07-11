// Route coverage for the per-project backend connection
// (/api/projects/:id/backend): the PUT/GET/DELETE lifecycle must never
// echo key material, and the test endpoint must probe <url>/rest/v1/
// server-side with the stored anon key.

import type http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { backendConfigPath, migrationHistoryPath } from '../../src/integrations/supabase.js';
import { startServer } from '../../src/server.js';

describe('project backend routes', () => {
  let server: http.Server;
  let baseUrl: string;
  let stateRoot: string;
  let priorStateRoot: string | undefined;

  beforeAll(async () => {
    const started = await startServer({ port: 0, returnServer: true }) as {
      url: string;
      server: http.Server;
    };
    baseUrl = started.url;
    server = started.server;
    stateRoot = await mkdtemp(path.join(os.tmpdir(), 'od-backend-route-'));
    priorStateRoot = process.env.OD_USER_STATE_DIR;
    process.env.OD_USER_STATE_DIR = stateRoot;
  });

  afterAll(async () => {
    if (priorStateRoot === undefined) delete process.env.OD_USER_STATE_DIR;
    else process.env.OD_USER_STATE_DIR = priorStateRoot;
    await rm(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const projectId = 'backend-route-project';
  const route = () => `${baseUrl}/api/projects/${projectId}/backend`;

  it('saves a connection, returns a redacted body, and persists secrets to the state dir', async () => {
    const saveResp = await fetch(route(), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'supabase',
        url: 'https://xyz.supabase.co/',
        anonKey: 'anon-public-key',
        serviceRoleKey: 'service-role-SECRET',
      }),
    });
    const saveBody = await saveResp.text();
    expect(saveResp.status, saveBody).toBe(200);
    expect(JSON.parse(saveBody)).toEqual({
      provider: 'supabase',
      connected: true,
      url: 'https://xyz.supabase.co',
      hasAnonKey: true,
      hasServiceRoleKey: true,
      hasAccessToken: false,
      hasOAuthApp: false,
      hasRefreshToken: false,
      projectRef: '',
    });
    expect(saveBody).not.toContain('anon-public-key');
    expect(saveBody).not.toContain('service-role-SECRET');

    const stored = JSON.parse(await readFile(backendConfigPath(projectId), 'utf8'));
    expect(stored).toEqual({
      provider: 'supabase',
      url: 'https://xyz.supabase.co',
      anonKey: 'anon-public-key',
      serviceRoleKey: 'service-role-SECRET',
    });

    const getResp = await fetch(route());
    expect(getResp.status).toBe(200);
    const getBody = await getResp.text();
    expect(JSON.parse(getBody)).toMatchObject({ connected: true, hasServiceRoleKey: true });
    expect(getBody).not.toContain('anon-public-key');
    expect(getBody).not.toContain('service-role-SECRET');
  });

  it('rejects an invalid url and a first save without an anon key', async () => {
    const badUrl = await fetch(`${baseUrl}/api/projects/backend-bad-input/backend`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'not-a-url', anonKey: 'k' }),
    });
    expect(badUrl.status).toBe(400);

    const noKey = await fetch(`${baseUrl}/api/projects/backend-bad-input/backend`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://xyz.supabase.co' }),
    });
    expect(noKey.status).toBe(400);
    expect(await noKey.text()).toMatch(/anon key/i);
  });

  it('probes <url>/rest/v1/ with the stored anon key on test', async () => {
    const realFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      expect(url).toBe('https://xyz.supabase.co/rest/v1/');
      expect((init?.headers as Record<string, string>).apikey).toBe('anon-public-key');
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const resp = await fetch(`${route()}/test`, { method: 'POST' });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true, status: 200 });
  });

  it('reports a failing probe without throwing', async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      return new Response('{"message":"nope"}', { status: 401 });
    }));

    const resp = await fetch(`${route()}/test`, { method: 'POST' });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ ok: false, status: 401 });
  });

  it('clears the connection and 400s a test on an unconfigured project', async () => {
    const clearResp = await fetch(route(), { method: 'DELETE' });
    expect(clearResp.status).toBe(200);
    expect(await clearResp.json()).toMatchObject({ connected: false, hasAnonKey: false });

    const getResp = await fetch(route());
    expect(await getResp.json()).toMatchObject({ connected: false, url: '' });

    const testResp = await fetch(`${route()}/test`, { method: 'POST' });
    expect(testResp.status).toBe(400);
  });

  it('rejects project ids that could escape the backend config directory', async () => {
    const resp = await fetch(`${baseUrl}/api/projects/${encodeURIComponent('../evil')}/backend`);
    expect(resp.status).toBe(400);
  });

  describe('management API (migrations + schema)', () => {
    const migProjectId = 'backend-migrate-project';
    const migRoute = () => `${baseUrl}/api/projects/${migProjectId}/backend`;

    const saveWithToken = async () => {
      const resp = await fetch(migRoute(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'supabase',
          url: 'https://xyz.supabase.co',
          anonKey: 'anon-public-key',
          accessToken: 'sbp_access-token-SECRET',
          projectRef: 'xyzref',
        }),
      });
      return resp;
    };

    it('redacts the access token to a boolean and echoes the project ref', async () => {
      const resp = await saveWithToken();
      const body = await resp.text();
      expect(resp.status, body).toBe(200);
      expect(JSON.parse(body)).toMatchObject({ hasAccessToken: true, projectRef: 'xyzref' });
      expect(body).not.toContain('sbp_access-token-SECRET');

      const stored = JSON.parse(await readFile(backendConfigPath(migProjectId), 'utf8'));
      expect(stored.accessToken).toBe('sbp_access-token-SECRET');
      expect(stored.projectRef).toBe('xyzref');

      // Empty-on-resave keeps the stored token, mirroring the anon key mask.
      const resave = await fetch(migRoute(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://xyz.supabase.co', accessToken: '' }),
      });
      expect((await resave.json() as { hasAccessToken: boolean }).hasAccessToken).toBe(true);
    });

    it('runs a migration through the Management API and records history', async () => {
      await saveWithToken();
      const realFetch = globalThis.fetch;
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url.startsWith(baseUrl)) return realFetch(input, init);
        expect(url).toBe('https://api.supabase.com/v1/projects/xyzref/database/query');
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sbp_access-token-SECRET');
        expect(JSON.parse(String(init?.body))).toEqual({ query: 'create table notes (id uuid primary key)' });
        return new Response('[]', { status: 201, headers: { 'content-type': 'application/json' } });
      });
      vi.stubGlobal('fetch', fetchMock);

      const resp = await fetch(`${migRoute()}/migrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: 'create table notes (id uuid primary key)', name: 'create-notes' }),
      });
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ ok: true, result: [] });

      const history = JSON.parse(await readFile(migrationHistoryPath(migProjectId), 'utf8'));
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        name: 'create-notes',
        sql: 'create table notes (id uuid primary key)',
        ok: true,
      });
      expect(history[0].sqlHash).toMatch(/^[0-9a-f]{64}$/);
      expect(typeof history[0].timestamp).toBe('string');
    });

    it('reports a failed migration and appends it to the history', async () => {
      const realFetch = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url.startsWith(baseUrl)) return realFetch(input, init);
        return new Response('{"message":"syntax error at or near \\"tabel\\""}', { status: 400 });
      }));

      const resp = await fetch(`${migRoute()}/migrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: 'create tabel broken ()' }),
      });
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ ok: false, error: 'syntax error at or near "tabel"' });

      const listResp = await fetch(`${migRoute()}/migrations`);
      const history = await listResp.json() as Array<Record<string, unknown>>;
      expect(history).toHaveLength(2);
      expect(history[1]).toMatchObject({ ok: false, error: 'syntax error at or near "tabel"' });
      expect(JSON.stringify(history)).not.toContain('sbp_access-token-SECRET');
    });

    it('returns the public schema as tables/columns', async () => {
      const realFetch = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url.startsWith(baseUrl)) return realFetch(input, init);
        expect(url).toBe('https://api.supabase.com/v1/projects/xyzref/database/query');
        expect(String(init?.body)).toContain('information_schema.columns');
        return new Response(JSON.stringify([
          { table_name: 'notes', column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
          { table_name: 'notes', column_name: 'body', data_type: 'text', is_nullable: 'YES' },
          { table_name: 'users', column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }));

      const resp = await fetch(`${migRoute()}/schema`);
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({
        ok: true,
        tables: [
          {
            name: 'notes',
            columns: [
              { name: 'id', type: 'uuid', nullable: false },
              { name: 'body', type: 'text', nullable: true },
            ],
          },
          { name: 'users', columns: [{ name: 'id', type: 'uuid', nullable: false }] },
        ],
      });
    });

    it('400s migrate and schema when no access token/project ref is saved', async () => {
      const bare = `${baseUrl}/api/projects/backend-no-token/backend`;
      await fetch(bare, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://abc.supabase.co', anonKey: 'k' }),
      });
      const migrate = await fetch(`${bare}/migrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: 'select 1' }),
      });
      expect(migrate.status).toBe(400);
      const schema = await fetch(`${bare}/schema`);
      expect(schema.status).toBe(400);
    });
  });

  describe('OAuth connect + provision', () => {
    const oauthId = 'backend-oauth-project';
    const oauthRoute = () => `${baseUrl}/api/projects/${oauthId}/backend`;

    it('saves the OAuth app, redacts the secret, and reports hasOAuthApp', async () => {
      const resp = await fetch(`${oauthRoute()}/oauth/app`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: 'client-public-id', clientSecret: 'client-SECRET' }),
      });
      const text = await resp.text();
      expect(resp.status, text).toBe(200);
      expect(JSON.parse(text)).toMatchObject({ hasOAuthApp: true, hasRefreshToken: false });
      expect(text).not.toContain('client-SECRET');

      const status = await fetch(`${oauthRoute()}/oauth/status`);
      expect(await status.json()).toEqual({ hasOAuthApp: true, hasRefreshToken: false, pending: false });
    });

    it('start requires the OAuth app and returns a PKCE authorize URL', async () => {
      const noApp = await fetch(`${baseUrl}/api/projects/backend-no-oauth/backend/oauth/start`, {
        method: 'POST',
      });
      expect(noApp.status).toBe(400);

      const started = await fetch(`${oauthRoute()}/oauth/start`, { method: 'POST' });
      expect(started.status).toBe(200);
      const body = await started.json() as { authorizeUrl: string; redirectUri: string };
      const authUrl = new URL(body.authorizeUrl);
      expect(authUrl.origin + authUrl.pathname).toBe('https://api.supabase.com/v1/oauth/authorize');
      expect(authUrl.searchParams.get('client_id')).toBe('client-public-id');
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authUrl.searchParams.get('redirect_uri')).toBe(body.redirectUri);
      expect(body.redirectUri).toMatch(/\/api\/backend\/oauth\/callback$/);

      // The flow is now pending until the callback fires.
      expect(await (await fetch(`${oauthRoute()}/oauth/status`)).json()).toMatchObject({ pending: true });
    });

    it('links an existing project and writes its keys into the connection', async () => {
      const linkId = 'backend-link-project';
      const linkRoute = `${baseUrl}/api/projects/${linkId}/backend`;
      // Seed an access token (as a completed OAuth connect would).
      await fetch(linkRoute, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://placeholder.supabase.co', anonKey: 'seed', accessToken: 'sbp_tok', projectRef: 'old' }),
      });

      const realFetch = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url.startsWith(baseUrl)) return realFetch(input, init);
        expect(url).toBe('https://api.supabase.com/v1/projects/newref/api-keys');
        return new Response(JSON.stringify([
          { name: 'anon', api_key: 'anon-live' },
          { name: 'service_role', api_key: 'srk-live' },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }));

      const resp = await fetch(`${linkRoute}/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'link', projectRef: 'newref' }),
      });
      expect(resp.status).toBe(200);
      const body = await resp.json() as { ok: boolean; projectRef: string; connection: { url: string; hasAnonKey: boolean } };
      expect(body).toMatchObject({ ok: true, projectRef: 'newref' });
      expect(body.connection).toMatchObject({ url: 'https://newref.supabase.co', hasAnonKey: true });
      expect(JSON.stringify(body)).not.toContain('anon-live'); // redacted
    });

    it('provision requires a mode', async () => {
      const resp = await fetch(`${oauthRoute()}/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(resp.status).toBe(400);
    });
  });

  describe('managed migrations', () => {
    const mmId = 'backend-managed-mig';

    it('adds, applies, and rolls back a versioned migration over HTTP', async () => {
      const mmRoute = `${baseUrl}/api/projects/${mmId}/backend`;
      // Seed a connection with a project ref + access token.
      await fetch(mmRoute, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://ref.supabase.co', anonKey: 'k', accessToken: 'sbp_tok', projectRef: 'ref' }),
      });

      const add = await fetch(`${mmRoute}/managed-migrations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'create-notes', upSql: 'create table notes()', downSql: 'drop table notes' }),
      });
      expect(add.status).toBe(200);
      expect(await add.json()).toMatchObject({ id: 1, name: 'create-notes' });

      // Stub the Management API query endpoint for apply + rollback.
      const realFetch = globalThis.fetch;
      const queries: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url.startsWith(baseUrl)) return realFetch(input, init);
        expect(url).toBe('https://api.supabase.com/v1/projects/ref/database/query');
        queries.push(JSON.parse(String(init?.body)).query);
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }));

      const apply = await fetch(`${mmRoute}/managed-migrations/apply`, { method: 'POST' });
      expect(apply.status).toBe(200);
      expect(await apply.json()).toEqual({ applied: [1] });
      expect(queries).toContain('create table notes()');

      const rollback = await fetch(`${mmRoute}/managed-migrations/rollback`, { method: 'POST' });
      expect(rollback.status).toBe(200);
      expect(await rollback.json()).toMatchObject({ id: 1 });
      expect(queries).toContain('drop table notes');

      // Ledger shows it pending again after rollback.
      const list = await fetch(`${mmRoute}/managed-migrations`);
      const ledger = await list.json() as Array<{ id: number; appliedAt?: string }>;
      expect(ledger[0]).toMatchObject({ id: 1 });
      expect(ledger[0]!.appliedAt).toBeUndefined();
    });

    it('400s apply when no project is connected', async () => {
      const resp = await fetch(`${baseUrl}/api/projects/backend-mm-none/backend/managed-migrations/apply`, {
        method: 'POST',
      });
      expect(resp.status).toBe(400);
    });
  });

  describe('auth / edge / storage routes', () => {
    const svcId = 'backend-svc';

    it('lists edge functions (Management API) and buckets (project storage API)', async () => {
      const svcRoute = `${baseUrl}/api/projects/${svcId}/backend`;
      await fetch(svcRoute, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://ref.supabase.co',
          anonKey: 'k',
          serviceRoleKey: 'srk',
          accessToken: 'sbp_tok',
          projectRef: 'ref',
        }),
      });

      const realFetch = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url.startsWith(baseUrl)) return realFetch(input, init);
        if (url === 'https://api.supabase.com/v1/projects/ref/functions') {
          expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sbp_tok');
          return new Response(JSON.stringify([{ slug: 'hello', name: 'Hello', status: 'ACTIVE' }]), { status: 200 });
        }
        if (url === 'https://ref.supabase.co/storage/v1/bucket') {
          expect((init?.headers as Record<string, string>).apikey).toBe('srk');
          return new Response(JSON.stringify([{ id: 'avatars', name: 'avatars', public: true }]), { status: 200 });
        }
        throw new Error(`unexpected url ${url}`);
      }));

      const fns = await fetch(`${svcRoute}/functions`);
      expect(fns.status).toBe(200);
      expect(await fns.json()).toEqual([{ slug: 'hello', name: 'Hello', status: 'ACTIVE' }]);

      const buckets = await fetch(`${svcRoute}/buckets`);
      expect(buckets.status).toBe(200);
      expect(await buckets.json()).toEqual([{ id: 'avatars', name: 'avatars', public: true }]);
    });

    it('400s buckets when the project has no service-role key', async () => {
      const bare = `${baseUrl}/api/projects/backend-svc-nokey/backend`;
      await fetch(bare, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://ref.supabase.co', anonKey: 'k' }),
      });
      const buckets = await fetch(`${bare}/buckets`);
      expect(buckets.status).toBe(400);
    });
  });
});
