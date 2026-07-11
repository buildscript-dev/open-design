// Per-project Supabase backend connection (Lovable-style backend
// integration, specs/current/claude-design-parity.md gap 2). Mirrors the
// deploy-provider credential precedent in ../deploy.ts: config lives as a
// mode-0600 JSON file under OD_USER_STATE_DIR (default ~/.open-design),
// outside the project directory, so credentials never ship with exported
// or deployed project files.
//
// SECURITY: the anon key is publishable-by-design and is injected into the
// system prompt so generated prototypes can call the backend directly. The
// service-role key is stored at rest only — it must NEVER appear in
// artifact files, prompts, or logs. `backendPromptBlock` is the only
// prompt-facing serializer and reads url + anonKey exclusively.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  redactBackendConnection,
  type BackendConnectionResponse,
  type BackendMigrateResponse,
  type BackendMigrationRecord,
  type BackendSchemaResponse,
  type BackendTestResponse,
} from '@open-design/contracts';

export interface BackendConfig {
  provider: 'supabase';
  url: string;
  anonKey: string;
  serviceRoleKey?: string | undefined;
  /** Supabase personal access token (Management API). Secret at rest only. */
  accessToken?: string | undefined;
  /** Supabase project ref for Management API calls. Non-secret. */
  projectRef?: string | undefined;
  // ---- OAuth app connection (user-registered Supabase OAuth app) ----
  // The user registers their own OAuth app because OD is local + open-source
  // and cannot ship a shared client secret. These populate the connection
  // incrementally: app creds first, tokens after the authorize callback, then
  // url/anonKey once a project is provisioned or linked.
  /** OAuth app client id. Identifier, kept out of prompts but not a secret. */
  oauthClientId?: string | undefined;
  /** OAuth app client secret. Secret at rest only. */
  oauthClientSecret?: string | undefined;
  /** Management API refresh token from the OAuth exchange. Secret at rest only. */
  refreshToken?: string | undefined;
}

/** Config keys that hold secrets — never serialize these into prompts or the
 *  redacted client response. Enforced by the redaction layer + prompt block. */
export const BACKEND_SECRET_KEYS = [
  'serviceRoleKey',
  'accessToken',
  'oauthClientSecret',
  'refreshToken',
] as const satisfies readonly (keyof BackendConfig)[];

export class BackendError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'BackendError';
    this.status = status;
  }
}

const EMPTY_CONFIG: BackendConfig = { provider: 'supabase', url: '', anonKey: '' };
const TEST_TIMEOUT_MS = 5_000;
const MIGRATE_TIMEOUT_MS = 30_000;
const MIGRATION_SQL_PREVIEW_CHARS = 2_000;
// ponytail: unbounded history would grow forever; keep the last 500 attempts.
const MIGRATION_HISTORY_MAX = 500;

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

// Project ids come from URL params; refuse anything that could escape the
// backend config directory before it is used as a file name.
function assertSafeProjectId(projectId: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(projectId) || projectId === '.' || projectId === '..') {
    throw new BackendError('invalid project id', 400);
  }
  return projectId;
}

export function backendConfigPath(projectId: string): string {
  const base = process.env.OD_USER_STATE_DIR || path.join(os.homedir(), '.open-design');
  return path.join(base, 'backend', `${assertSafeProjectId(projectId)}.json`);
}

export async function readBackendConfig(projectId: string): Promise<BackendConfig> {
  try {
    const raw = await readFile(backendConfigPath(projectId), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      provider: 'supabase',
      url: typeof parsed.url === 'string' ? parsed.url : '',
      anonKey: typeof parsed.anonKey === 'string' ? parsed.anonKey : '',
      ...(typeof parsed.serviceRoleKey === 'string' && parsed.serviceRoleKey
        ? { serviceRoleKey: parsed.serviceRoleKey }
        : {}),
      ...(typeof parsed.accessToken === 'string' && parsed.accessToken
        ? { accessToken: parsed.accessToken }
        : {}),
      ...(typeof parsed.projectRef === 'string' && parsed.projectRef
        ? { projectRef: parsed.projectRef }
        : {}),
      ...(typeof parsed.oauthClientId === 'string' && parsed.oauthClientId
        ? { oauthClientId: parsed.oauthClientId }
        : {}),
      ...(typeof parsed.oauthClientSecret === 'string' && parsed.oauthClientSecret
        ? { oauthClientSecret: parsed.oauthClientSecret }
        : {}),
      ...(typeof parsed.refreshToken === 'string' && parsed.refreshToken
        ? { refreshToken: parsed.refreshToken }
        : {}),
    };
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') return { ...EMPTY_CONFIG };
    throw err;
  }
}

