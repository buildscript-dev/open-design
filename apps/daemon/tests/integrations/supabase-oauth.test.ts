// OAuth primitives: PKCE round-trip, authorize URL shape, and the
// code->token / refresh exchanges against a stubbed fetch (no network).

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildAuthorizeUrl,
  createOAuthState,
  createPkcePair,
  exchangeCode,
  refreshAccessToken,
  OAuthError,
} from '../../src/integrations/supabase-oauth.js';

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('createPkcePair', () => {
  it('produces a verifier whose S256 hash equals the challenge', () => {
    const { verifier, challenge } = createPkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(base64url(createHash('sha256').update(verifier).digest())).toBe(challenge);
  });

  it('generates a fresh pair each call', () => {
    expect(createPkcePair().verifier).not.toBe(createPkcePair().verifier);
    expect(createOAuthState()).not.toBe(createOAuthState());
  });
});

describe('buildAuthorizeUrl', () => {
  it('sets the PKCE S256 params and preserves the redirect URI', () => {
    const url = new URL(
      buildAuthorizeUrl({
        clientId: 'client-abc',
        redirectUri: 'http://127.0.0.1:52847/oauth/callback',
        state: 'state-1',
        codeChallenge: 'chal-1',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://api.supabase.com/v1/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('client-abc');
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:52847/oauth/callback');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('state')).toBe('state-1');
    expect(url.searchParams.get('code_challenge')).toBe('chal-1');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('rejects missing client id or redirect uri', () => {
    expect(() =>
      buildAuthorizeUrl({ clientId: '', redirectUri: 'x', state: 's', codeChallenge: 'c' }),
    ).toThrow(OAuthError);
    expect(() =>
      buildAuthorizeUrl({ clientId: 'c', redirectUri: '', state: 's', codeChallenge: 'c' }),
    ).toThrow(OAuthError);
  });
});

function stubFetch(status: number, body: unknown) {
  return vi.fn(async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
  ) as unknown as typeof fetch;
}

describe('exchangeCode', () => {
  it('exchanges an authorization code for tokens with a computed expiry', async () => {
    const fetchImpl = stubFetch(200, {
      access_token: 'at-new',
      refresh_token: 'rt-new',
      expires_in: 3600,
    });
    const tokens = await exchangeCode({
      clientId: 'c',
      clientSecret: 's',
      code: 'auth-code',
      redirectUri: 'http://127.0.0.1:1/oauth/callback',
      codeVerifier: 'verifier',
      fetchImpl,
      nowMs: 1_000_000,
    });
    expect(tokens).toEqual({ accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: 1_000_000 + 3600_000 });

    // Basic auth header carries the client credentials; body is form-encoded.
    const [, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('c:s').toString('base64')}`,
    );
    expect(init.body).toContain('grant_type=authorization_code');
    expect(init.body).toContain('code_verifier=verifier');
  });

  it('surfaces a typed error on a non-2xx token response', async () => {
    const fetchImpl = stubFetch(400, { error: 'invalid_grant', error_description: 'bad code' });
    await expect(
      exchangeCode({
        clientId: 'c',
        clientSecret: 's',
        code: 'x',
        redirectUri: 'r',
        codeVerifier: 'v',
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'oauth-exchange' });
  });

  it('requires client id and secret', async () => {
    await expect(
      exchangeCode({ clientId: '', clientSecret: '', code: 'x', redirectUri: 'r', codeVerifier: 'v' }),
    ).rejects.toMatchObject({ code: 'oauth-config' });
  });
});

describe('refreshAccessToken', () => {
  it('rotates tokens using grant_type=refresh_token', async () => {
    const fetchImpl = stubFetch(200, {
      access_token: 'at-2',
      refresh_token: 'rt-2',
      expires_in: 7200,
    });
    const tokens = await refreshAccessToken({
      clientId: 'c',
      clientSecret: 's',
      refreshToken: 'rt-1',
      fetchImpl,
      nowMs: 0,
    });
    expect(tokens).toEqual({ accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: 7200_000 });
    const [, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(init.body).toContain('grant_type=refresh_token');
    expect(init.body).toContain('refresh_token=rt-1');
  });

  it('requires a refresh token', async () => {
    await expect(
      refreshAccessToken({ clientId: 'c', clientSecret: 's', refreshToken: '' }),
    ).rejects.toMatchObject({ code: 'oauth-config' });
  });
});
