// Supabase Edge Functions via the Management API
// (/v1/projects/{ref}/functions): list, deploy a single-file function, delete.
// Invoke is intentionally omitted — a deployed function is just an HTTPS
// endpoint the prototype/agent calls directly, not a Management API operation.

import { managementFetch, ManagementError, type ManagementRequest } from './supabase-management.js';

export interface EdgeFunction {
  slug: string;
  name: string;
  status: string;
  version?: number;
}

type FetchOpt = Pick<ManagementRequest, 'fetchImpl'>;

function toEdgeFunction(r: Record<string, unknown>): EdgeFunction {
  return {
    slug: String(r.slug ?? ''),
    name: String(r.name ?? r.slug ?? ''),
    status: String(r.status ?? ''),
    ...(typeof r.version === 'number' ? { version: r.version } : {}),
  };
}

export async function listFunctions(
  accessToken: string,
  ref: string,
  opt: FetchOpt = {},
): Promise<EdgeFunction[]> {
  const rows = await managementFetch<Array<Record<string, unknown>>>({
    accessToken,
    path: `/v1/projects/${encodeURIComponent(ref)}/functions`,
    ...opt,
  });
  return (Array.isArray(rows) ? rows : []).map(toEdgeFunction);
}

export interface DeployFunctionInput {
  accessToken: string;
  ref: string;
  slug: string;
  name?: string;
  /** The function source (single-file Deno/TypeScript). */
  source: string;
  /** Whether the platform verifies a JWT before invoking. Defaults true. */
  verifyJwt?: boolean;
  fetchImpl?: typeof fetch;
}

export async function deployFunction(input: DeployFunctionInput): Promise<EdgeFunction> {
  if (!input.slug) throw new ManagementError('A function slug is required.', 'api-error', 400);
  if (!input.source.trim()) throw new ManagementError('Function source is required.', 'api-error', 400);
  const created = await managementFetch<Record<string, unknown>>({
    accessToken: input.accessToken,
    path: `/v1/projects/${encodeURIComponent(input.ref)}/functions`,
    method: 'POST',
    body: {
      slug: input.slug,
      name: input.name ?? input.slug,
      body: input.source,
      verify_jwt: input.verifyJwt ?? true,
    },
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  return toEdgeFunction(created);
}

export async function deleteFunction(
  accessToken: string,
  ref: string,
  slug: string,
  opt: FetchOpt = {},
): Promise<void> {
  await managementFetch({
    accessToken,
    path: `/v1/projects/${encodeURIComponent(ref)}/functions/${encodeURIComponent(slug)}`,
    method: 'DELETE',
    ...opt,
  });
}