// Low-level writer: persist the full config object with locked-down perms.
// Both the validated `writeBackendConfig` (manual paste) and the incremental
// `mergeBackendConfig` (OAuth/provision flow) funnel through here so the 0600
// mode is enforced in exactly one place.
async function writeBackendConfigFile(projectId: string, config: BackendConfig): Promise<void> {
  const file = backendConfigPath(projectId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best effort on filesystems that do not support chmod.
  }
}

// Merge a partial patch into the stored config WITHOUT the url/anonKey
// requirement. The OAuth flow populates a connection in stages — app creds,
// then tokens, then the provisioned project's url/keys — so intermediate
// states legitimately have no url/anonKey yet. `undefined` patch values are
// ignored (they never clear a saved field); pass an empty string to clear.
export async function mergeBackendConfig(
  projectId: string,
  patch: Partial<Omit<BackendConfig, 'provider'>>,
): Promise<BackendConfig> {
  const current = await readBackendConfig(projectId);
  const next: BackendConfig = { ...current, provider: 'supabase' };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) (next as unknown as Record<string, unknown>)[key] = value;
  }
  await writeBackendConfigFile(projectId, next);
  return next;
}

function normalizeBackendUrl(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!trimmed) throw new BackendError('Supabase project URL is required.');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BackendError('Supabase project URL must be a valid http(s) URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BackendError('Supabase project URL must be a valid http(s) URL.');
  }
  return trimmed;
}

// projectRef becomes a URL path segment of the Management API call; refuse
// anything that is not a plain supabase ref shape.
function normalizeProjectRef(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed && !/^[a-z0-9-]{1,63}$/i.test(trimmed)) {
    throw new BackendError('Supabase project ref may only contain letters, digits, and dashes.');
  }
  return trimmed;
}

export async function writeBackendConfig(
  projectId: string,
  input: {
    url?: unknown;
    anonKey?: unknown;
    serviceRoleKey?: unknown;
    accessToken?: unknown;
    projectRef?: unknown;
    provider?: unknown;
  },
): Promise<BackendConfig> {
  if (input.provider !== undefined && input.provider !== 'supabase') {
    throw new BackendError('unsupported backend provider');
  }
  const current = await readBackendConfig(projectId);
  const anonKeyInput = typeof input.anonKey === 'string' ? input.anonKey.trim() : '';
  const serviceRoleKeyInput =
    typeof input.serviceRoleKey === 'string' ? input.serviceRoleKey.trim() : '';
  const accessTokenInput =
    typeof input.accessToken === 'string' ? input.accessToken.trim() : '';
  const projectRefInput = normalizeProjectRef(input.projectRef);
  const next: BackendConfig = {
    provider: 'supabase',
    url: normalizeBackendUrl(input.url ?? current.url),
    // Empty/omitted key inputs keep any previously saved key, mirroring
    // how deploy keeps a saved token when the client sends its mask.
    anonKey: anonKeyInput || current.anonKey,
    ...(serviceRoleKeyInput || current.serviceRoleKey
      ? { serviceRoleKey: serviceRoleKeyInput || current.serviceRoleKey }
      : {}),
    ...(accessTokenInput || current.accessToken
      ? { accessToken: accessTokenInput || current.accessToken }
      : {}),
    ...(projectRefInput || current.projectRef
      ? { projectRef: projectRefInput || current.projectRef }
      : {}),
  };
  if (!next.anonKey) throw new BackendError('Supabase anon key is required.');
  // Preserve any OAuth-app/token fields already saved (manual paste must not
  // wipe an existing OAuth connection).
  const merged: BackendConfig = {
    ...next,
    ...(current.oauthClientId ? { oauthClientId: current.oauthClientId } : {}),
    ...(current.oauthClientSecret ? { oauthClientSecret: current.oauthClientSecret } : {}),
    ...(current.refreshToken ? { refreshToken: current.refreshToken } : {}),
  };
  await writeBackendConfigFile(projectId, merged);
  return merged;
}

