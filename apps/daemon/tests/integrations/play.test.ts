// Google Play publishing integration: the service-account JWT grant must be
// a verifiable RS256 token with the androidpublisher scope, and
// `publishAndroid` must walk the androidpublisher v3 edits flow in order
// (create edit → upload AAB → listings → images → track → validate →
// commit). All Google endpoints are mocked — no real network calls.

import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { playAccessToken, publishAndroid, readListingDir } from '../../src/integrations/play.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const serviceAccountJson = JSON.stringify({
  type: 'service_account',
  client_email: 'publisher@example.iam.gserviceaccount.com',
  private_key: privatePem,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('playAccessToken', () => {
  it('exchanges a verifiable RS256 service-account JWT for an access token', async () => {
    let tokenRequest: { url: string; body: string; contentType: string | undefined } | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      tokenRequest = {
        url: String(input),
        body: String(init?.body),
        contentType: (init?.headers as Record<string, string>)['Content-Type'],
      };
      return new Response('{"access_token":"ya29.mock-token"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    await expect(playAccessToken(serviceAccountJson)).resolves.toBe('ya29.mock-token');
    expect(tokenRequest!.url).toBe('https://oauth2.googleapis.com/token');
    expect(tokenRequest!.contentType).toBe('application/x-www-form-urlencoded');

    const params = new URLSearchParams(tokenRequest!.body);
    expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const assertion = params.get('assertion')!;
    const [headerB64, claimsB64, signatureB64] = assertion.split('.');
    expect(JSON.parse(Buffer.from(headerB64!, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(claimsB64!, 'base64url').toString());
    expect(claims).toMatchObject({
      iss: 'publisher@example.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: 'https://oauth2.googleapis.com/token',
    });
    expect(claims.exp - claims.iat).toBe(3600);
    // The signature must verify against the service account's public key.
    const verified = createVerify('RSA-SHA256')
      .update(`${headerB64}.${claimsB64}`)
      .end()
      .verify(publicKey, Buffer.from(signatureB64!, 'base64url'));
    expect(verified).toBe(true);
  });

  it('maps a token-endpoint rejection to an auth-failed error without echoing the key', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response('{"error":"invalid_grant","error_description":"Invalid JWT signature."}', { status: 400 })));
    const err = await playAccessToken(serviceAccountJson).catch((e: unknown) => e) as Error & { code: string };
    expect(err.code).toBe('auth-failed');
    expect(err.message).toMatch(/auth failed/i);
    expect(err.message).not.toContain('PRIVATE KEY');
  });

  it('rejects a key file without client_email/private_key', async () => {
    const err = await playAccessToken('{"type":"service_account"}').catch((e: unknown) => e) as Error & { code: string };
    expect(err.code).toBe('auth-failed');
    expect(err.message).toMatch(/client_email/);
  });
});

