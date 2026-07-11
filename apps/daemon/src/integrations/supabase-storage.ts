// Supabase Storage buckets. Unlike provision/auth/edge, buckets are NOT a
// Management API resource — they live on the project's own Storage API at
// `<url>/storage/v1/bucket`, authenticated with the project service-role key
// (a secret; passed in by the route layer, never logged).

const STORAGE_TIMEOUT_MS = 15_000;

export class StorageError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'StorageError';
    this.status = status;
  }
}

export interface StorageBucket {
  id: string;
  name: string;
  public: boolean;
}

interface StorageCtx {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
}

function toBucket(r: Record<string, unknown>): StorageBucket {
  return {
    id: String(r.id ?? r.name ?? ''),
    name: String(r.name ?? r.id ?? ''),
    public: Boolean(r.public),
  };
}

async function storageFetch<T>(
  ctx: StorageCtx,
  pathPart: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  if (!ctx.url || !ctx.serviceRoleKey) {
    throw new StorageError('Storage needs the project URL and service-role key.', 400);
  }
  const base = ctx.url.replace(/\/+$/, '');
  const fetchImpl = ctx.fetchImpl ?? fetch;
  let resp: Response;
  try {
    resp = await fetchImpl(`${base}/storage/v1${pathPart}`, {
      method: init.method ?? 'GET',
      headers: {
        apikey: ctx.serviceRoleKey,
        Authorization: `Bearer ${ctx.serviceRoleKey}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
    });
  } catch (err) {
    throw new StorageError(
      `Could not reach the Supabase Storage API: ${err instanceof Error ? err.message : String(err)}`,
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
        : `Supabase Storage API responded with HTTP ${resp.status}.`;
    throw new StorageError(message, resp.status);
  }
  return parsed as T;
}

export async function listBuckets(ctx: StorageCtx): Promise<StorageBucket[]> {
  const rows = await storageFetch<Array<Record<string, unknown>>>(ctx, '/bucket');
  return (Array.isArray(rows) ? rows : []).map(toBucket);
}

export async function createBucket(
  ctx: StorageCtx,
  input: { name: string; public?: boolean },
): Promise<{ name: string }> {
  if (!input.name.trim()) throw new StorageError('A bucket name is required.', 400);
  return storageFetch<{ name: string }>(ctx, '/bucket', {
    method: 'POST',
    body: { id: input.name, name: input.name, public: Boolean(input.public) },
  });
}

export async function deleteBucket(ctx: StorageCtx, name: string): Promise<void> {
  await storageFetch(ctx, `/bucket/${encodeURIComponent(name)}`, { method: 'DELETE' });
}
