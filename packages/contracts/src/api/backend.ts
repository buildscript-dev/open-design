// Shared DTOs for per-project backend connections (Lovable-style backend
// integration, Claude Design parity gap 2). v1 supports Supabase only:
// the daemon stores `{ url, anonKey, serviceRoleKey?, accessToken?,
// projectRef? }` per project and injects url + anon key into generated
// prototypes. API responses NEVER echo stored keys back — clients only see
// the url + projectRef (non-secret) plus boolean `hasAnonKey` /
// `hasServiceRoleKey` / `hasAccessToken` flags. The service-role key and
// the personal access token (Management API migrations) are secrets and
// must never reach artifact files, prompts, or logs.

export type BackendProvider = 'supabase';

/** Runtime const so daemon route + `od backend` CLI validate the same list. */
export const BACKEND_PROVIDERS: readonly BackendProvider[] = ['supabase'];

/** Request body for `PUT /api/projects/:id/backend`. */
export interface BackendConnectionInput {
  /** Defaults to 'supabase' when omitted. */
  provider?: BackendProvider;
  /** Supabase project URL, e.g. https://xyzcompany.supabase.co */
  url: string;
  /** Publishable anon key. Omitted/empty keeps any previously saved key. */
  anonKey?: string;
  /** Secret. Stored at rest only; never injected into artifacts/prompts. */
  serviceRoleKey?: string;
  /**
   * Supabase personal access token (Management API). Secret — stored at
   * rest only, never echoed, never injected into artifacts/prompts.
   * Omitted/empty keeps any previously saved token.
   */
  accessToken?: string;
  /** Supabase project ref (e.g. `xyzcompany` in the dashboard URL). Non-secret. */
  projectRef?: string;
}

/**
 * Redacted view for `GET`/`PUT`/`DELETE /api/projects/:id/backend`.
 * Contains no key material by construction.
 */
export interface BackendConnectionResponse {
  provider: BackendProvider;
  connected: boolean;
  url: string;
  hasAnonKey: boolean;
  hasServiceRoleKey: boolean;
  hasAccessToken: boolean;
  /** True once the user has registered their OAuth app (client id + secret). */
  hasOAuthApp: boolean;
  /** True once an OAuth authorize exchange has stored a refresh token. */
  hasRefreshToken: boolean;
  /** Non-secret; echoed as stored. */
  projectRef: string;
}

/** Response body for `POST /api/projects/:id/backend/test`. */
export interface BackendTestResponse {
  ok: boolean;
  /** HTTP status returned by `<url>/rest/v1/` when the request completed. */
  status?: number;
  message?: string;
}

/**
 * Pure redaction helper — the single place a stored connection is turned
 * into a client-visible shape. Keys are reduced to booleans so a route
 * handler cannot accidentally leak them.
 */
export function redactBackendConnection(config: {
  url?: string | undefined;
  anonKey?: string | undefined;
  serviceRoleKey?: string | undefined;
  accessToken?: string | undefined;
  projectRef?: string | undefined;
  oauthClientId?: string | undefined;
  oauthClientSecret?: string | undefined;
  refreshToken?: string | undefined;
} | null | undefined): BackendConnectionResponse {
  const url = typeof config?.url === 'string' ? config.url : '';
  const hasAnonKey = typeof config?.anonKey === 'string' && config.anonKey.length > 0;
  const hasServiceRoleKey =
    typeof config?.serviceRoleKey === 'string' && config.serviceRoleKey.length > 0;
  const hasAccessToken =
    typeof config?.accessToken === 'string' && config.accessToken.length > 0;
  // An OAuth app needs BOTH id and secret to be usable.
  const hasOAuthApp =
    typeof config?.oauthClientId === 'string' && config.oauthClientId.length > 0 &&
    typeof config?.oauthClientSecret === 'string' && config.oauthClientSecret.length > 0;
  const hasRefreshToken =
    typeof config?.refreshToken === 'string' && config.refreshToken.length > 0;
  return {
    provider: 'supabase',
    connected: Boolean(url && hasAnonKey),
    url,
    hasAnonKey,
    hasServiceRoleKey,
    hasAccessToken,
    hasOAuthApp,
    hasRefreshToken,
    projectRef: typeof config?.projectRef === 'string' ? config.projectRef : '',
  };
}

/** Request body for `POST /api/projects/:id/backend/migrate`. */
export interface BackendMigrateInput {
  sql: string;
  /** Optional human label recorded in the migration history. */
  name?: string;
}

/** Response body for `POST /api/projects/:id/backend/migrate`. */
export interface BackendMigrateResponse {
  ok: boolean;
  /** Row set returned by the Management API when the statement produced one. */
  result?: unknown;
  error?: string;
}