export async function clearBackendConfig(projectId: string): Promise<void> {
  await rm(backendConfigPath(projectId), { force: true });
  await rm(migrationHistoryPath(projectId), { force: true });
}

// ---- Management API (migrations + schema) ---------------------------------
// Requires accessToken + projectRef. The personal access token is a secret:
// it is read here exclusively, sent only as the Bearer header to
// api.supabase.com, and never logged, echoed, or serialized into prompts.

export function migrationHistoryPath(projectId: string): string {
  const base = process.env.OD_USER_STATE_DIR || path.join(os.homedir(), '.open-design');
  return path.join(base, 'backend', `${assertSafeProjectId(projectId)}.migrations.json`);
}

export async function listBackendMigrations(projectId: string): Promise<BackendMigrationRecord[]> {
  try {
    const parsed = JSON.parse(await readFile(migrationHistoryPath(projectId), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') return [];
    throw err;
  }
}

async function appendBackendMigration(
  projectId: string,
  record: BackendMigrationRecord,
): Promise<void> {
  const history = [...(await listBackendMigrations(projectId)), record]
    .slice(-MIGRATION_HISTORY_MAX);
  const file = migrationHistoryPath(projectId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(history, null, 2)}\n`, { mode: 0o600 });
}

function requireManagementAccess(config: BackendConfig): { accessToken: string; projectRef: string } {
  if (!config.accessToken || !config.projectRef) {
    throw new BackendError(
      'Database migrations need a Supabase personal access token and project ref. Save them in the backend connection first.',
    );
  }
  return { accessToken: config.accessToken, projectRef: config.projectRef };
}

// Run one SQL text against the Supabase Management API query endpoint.
// Returns the parsed row set on success; throws BackendError on HTTP/network
// failure with a message that never contains the access token.
async function managementQuery(config: BackendConfig, sql: string): Promise<unknown> {
  const { accessToken, projectRef } = requireManagementAccess(config);
  let resp: Response;
  try {
    resp = await fetch(
      `https://api.supabase.com/v1/projects/${encodeURIComponent(projectRef)}/database/query`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query: sql }),
        signal: AbortSignal.timeout(MIGRATE_TIMEOUT_MS),
      },
    );
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new BackendError(
      timedOut
        ? `Supabase Management API did not respond within ${MIGRATE_TIMEOUT_MS / 1000}s.`
        : `Could not reach the Supabase Management API: ${err instanceof Error ? err.message : String(err)}`,
      502,
    );
  }
  const text = await resp.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!resp.ok) {
    const message =
      parsed && typeof parsed === 'object' && typeof (parsed as { message?: unknown }).message === 'string'
        ? (parsed as { message: string }).message
        : `Supabase Management API responded with HTTP ${resp.status}.`;
    throw new BackendError(message, 400);
  }
  return parsed;
}

/** Run a migration and record the attempt (success or failure) in the per-project history. */
export async function runBackendMigration(
  projectId: string,
  config: BackendConfig,
  input: { sql: string; name?: string | undefined },
): Promise<BackendMigrateResponse> {
  const sql = input.sql;
  const base = {
    ...(input.name ? { name: input.name } : {}),
    sqlHash: createHash('sha256').update(sql).digest('hex'),
    sql: sql.slice(0, MIGRATION_SQL_PREVIEW_CHARS),
    timestamp: new Date().toISOString(),
  };
  try {
    const result = await managementQuery(config, sql);
    await appendBackendMigration(projectId, { ...base, ok: true });
    return { ok: true, ...(result === null ? {} : { result }) };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await appendBackendMigration(projectId, { ...base, ok: false, error });
    return { ok: false, error };
  }
}