describe('publishAndroid edits flow', () => {
  let workDir: string;
  let aabPath: string;
  let listingDir: string;

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(os.tmpdir(), 'od-play-'));
    aabPath = path.join(workDir, 'app-release.aab');
    await writeFile(aabPath, Buffer.from('fake-aab-bytes'));
    listingDir = path.join(workDir, 'store-listing');
    const enDir = path.join(listingDir, 'en-US');
    await mkdir(path.join(enDir, 'phoneScreenshots'), { recursive: true });
    await writeFile(path.join(enDir, 'listing.json'), JSON.stringify({
      title: 'Cycle Hub',
      shortDescription: 'Track your rides.',
      fullDescription: 'Track rides, plan routes, sync workouts.',
    }));
    await writeFile(path.join(enDir, 'icon.png'), Buffer.from('png'));
    await writeFile(path.join(enDir, 'featureGraphic.png'), Buffer.from('png'));
    await writeFile(path.join(enDir, 'phoneScreenshots', '01.png'), Buffer.from('png'));
    await writeFile(path.join(enDir, 'phoneScreenshots', '02.png'), Buffer.from('png'));
  });

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const config = { packageName: 'com.example.cyclehub', serviceAccountJson };
  const appBase =
    'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.example.cyclehub';
  const uploadBase =
    'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/com.example.cyclehub';

  // A scripted Google mock: records `METHOD url` calls and answers each
  // endpoint with a minimal success payload.
  function mockGoogle(overrides: Record<string, () => Response> = {}) {
    const calls: Array<{ method: string; url: string; contentType?: string | undefined; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        method,
        url,
        contentType: headers['Content-Type'],
        body: headers['Content-Type'] === 'application/json' ? JSON.parse(String(init?.body)) : undefined,
      });
      expect(url.startsWith('https://oauth2.googleapis.com/') || headers.Authorization === 'Bearer ya29.mock-token').toBe(true);
      const key = `${method} ${url}`;
      const override = Object.entries(overrides).find(([prefix]) => key.startsWith(prefix));
      if (override) return override[1]();
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response('{"access_token":"ya29.mock-token"}', { status: 200 });
      }
      if (key === `POST ${appBase}/edits`) {
        return new Response('{"id":"edit-123"}', { status: 200 });
      }
      if (key.startsWith(`POST ${uploadBase}/edits/edit-123/bundles`)) {
        return new Response('{"versionCode":42}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }));
    return calls;
  }

  it('runs create edit → upload AAB → listing → images → track → validate → commit in order', async () => {
    const calls = mockGoogle();
    const result = await publishAndroid(config, {
      aabPath,
      track: 'internal',
      listingDir,
      validateOnly: false,
    });
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ ok: true, validateOnly: false, track: 'internal', versionCode: 42 });

    const sequence = calls.map((c) => `${c.method} ${c.url.split('?')[0]}`);
    expect(sequence).toEqual([
      'POST https://oauth2.googleapis.com/token',
      `POST ${appBase}/edits`,
      `POST ${uploadBase}/edits/edit-123/bundles`,
      `PUT ${appBase}/edits/edit-123/listings/en-US`,
      `DELETE ${appBase}/edits/edit-123/listings/en-US/icon`,
      `POST ${uploadBase}/edits/edit-123/listings/en-US/icon`,
      `DELETE ${appBase}/edits/edit-123/listings/en-US/featureGraphic`,
      `POST ${uploadBase}/edits/edit-123/listings/en-US/featureGraphic`,
      `DELETE ${appBase}/edits/edit-123/listings/en-US/phoneScreenshots`,
      `POST ${uploadBase}/edits/edit-123/listings/en-US/phoneScreenshots`,
      `POST ${uploadBase}/edits/edit-123/listings/en-US/phoneScreenshots`,
      `PUT ${appBase}/edits/edit-123/tracks/internal`,
      `POST ${appBase}/edits/edit-123:validate`,
      `POST ${appBase}/edits/edit-123:commit`,
    ]);

    const bundleCall = calls.find((c) => c.url.includes('/bundles'))!;
    expect(bundleCall.contentType).toBe('application/octet-stream');
    const listingCall = calls.find((c) => c.url.endsWith('/listings/en-US'))!;
    expect(listingCall.body).toEqual({
      language: 'en-US',
      title: 'Cycle Hub',
      shortDescription: 'Track your rides.',
      fullDescription: 'Track rides, plan routes, sync workouts.',
    });
    const trackCall = calls.find((c) => c.url.endsWith('/tracks/internal'))!;
    expect(trackCall.body).toEqual({
      track: 'internal',
      releases: [{ status: 'completed', versionCodes: ['42'] }],
    });
    expect(result.steps.every((step) => step.ok)).toBe(true);
    expect(result.steps.map((s) => s.step)).toContain('commit');
  });

  it('validate-only stops after :validate and never commits', async () => {
    const calls = mockGoogle();
    const result = await publishAndroid(config, {
      aabPath,
      track: 'beta',
      validateOnly: true,
      releaseStatus: 'draft',
    });
    expect(result).toMatchObject({ ok: true, validateOnly: true, track: 'beta' });
    const sequence = calls.map((c) => `${c.method} ${c.url.split('?')[0]}`);
    expect(sequence).toContain(`POST ${appBase}/edits/edit-123:validate`);
    expect(sequence.join('\n')).not.toContain(':commit');
    const trackCall = calls.find((c) => c.url.endsWith('/tracks/beta'))!;
    expect(trackCall.body).toEqual({
      track: 'beta',
      releases: [{ status: 'draft', versionCodes: ['42'] }],
    });
  });

  it('maps a 404 on edit creation to the "create the app once in Play Console" message', async () => {
    mockGoogle({
      [`POST ${appBase}/edits`]: () =>
        new Response('{"error":{"message":"Package not found: com.example.cyclehub."}}', { status: 404 }),
    });
    const result = await publishAndroid(config, { aabPath, track: 'internal', validateOnly: false });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('package-not-found');
    expect(result.error).toContain('create the app once in Play Console');
    expect(result.steps.find((s) => s.step === 'createEdit')?.ok).toBe(false);
  });

  it('maps 403 to auth-failed and 429 to quota-exceeded', async () => {
    mockGoogle({
      [`POST ${appBase}/edits`]: () =>
        new Response('{"error":{"message":"The caller does not have permission"}}', { status: 403 }),
    });
    const forbidden = await publishAndroid(config, { aabPath, track: 'internal', validateOnly: true });
    expect(forbidden.errorCode).toBe('auth-failed');
    expect(forbidden.error).toMatch(/Users and permissions/);

    mockGoogle({
      [`POST ${appBase}/edits`]: () =>
        new Response('{"error":{"message":"Quota exceeded"}}', { status: 429 }),
    });
    const throttled = await publishAndroid(config, { aabPath, track: 'internal', validateOnly: true });
    expect(throttled.errorCode).toBe('quota-exceeded');
  });

  it('maps a rejected bundle upload to invalid-aab with build guidance', async () => {
    mockGoogle({
      [`POST ${uploadBase}/edits/edit-123/bundles`]: () =>
        new Response('{"error":{"message":"The Android App Bundle was not signed."}}', { status: 400 }),
    });
    const result = await publishAndroid(config, { aabPath, track: 'internal', validateOnly: false });
    expect(result.errorCode).toBe('invalid-aab');
    expect(result.error).toContain('flutter build appbundle --release');
  });

  it('fails fast on a missing AAB or an unconfigured project without touching the network', async () => {
    const calls = mockGoogle();
    const missing = await publishAndroid(config, {
      aabPath: path.join(workDir, 'nope.aab'),
      track: 'internal',
      validateOnly: false,
    });
    expect(missing.errorCode).toBe('invalid-aab');

    const unconfigured = await publishAndroid({ packageName: '' }, { aabPath, track: 'internal', validateOnly: false });
    expect(unconfigured.ok).toBe(false);
    expect(unconfigured.error).toMatch(/not configured/i);
    expect(calls).toHaveLength(0);
  });
});

describe('readListingDir', () => {
  it('rejects a directory without any <locale>/listing.json', async () => {
    const empty = await mkdtemp(path.join(os.tmpdir(), 'od-play-empty-'));
    try {
      await expect(readListingDir(empty)).rejects.toThrow(/listing\.json/);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});
