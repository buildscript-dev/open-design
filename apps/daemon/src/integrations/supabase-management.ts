// Thin authenticated client for the Supabase Management API
// (api.supabase.com/v1). One place owns the Bearer header, JSON parsing,
// timeout, and HTTP-status -> typed-error mapping so provision / auth-config /
// edge callers don't each re-implement it.
//
// SECURITY: the access token is sent only as the Authorization header and is
// never included in thrown error messages or logs.

const MANAGEMENT_BASE = 'https://api.supabase.com';
const DEFAULT_TIMEOUT_MS = 30_000;

export type ManagementErrorCode =
  | 'auth-failed'
  | 'not-found'
  | 'quota'
  | 'rate-limit'
  | 'api-error'
  | 'network';

export class ManagementError extends Error {
  code: ManagementErrorCode;
  status: number;

  constructor(message: string, code: ManagementErrorCode, status: number) {
    super(message);
    this.name = 'ManagementError';
    this.code = code;
    this.status = status;
  }
}

function codeForStatus(status: number): ManagementErrorCode {
  if (status === 401 || status === 403) return 'auth-failed';
  if (status === 404) return 'not-found';
  if (status === 402) return 'quota';
  if (status === 429) return 'rate-limit';
  return 'api-error';
}

export interface ManagementRequest {
  accessToken: string;
  /** Path under the API root, e.g. `/v1/organizations`, or a full URL. */
  path: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Issue one authenticated Management API request and return parsed JSON.
 *  Throws a typed `ManagementError` on HTTP failure or network error. */
export async function managementFetch<T = unknown>(req: ManagementRequest): Promise<T> {
  if (!req.accessToken) {
    throw new ManagementError('A Supabase access token is required.', 'auth-failed', 401);
  }
  const url = req.path.startsWith('http') ? req.path : `${MANAGEMENT_BASE}${req.path}`;
  const fetchImpl = req.fetchImpl ?? fetch;
  let resp: Response;
  try {
    resp = await fetchImpl(url, {
      method: req.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${req.accessToken}`,
        ...(req.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
      signal: AbortSignal.timeout(req.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new ManagementError(
      timedOut
        ? 'Supabase Management API request timed out.'
        : `Could not reach the Supabase Management API: ${err instanceof Error ? err.message : String(err)}`,
      'network',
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
    throw new ManagementError(message, codeForStatus(resp.status), resp.status);
  }
  return parsed as T;
}