/** One entry of `GET /api/projects/:id/backend/migrations` (newest last). SQL is not secret. */
export interface BackendMigrationRecord {
  name?: string;
  /** sha256 hex of the full SQL text. */
  sqlHash: string;
  /** First 2000 chars of the SQL. */
  sql: string;
  ok: boolean;
  error?: string;
  /** ISO timestamp of the attempt. */
  timestamp: string;
}

/** Response body for `GET /api/projects/:id/backend/schema` (public schema). */
export interface BackendSchemaResponse {
  ok: boolean;
  tables?: Array<{
    name: string;
    columns: Array<{ name: string; type: string; nullable: boolean }>;
  }>;
  error?: string;
}

// ---- OAuth connect (user-registered Supabase OAuth app) -------------------
// OD is local + open-source, so it cannot ship a shared client secret. The
// user registers their own Supabase OAuth app and provides client_id +
// client_secret. Both are stored at rest only; the secret NEVER appears in a
// response, prompt, or log.

/** Request body for `PUT /api/projects/:id/backend/oauth/app`. */
export interface BackendOAuthAppInput {
  clientId: string;
  /** Secret. Omitted/empty keeps any previously saved secret. */
  clientSecret?: string;
}

/** Response body for `POST /api/projects/:id/backend/oauth/start`. */
export interface BackendOAuthStartResponse {
  /** URL to open in the browser to authorize. */
  authorizeUrl: string;
  /** The redirect URI the daemon will listen on (fixed loopback). */
  redirectUri: string;
}

/** Response body for `GET /api/projects/:id/backend/oauth/status`. */
export interface BackendOAuthStatusResponse {
  hasOAuthApp: boolean;
  hasRefreshToken: boolean;
  /** True when a code exchange is currently pending (awaiting the callback). */
  pending: boolean;
}

// ---- Provision (Management API) -------------------------------------------

/** One organization from `GET /api/projects/:id/backend/orgs`. */
export interface BackendOrg {
  id: string;
  name: string;
}

/** One project from `GET /api/projects/:id/backend/projects`. */
export interface BackendProjectSummary {
  ref: string;
  name: string;
  region: string;
  status: string;
  organizationId: string;
}

/** Request body for `POST /api/projects/:id/backend/provision`.
 *  Either create a new project (organizationId + name + dbPass) or link an
 *  existing one (projectRef). */
export interface BackendProvisionInput {
  mode: 'create' | 'link';
  // create:
  organizationId?: string;
  name?: string;
  region?: string;
  /** Secret. New-project database password; stored at rest only. */
  dbPass?: string;
  plan?: string;
  // link:
  projectRef?: string;
}

/** Response body for `POST /api/projects/:id/backend/provision`. */
export interface BackendProvisionResponse {
  ok: boolean;
  /** The provisioned/linked project ref (present even if not yet healthy). */
  projectRef?: string;
  /** Terminal project status, e.g. ACTIVE_HEALTHY or COMING_UP on timeout. */
  status?: string;
  /** Redacted connection after provisioning wrote url + keys. */
  connection?: BackendConnectionResponse;
  error?: string;
}

// ---- Managed migrations (versioned ledger) --------------------------------

/** One entry of the managed-migration ledger. SQL is not secret. */
export interface ManagedMigration {
  id: number;
  name: string;
  upSql: string;
  upChecksum: string;
  downSql?: string;
  /** ISO timestamp when applied; absent = pending. */
  appliedAt?: string;
}

/** Request body for `POST /api/projects/:id/backend/managed-migrations`. */
export interface ManagedMigrationInput {
  name: string;
  upSql: string;
  downSql?: string;
}

/** Response body for `POST …/managed-migrations/apply`. */
export interface ManagedMigrationApplyResponse {
  applied: number[];
  failedAt?: number;
  error?: string;
}

// ---- Auth config / Edge functions / Storage buckets -----------------------

/** One edge function from `GET …/backend/functions`. */
export interface BackendEdgeFunction {
  slug: string;
  name: string;
  status: string;
  version?: number;
}

/** Request body for `POST …/backend/functions`. */
export interface BackendEdgeDeployInput {
  slug: string;
  name?: string;
  source: string;
  verifyJwt?: boolean;
}

/** One storage bucket from `GET …/backend/buckets`. */
export interface BackendStorageBucket {
  id: string;
  name: string;
  public: boolean;
}

/** Request body for `POST …/backend/buckets`. */
export interface BackendStorageBucketInput {
  name: string;
  public?: boolean;
}
