// Route coverage for per-project Google Play publishing
// (/api/projects/:id/publish/android): the config PUT/GET/DELETE lifecycle
// must never echo the service-account key, publish inputs must be absolute
// paths, and the validate endpoint must run the mocked edits flow without
// committing. No real Google calls — every Google endpoint is stubbed.

import { generateKeyPairSync } from 'node:crypto';
import type http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { playConfigPath } from '../../src/integrations/play.js';
import { startServer } from '../../src/server.js';

const privatePem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const serviceAccountJson = JSON.stringify({
  type: 'service_account',
  client_email: 'publisher@example.iam.gserviceaccount.com',
  private_key: privatePem,
});

describe('project publish routes', () => {
  let server: http.Server;
  let baseUrl: string;
  let stateRoot: string;
  let priorStateRoot: string | undefined;
  let workDir: string;
  let aabPath: string;

  beforeAll(async () => {
    const started = await startServer({ port: 0, returnServer: true }) as {
      url: string;
      server: http.Server;
    };
    baseUrl = started.url;
    server = started.server;
    stateRoot = await mkdtemp(path.join(os.tmpdir(), 'od-publish-route-'));
    priorStateRoot = process.env.OD_USER_STATE_DIR;
    process.env.OD_USER_STATE_DIR = stateRoot;
    workDir = await mkdtemp(path.join(os.tmpdir(), 'od-publish-aab-'));
    aabPath = path.join(workDir, 'app-release.aab');
    await writeFile(aabPath, Buffer.from('fake-aab-bytes'));
  });

  afterAll(async () => {
    if (priorStateRoot === undefined) delete process.env.OD_USER_STATE_DIR;
    else process.env.OD_USER_STATE_DIR = priorStateRoot;
    await rm(stateRoot, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const projectId = 'publish-route-project';
  const route = () => `${baseUrl}/api/projects/${projectId}/publish/android`;

  it('saves a config, returns a redacted body, and persists the key to the state dir', async () => {
    const saveResp = await fetch(`${route()}/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packageName: 'com.example.app', serviceAccountJson }),
    });
    const saveBody = await saveResp.text();
    expect(saveResp.status, saveBody).toBe(200);
    expect(JSON.parse(saveBody)).toEqual({
      provider: 'google-play',
      connected: true,
      packageName: 'com.example.app',
      hasServiceAccount: true,
    });
    expect(saveBody).not.toContain('PRIVATE KEY');
    expect(saveBody).not.toContain('publisher@example.iam.gserviceaccount.com');

    const stored = JSON.parse(await readFile(playConfigPath(projectId), 'utf8'));
    expect(stored.packageName).toBe('com.example.app');
    expect(stored.serviceAccountJson).toBe(serviceAccountJson);

    const getBody = await (await fetch(`${route()}/config`)).text();
    expect(JSON.parse(getBody)).toMatchObject({ connected: true, hasServiceAccount: true });
    expect(getBody).not.toContain('PRIVATE KEY');

    // Empty-on-resave keeps the stored key, mirroring the backend key mask.
    const resave = await fetch(`${route()}/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packageName: 'com.example.app', serviceAccountJson: '' }),
    });
    expect((await resave.json() as { hasServiceAccount: boolean }).hasServiceAccount).toBe(true);
  });

  it('rejects a bad package name and a malformed service-account key', async () => {
    const badPackage = await fetch(`${baseUrl}/api/projects/publish-bad-input/publish/android/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packageName: 'no dots here!', serviceAccountJson }),
    });
    expect(badPackage.status).toBe(400);
    expect(await badPackage.text()).toMatch(/package name/i);

    const badKey = await fetch(`${baseUrl}/api/projects/publish-bad-input/publish/android/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packageName: 'com.example.app', serviceAccountJson: '{"nope":true}' }),
    });
    expect(badKey.status).toBe(400);
    expect(await badKey.text()).toMatch(/client_email/);
  });

  it('requires absolute publish input paths', async () => {
    const resp = await fetch(route(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aabPath: 'relative/app.aab' }),
    });
    expect(resp.status).toBe(400);
    expect(await resp.text()).toMatch(/absolute path/);
  });

  it('rejects an unknown track before running the flow', async () => {
    const resp = await fetch(route(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aabPath, track: 'vip' }),
    });
    expect(resp.status).toBe(400);
    expect(await resp.text()).toMatch(/internal\|alpha\|beta\|production/);
  });

  it('auto-resolves the workspace AAB when aabPath is omitted (404s cleanly if none built)', async () => {
    // No aabPath → daemon looks in the project workspace; this project has no
    // built bundle, so it must 404 with a build-first message (not 500/crash).
    const resp = await fetch(route(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track: 'internal' }),
    });
    expect(resp.status).toBe(404);
    expect(await resp.text()).toMatch(/no \.aab found|build a release bundle/i);
  });

  it('validate endpoint runs the edits flow against mocked Google and never commits', async () => {
    const realFetch = globalThis.fetch;
    const googleCalls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      googleCalls.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`);
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response('{"access_token":"ya29.mock-token"}', { status: 200 });
      }
      if (url.endsWith('/edits')) return new Response('{"id":"edit-9"}', { status: 200 });
      if (url.includes('/bundles')) return new Response('{"versionCode":7}', { status: 200 });
      return new Response('{}', { status: 200 });
    }));

    const resp = await fetch(`${route()}/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aabPath, track: 'internal' }),
    });
    const body = await resp.json() as { ok: boolean; validateOnly: boolean; versionCode: number; steps: Array<{ step: string }> };
    expect(resp.status).toBe(200);
    expect(body).toMatchObject({ ok: true, validateOnly: true, versionCode: 7 });
    expect(body.steps.map((s) => s.step)).toEqual([
      'auth', 'createEdit', 'uploadBundle', 'track', 'validate',
    ]);
    expect(googleCalls.join('\n')).toContain(':validate');
    expect(googleCalls.join('\n')).not.toContain(':commit');
    expect(JSON.stringify(body)).not.toContain('ya29.mock-token');
    expect(JSON.stringify(body)).not.toContain('PRIVATE KEY');
  });

  it('sends staged rollout userFraction + release notes on the track release', async () => {
    const realFetch = globalThis.fetch;
    let trackBody: Record<string, unknown> | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response('{"access_token":"ya29.mock-token"}', { status: 200 });
      }
      if (url.endsWith('/edits')) return new Response('{"id":"edit-9"}', { status: 200 });
      if (url.includes('/bundles')) return new Response('{"versionCode":7}', { status: 200 });
      if (url.includes('/tracks/') && init?.method === 'PUT') {
        trackBody = JSON.parse(String(init.body));
      }
      return new Response('{}', { status: 200 });
    }));

    const resp = await fetch(`${route()}/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aabPath,
        track: 'production',
        releaseStatus: 'inProgress',
        userFraction: 0.1,
        releaseNotes: 'First staged rollout.',
      }),
    });
    expect(resp.status).toBe(200);
    const release = (trackBody as unknown as { releases: Array<Record<string, unknown>> }).releases[0]!;
    expect(release.status).toBe('inProgress');
    expect(release.userFraction).toBe(0.1);
    expect(release.releaseNotes).toEqual([{ language: 'en-US', text: 'First staged rollout.' }]);
  });

  it('uploads a .apk to the apks endpoint (not bundles)', async () => {
    const apkPath = path.join(workDir, 'app-release.apk');
    await writeFile(apkPath, Buffer.from('fake-apk-bytes'));
    const realFetch = globalThis.fetch;
    let uploadUrl = '';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      if (url === 'https://oauth2.googleapis.com/token') return new Response('{"access_token":"ya29.mock-token","expires_in":3600}', { status: 200 });
      if (url.endsWith('/edits')) return new Response('{"id":"edit-9"}', { status: 200 });
      if (url.includes('/apks') || url.includes('/bundles')) {
        uploadUrl = url;
        return new Response('{"versionCode":9}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));

    const resp = await fetch(`${route()}/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aabPath: apkPath, track: 'internal' }),
    });
    expect(resp.status).toBe(200);
    expect(uploadUrl).toContain('/apks');
    expect(uploadUrl).not.toContain('/bundles');
  });

  it('reuses a cached access token across publishes (mints at most once)', async () => {
    const realFetch = globalThis.fetch;
    let tokenCalls = 0;
    const mock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      if (url === 'https://oauth2.googleapis.com/token') {
        tokenCalls += 1;
        return new Response('{"access_token":"ya29.cached","expires_in":3600}', { status: 200 });
      }
      if (url.endsWith('/edits')) return new Response('{"id":"e"}', { status: 200 });
      if (url.includes('/bundles')) return new Response('{"versionCode":1}', { status: 200 });
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', mock);

    for (let i = 0; i < 2; i += 1) {
      await fetch(`${route()}/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aabPath, track: 'internal' }),
      });
    }
    // Two publishes, but the JWT/token endpoint is hit at most once (cache).
    expect(tokenCalls).toBeLessThanOrEqual(1);
  });

  it('rejects a userFraction outside [0,1]', async () => {
    const resp = await fetch(route(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aabPath, userFraction: 1.5 }),
    });
    expect(resp.status).toBe(400);
    expect(await resp.text()).toMatch(/between 0 and 1/);
  });

  it('surfaces the package-not-found guidance through the publish endpoint', async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith(baseUrl)) return realFetch(input, init);
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response('{"access_token":"ya29.mock-token"}', { status: 200 });
      }
      return new Response('{"error":{"message":"Package not found."}}', { status: 404 });
    }));

    const resp = await fetch(route(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aabPath }),
    });
    const body = await resp.json() as { ok: boolean; errorCode: string; error: string };
    expect(resp.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.errorCode).toBe('package-not-found');
    expect(body.error).toContain('create the app once in Play Console');
  });

  it('clears the config and rejects escaping project ids', async () => {
    const clearResp = await fetch(`${route()}/config`, { method: 'DELETE' });
    expect(clearResp.status).toBe(200);
    expect(await clearResp.json()).toMatchObject({ connected: false, hasServiceAccount: false });

    const getResp = await fetch(`${route()}/config`);
    expect(await getResp.json()).toMatchObject({ connected: false, packageName: '' });

    const evil = await fetch(`${baseUrl}/api/projects/${encodeURIComponent('../evil')}/publish/android/config`);
    expect(evil.status).toBe(400);
  });
});
