// auth-config / edge / storage modules over a stubbed fetch (no network).

import { describe, expect, it, vi } from 'vitest';
import { getAuthConfig, updateAuthConfig } from '../../src/integrations/supabase-authconfig.js';
import { deployFunction, listFunctions, deleteFunction } from '../../src/integrations/supabase-edge.js';
import { createBucket, listBuckets, StorageError } from '../../src/integrations/supabase-storage.js';
import { ManagementError } from '../../src/integrations/supabase-management.js';

function stub(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  });
  return { fetchImpl: fn as unknown as typeof fetch, calls };
}

describe('auth-config', () => {
  it('gets the auth config', async () => {
    const { fetchImpl, calls } = stub(200, { site_url: 'https://app.example', external_google_enabled: true });
    const cfg = await getAuthConfig('t', 'ref', { fetchImpl });
    expect(cfg).toMatchObject({ site_url: 'https://app.example' });
    expect(calls[0]!.url).toBe('https://api.supabase.com/v1/projects/ref/config/auth');
  });

  it('patches the auth config', async () => {
    const { fetchImpl, calls } = stub(200, { site_url: 'https://new.example' });
    await updateAuthConfig('t', 'ref', { site_url: 'https://new.example' }, { fetchImpl });
    expect(calls[0]!.init.method).toBe('PATCH');
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ site_url: 'https://new.example' });
  });
});

describe('edge functions', () => {
  it('lists functions', async () => {
    const { fetchImpl } = stub(200, [{ slug: 'hello', name: 'Hello', status: 'ACTIVE', version: 3 }]);
    expect(await listFunctions('t', 'ref', { fetchImpl })).toEqual([
      { slug: 'hello', name: 'Hello', status: 'ACTIVE', version: 3 },
    ]);
  });

  it('deploys a single-file function with verify_jwt default true', async () => {
    const { fetchImpl, calls } = stub(201, { slug: 'hello', name: 'Hello', status: 'ACTIVE' });
    const fn = await deployFunction({ accessToken: 't', ref: 'ref', slug: 'hello', source: 'export default () => {}', fetchImpl });
    expect(fn.slug).toBe('hello');
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body).toMatchObject({ slug: 'hello', name: 'hello', verify_jwt: true });
    expect(body.body).toContain('export default');
  });

  it('rejects an empty slug or source', async () => {
    await expect(deployFunction({ accessToken: 't', ref: 'r', slug: '', source: 'x' })).rejects.toBeInstanceOf(ManagementError);
    await expect(deployFunction({ accessToken: 't', ref: 'r', slug: 's', source: '  ' })).rejects.toBeInstanceOf(ManagementError);
  });

  it('deletes a function', async () => {
    const { fetchImpl, calls } = stub(200, {});
    await deleteFunction('t', 'ref', 'hello', { fetchImpl });
    expect(calls[0]!.init.method).toBe('DELETE');
    expect(calls[0]!.url).toBe('https://api.supabase.com/v1/projects/ref/functions/hello');
  });
});

describe('storage buckets', () => {
  const ctx = (fetchImpl: typeof fetch) => ({ url: 'https://ref.supabase.co', serviceRoleKey: 'srk', fetchImpl });

  it('lists buckets against the project storage API with the service-role key', async () => {
    const { fetchImpl, calls } = stub(200, [{ id: 'avatars', name: 'avatars', public: true }]);
    expect(await listBuckets(ctx(fetchImpl))).toEqual([{ id: 'avatars', name: 'avatars', public: true }]);
    expect(calls[0]!.url).toBe('https://ref.supabase.co/storage/v1/bucket');
    expect((calls[0]!.init.headers as Record<string, string>).apikey).toBe('srk');
  });

  it('creates a bucket', async () => {
    const { fetchImpl, calls } = stub(200, { name: 'uploads' });
    await createBucket(ctx(fetchImpl), { name: 'uploads', public: false });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ id: 'uploads', name: 'uploads', public: false });
  });

  it('requires url + service-role key', async () => {
    await expect(listBuckets({ url: '', serviceRoleKey: '' })).rejects.toBeInstanceOf(StorageError);
  });
});
