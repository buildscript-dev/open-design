// Provisioning primitives + Management API client, all over a stubbed fetch
// (no network). Covers list/create/poll/keys parsing and HTTP-status -> typed
// error mapping.

import { describe, expect, it, vi } from 'vitest';
import { managementFetch, ManagementError } from '../../src/integrations/supabase-management.js';
import {
  createProject,
  fetchProjectApiKeys,
  listOrganizations,
  listProjects,
  pollProjectHealthy,
  projectUrl,
  PROJECT_HEALTHY,
} from '../../src/integrations/supabase-provision.js';

// Fetch stub returning a queued sequence of responses; records the calls.
function sequenceFetch(responses: Array<{ status?: number; body: unknown }>) {
  let i = 0;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses[Math.min(i, responses.length - 1)]!;
    i += 1;
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), {
      status: r.status ?? 200,
    });
  });
  return { fetchImpl: fn as unknown as typeof fetch, calls };
}

describe('managementFetch error mapping', () => {
  it.each([
    [401, 'auth-failed'],
    [403, 'auth-failed'],
    [404, 'not-found'],
    [402, 'quota'],
    [429, 'rate-limit'],
    [500, 'api-error'],
  ])('maps HTTP %i to code %s', async (status, code) => {
    const { fetchImpl } = sequenceFetch([{ status, body: { message: 'nope' } }]);
    await expect(
      managementFetch({ accessToken: 't', path: '/v1/organizations', fetchImpl }),
    ).rejects.toMatchObject({ code });
  });

  it('requires an access token', async () => {
    await expect(managementFetch({ accessToken: '', path: '/v1/x' })).rejects.toBeInstanceOf(
      ManagementError,
    );
  });

  it('sends the Bearer header', async () => {
    const { fetchImpl, calls } = sequenceFetch([{ body: [] }]);
    await managementFetch({ accessToken: 'tok-123', path: '/v1/organizations', fetchImpl });
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer tok-123');
  });
});

describe('listOrganizations / listProjects', () => {
  it('parses organizations', async () => {
    const { fetchImpl } = sequenceFetch([{ body: [{ id: 'org1', name: 'Acme' }] }]);
    expect(await listOrganizations('t', { fetchImpl })).toEqual([{ id: 'org1', name: 'Acme' }]);
  });

  it('parses projects, tolerating id/ref + organization_id spellings', async () => {
    const { fetchImpl } = sequenceFetch([
      { body: [{ id: 'ref1', name: 'p', region: 'us-east-1', status: 'ACTIVE_HEALTHY', organization_id: 'org1' }] },
    ]);
    expect(await listProjects('t', { fetchImpl })).toEqual([
      { ref: 'ref1', name: 'p', region: 'us-east-1', status: 'ACTIVE_HEALTHY', organizationId: 'org1' },
    ]);
  });
});

describe('createProject', () => {
  it('POSTs the create body and returns the summary', async () => {
    const { fetchImpl, calls } = sequenceFetch([
      { body: { id: 'newref', name: 'My App', region: 'us-east-1', status: 'COMING_UP', organization_id: 'org1' } },
    ]);
    const created = await createProject({
      accessToken: 't',
      organizationId: 'org1',
      name: 'My App',
      region: 'us-east-1',
      dbPass: 'sekret',
      fetchImpl,
    });
    expect(created.ref).toBe('newref');
    expect(created.status).toBe('COMING_UP');
    expect(calls[0]!.init.method).toBe('POST');
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body).toMatchObject({ name: 'My App', organization_id: 'org1', region: 'us-east-1', db_pass: 'sekret' });
  });

  it('rejects missing org/name/password', async () => {
    await expect(
      createProject({ accessToken: 't', organizationId: '', name: 'x', region: 'r', dbPass: 'p' }),
    ).rejects.toBeInstanceOf(ManagementError);
  });
});

describe('pollProjectHealthy', () => {
  it('polls until the project reports ACTIVE_HEALTHY', async () => {
    const { fetchImpl } = sequenceFetch([
      { body: { status: 'COMING_UP' } },
      { body: { status: 'COMING_UP' } },
      { body: { status: PROJECT_HEALTHY } },
    ]);
    const sleep = vi.fn(async () => {});
    const status = await pollProjectHealthy({
      accessToken: 't',
      ref: 'ref1',
      fetchImpl,
      intervalMs: 10,
      sleepImpl: sleep,
    });
    expect(status).toBe(PROJECT_HEALTHY);
    expect(sleep).toHaveBeenCalledTimes(2); // slept after the two non-healthy polls
  });

  it('returns the last status on timeout (keeps the ref, does not throw)', async () => {
    const { fetchImpl } = sequenceFetch([{ body: { status: 'COMING_UP' } }]);
    const status = await pollProjectHealthy({
      accessToken: 't',
      ref: 'ref1',
      fetchImpl,
      maxAttempts: 3,
      intervalMs: 1,
      sleepImpl: async () => {},
    });
    expect(status).toBe('COMING_UP');
  });
});

describe('fetchProjectApiKeys', () => {
  it('extracts anon + service_role keys (both field spellings)', async () => {
    const { fetchImpl } = sequenceFetch([
      { body: [{ name: 'anon', api_key: 'anon-k' }, { name: 'service_role', apiKey: 'srk-k' }] },
    ]);
    expect(await fetchProjectApiKeys('t', 'ref1', { fetchImpl })).toEqual({
      anonKey: 'anon-k',
      serviceRoleKey: 'srk-k',
    });
  });
});

describe('projectUrl', () => {
  it('builds the project URL from a ref', () => {
    expect(projectUrl('abcxyz')).toBe('https://abcxyz.supabase.co');
  });
});
