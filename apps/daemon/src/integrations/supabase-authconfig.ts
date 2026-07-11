// Supabase Auth configuration via the Management API
// (/v1/projects/{ref}/config/auth). Thin get/patch passthrough — the auth
// config is a large snake_case object (site_url, uri_allow_list, external
// provider toggles, mailer templates); rather than model all of it, we forward
// a record the caller/agent supplies and return the updated config.

import { managementFetch, type ManagementRequest } from './supabase-management.js';

type FetchOpt = Pick<ManagementRequest, 'fetchImpl'>;

export async function getAuthConfig(
  accessToken: string,
  ref: string,
  opt: FetchOpt = {},
): Promise<Record<string, unknown>> {
  return managementFetch<Record<string, unknown>>({
    accessToken,
    path: `/v1/projects/${encodeURIComponent(ref)}/config/auth`,
    ...opt,
  });
}

/** PATCH a subset of the auth config. `patch` keys are the Supabase snake_case
 *  fields (e.g. `site_url`, `uri_allow_list`, `external_google_enabled`). */
export async function updateAuthConfig(
  accessToken: string,
  ref: string,
  patch: Record<string, unknown>,
  opt: FetchOpt = {},
): Promise<Record<string, unknown>> {
  return managementFetch<Record<string, unknown>>({
    accessToken,
    path: `/v1/projects/${encodeURIComponent(ref)}/config/auth`,
    method: 'PATCH',
    body: patch,
    ...opt,
  });
}
