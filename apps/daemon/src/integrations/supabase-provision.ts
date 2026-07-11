// Supabase project provisioning via the Management API: list orgs/projects,
// create a project and poll it to health, or link an existing one, then read
// back the anon + service-role keys. Pure over an injectable fetch/sleep so it
// unit-tests without the network. Orchestration (persisting the result into the
// backend config) belongs to the route layer.

import { managementFetch, ManagementError, type ManagementRequest } from './supabase-management.js';

export interface SupabaseOrg {
  id: string;
  name: string;
}

export interface SupabaseProjectSummary {
  ref: string;
  name: string;
  region: string;
  status: string;
  organizationId: string;
}

/** Supabase's "healthy and ready" project status. */
export const PROJECT_HEALTHY = 'ACTIVE_HEALTHY';

type FetchOpt = Pick<ManagementRequest, 'fetchImpl'>;

export async function listOrganizations(
  accessToken: string,
  opt: FetchOpt = {},
): Promise<SupabaseOrg[]> {
  const rows = await managementFetch<Array<Record<string, unknown>>>({
    accessToken,
    path: '/v1/organizations',
    ...opt,
  });
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    id: String(r.id ?? ''),
    name: String(r.name ?? ''),
  }));
}

function toProjectSummary(r: Record<string, unknown>): SupabaseProjectSummary {
  return {
    ref: String(r.id ?? r.ref ?? ''),
    name: String(r.name ?? ''),
    region: String(r.region ?? ''),
    status: String(r.status ?? ''),
    organizationId: String(r.organization_id ?? r.organizationId ?? ''),
  };
}

export async function listProjects(
  accessToken: string,
  opt: FetchOpt = {},
): Promise<SupabaseProjectSummary[]> {
  const rows = await managementFetch<Array<Record<string, unknown>>>({
    accessToken,
    path: '/v1/projects',
    ...opt,
  });
  return (Array.isArray(rows) ? rows : []).map(toProjectSummary);
}

export interface CreateProjectInput {
  accessToken: string;
  organizationId: string;
  name: string;
  region: string;
  /** Database password for the new project. Secret — never logged. */
  dbPass: string;
  /** Supabase plan; defaults to the org's free tier when omitted. */
  plan?: string;
  fetchImpl?: typeof fetch;
}

export async function createProject(input: CreateProjectInput): Promise<SupabaseProjectSummary> {
  if (!input.organizationId) throw new ManagementError('An organization id is required.', 'api-error', 400);
  if (!input.name) throw new ManagementError('A project name is required.', 'api-error', 400);
  if (!input.dbPass) throw new ManagementError('A database password is required.', 'api-error', 400);
  const created = await managementFetch<Record<string, unknown>>({
    accessToken: input.accessToken,
    path: '/v1/projects',
    method: 'POST',
    body: {
      name: input.name,
      organization_id: input.organizationId,
      region: input.region,
      db_pass: input.dbPass,
      ...(input.plan ? { plan: input.plan } : {}),
    },
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  return toProjectSummary(created);
}

export async function getProjectStatus(
  accessToken: string,
  ref: string,
  opt: FetchOpt = {},
): Promise<string> {
  const project = await managementFetch<Record<string, unknown>>({
    accessToken,
    path: `/v1/projects/${encodeURIComponent(ref)}`,
    ...opt,
  });
  return String(project.status ?? '');
}

export interface PollHealthyInput {
  accessToken: string;
  ref: string;
  fetchImpl?: typeof fetch;
  /** Max poll attempts before giving up. */
  maxAttempts?: number;
  intervalMs?: number;
  /** Injectable delay; defaults to real setTimeout. Tests pass a no-op. */
  sleepImpl?: (ms: number) => Promise<void>;
}

/** Poll a freshly created project until it reaches ACTIVE_HEALTHY. Returns the
 *  terminal status; throws `not-found`/api errors through. On timeout returns
 *  the last non-healthy status so the caller keeps the ref and can retry rather
 *  than losing a created project. */
export async function pollProjectHealthy(input: PollHealthyInput): Promise<string> {
  const maxAttempts = input.maxAttempts ?? 60;
  const intervalMs = input.intervalMs ?? 5_000;
  const sleep = input.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let status = '';
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    status = await getProjectStatus(input.accessToken, input.ref, {
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
    if (status === PROJECT_HEALTHY) return status;
    await sleep(intervalMs);
  }
  return status;
}

export interface ProjectApiKeys {
  anonKey: string;
  serviceRoleKey: string;
}

/** Read a project's anon + service-role keys. The Management API returns an
 *  array of `{ name, api_key }`; both `api_key` and `apiKey` field spellings
 *  are tolerated. */
export async function fetchProjectApiKeys(
  accessToken: string,
  ref: string,
  opt: FetchOpt = {},
): Promise<ProjectApiKeys> {
  const rows = await managementFetch<Array<Record<string, unknown>>>({
    accessToken,
    path: `/v1/projects/${encodeURIComponent(ref)}/api-keys`,
    ...opt,
  });
  const keyFor = (name: string): string => {
    const row = (Array.isArray(rows) ? rows : []).find((r) => r.name === name);
    if (!row) return '';
    return String(row.api_key ?? row.apiKey ?? '');
  };
  return { anonKey: keyFor('anon'), serviceRoleKey: keyFor('service_role') };
}

/** The project URL Supabase serves from a ref. */
export function projectUrl(ref: string): string {
  return `https://${ref}.supabase.co`;
}