// Fixed introspection query: every public-schema column, ordered so rows
// group cleanly into tables.
const SCHEMA_SQL = `select table_name, column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'public'
order by table_name, ordinal_position`;

export async function fetchBackendSchema(config: BackendConfig): Promise<BackendSchemaResponse> {
  let rows: unknown;
  try {
    rows = await managementQuery(config, SCHEMA_SQL);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const tables: NonNullable<BackendSchemaResponse['tables']> = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const r = row as Record<string, unknown>;
    const tableName = typeof r.table_name === 'string' ? r.table_name : '';
    if (!tableName) continue;
    let table = tables[tables.length - 1];
    if (!table || table.name !== tableName) {
      table = { name: tableName, columns: [] };
      tables.push(table);
    }
    table.columns.push({
      name: String(r.column_name ?? ''),
      type: String(r.data_type ?? ''),
      nullable: r.is_nullable === 'YES',
    });
  }
  return { ok: true, tables };
}

export function publicBackendConfig(config: Partial<BackendConfig> | null | undefined): BackendConnectionResponse {
  return redactBackendConnection(config);
}

// Server-side connectivity probe: Supabase's PostgREST root answers
// `GET <url>/rest/v1/` when the apikey header carries a valid anon key.
export async function testBackendConnection(config: Pick<BackendConfig, 'url' | 'anonKey'>): Promise<BackendTestResponse> {
  if (!config.url || !config.anonKey) {
    return { ok: false, message: 'No backend connection is configured.' };
  }
  try {
    const resp = await fetch(`${config.url.replace(/\/+$/, '')}/rest/v1/`, {
      headers: {
        apikey: config.anonKey,
        Authorization: `Bearer ${config.anonKey}`,
      },
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    return {
      ok: resp.ok,
      status: resp.status,
      ...(resp.ok ? {} : { message: `Supabase responded with HTTP ${resp.status}.` }),
    };
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    return {
      ok: false,
      message: timedOut
        ? `Supabase did not respond within ${TEST_TIMEOUT_MS / 1000}s.`
        : `Could not reach Supabase: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// The ONLY prompt-facing serializer for a backend connection. Reads url +
// anonKey (plus presence-only checks of accessToken/projectRef) — the
// service-role key and access token values must never enter a prompt.
export function backendPromptBlock(
  config: Partial<BackendConfig> | null | undefined,
  projectId?: string,
): string | null {
  if (!config?.url || !config.anonKey) return null;
  const id = projectId || '<project-id>';
  // Presence check only — the token value itself never enters the prompt.
  const migrations = config.accessToken && config.projectRef
    ? `

Database migrations are enabled for this backend (Supabase Management API). You can evolve the database schema yourself:
- Run a SQL migration: \`od backend migrate --project ${id} --name <migration-name> --sql-file -\` with the SQL piped on stdin (heredoc).
- Inspect the current schema: \`od backend schema --project ${id} --json\`.
- Every new table MUST have Row Level Security enabled (\`alter table ... enable row level security\`) plus explicit policies — the prototype talks to the database with the anon key, so tables without RLS policies are either wide open or unreadable.`
    : '';
  return `## Project backend (Supabase)

<project-backend>
provider: supabase
url: ${config.url}
anonKey: ${config.anonKey}
</project-backend>

This project is connected to the Supabase backend above. When the prototype needs persistence, auth, or CRUD, wire it against this backend instead of mocking data:
- In single-file HTML artifacts load the client via CDN ESM: \`import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'\` inside a \`<script type="module">\`.
- Create the client with the exact values above: \`const supabase = createClient(url, anonKey)\`.
- The anon key is publishable by design; embedding it in the artifact is expected. Never embed any other key, token, or secret.${migrations}`;
}
