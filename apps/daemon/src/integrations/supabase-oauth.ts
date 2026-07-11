// Supabase OAuth (Management API) — authorize + token primitives.
//
// OD is local + open-source and cannot ship a shared client secret, so the
// user registers their OWN Supabase OAuth app and pastes client_id +
// client_secret. This module holds only the pure crypto + HTTP primitives:
// PKCE pair generation, the authorize URL, and the code->token / refresh
// exchanges. The loopback callback server and the pending-flow state map live
// in the route layer (routes/backend.ts) so this file stays side-effect-free
// and unit-testable without a socket.
//
// SECURITY: client_secret and refresh_token are secrets. They are sent only as
// POST body fields to api.supabase.com and are never logged or returned to the
// browser (the route layer redacts). Tokens are persisted 0600 via
// mergeBackendConfig.

import { createHash, randomBytes } from 'node:crypto';

const SUPABASE_AUTHORIZE_URL = 'https://api.supabase.com/v1/oauth/authorize';
const SUPABASE_TOKEN_URL = 'https://api.supabase.com/v1/oauth/token';
const TOKEN_TIMEOUT_MS = 15_000;

export class OAuthError extends Error {
  status: number;
  code: 'oauth-config' | 'oauth-exchange' | 'oauth-network';

  constructor(message: string, code: OAuthError['code'], status = 400) {
    super(message);
    this.name = 'OAuthError';
    this.code = code;
    this.status = status;
  }
}

/** base64url with no padding — the encoding PKCE (RFC 7636) requires. */
function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** Generate a PKCE verifier + S256 challenge. The verifier is a 43-char
 *  base64url string (32 random bytes); the challenge is base64url(sha256). */
export function createPkcePair(): PkcePair {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** An opaque anti-CSRF state token binding an authorize request to its callback. */
export function createOAuthState(): string {
  return base64url(randomBytes(24));
}

export interface AuthorizeUrlInput {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}

/** Build the Supabase authorize URL for the browser redirect (PKCE S256). */
export function buildAuthorizeUrl(input: AuthorizeUrlInput): string {
  if (!input.clientId) throw new OAuthError('OAuth client id is required.', 'oauth-config');
  if (!input.redirectUri) throw new OAuthError('OAuth redirect URI is required.', 'oauth-config');
  const url = new URL(SUPABASE_AUTHORIZE_URL);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  /** Absolute epoch ms when the access token expires (from expires_in). */
  expiresAt: number;
}

interface TokenResponseBody {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  error?: unknown;
  error_description?: unknown;
}

// Shared POST to the token endpoint. `fetchImpl` is injectable for tests so we
// never hit the network in CI. `nowMs` likewise keeps expiry math deterministic.
async function tokenRequest(
  body: Record<string, string>,
  clientId: string,
  clientSecret: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<OAuthTokens> {
  if (!clientId || !clientSecret) {
    throw new OAuthError('OAuth client id and secret are required.', 'oauth-config');
  }
  // Supabase accepts HTTP Basic client auth on the token endpoint.
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  let resp: Response;
  try {
    resp = await fetchImpl(SUPABASE_TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new OAuthError(
      timedOut
        ? `Supabase token endpoint did not respond within ${TOKEN_TIMEOUT_MS / 1000}s.`
        : `Could not reach the Supabase token endpoint: ${err instanceof Error ? err.message : String(err)}`,
      'oauth-network',
      502,
    );
  }
  const text = await resp.text();
  let parsed: TokenResponseBody = {};
  try {
    parsed = text ? (JSON.parse(text) as TokenResponseBody) : {};
  } catch {
    parsed = {};
  }
  if (!resp.ok) {
    const detail =
      typeof parsed.error_description === 'string'
        ? parsed.error_description
        : typeof parsed.error === 'string'
          ? parsed.error
          : `HTTP ${resp.status}`;
    throw new OAuthError(`Supabase OAuth token exchange failed: ${detail}`, 'oauth-exchange', 400);
  }
  if (typeof parsed.access_token !== 'string' || typeof parsed.refresh_token !== 'string') {
    throw new OAuthError(
      'Supabase OAuth token response was missing access or refresh token.',
      'oauth-exchange',
      502,
    );
  }
  const expiresInSec = typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600;
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token,
    expiresAt: nowMs + expiresInSec * 1000,
  };
}

export interface ExchangeCodeInput {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

/** Exchange an authorization code (+ PKCE verifier) for access/refresh tokens.
 *  async so the input guards surface as promise rejections, not sync throws. */
export async function exchangeCode(input: ExchangeCodeInput): Promise<OAuthTokens> {
  if (!input.code) throw new OAuthError('Authorization code is required.', 'oauth-config');
  return tokenRequest(
    {
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
      client_id: input.clientId,
    },
    input.clientId,
    input.clientSecret,
    input.fetchImpl ?? fetch,
    input.nowMs ?? Date.now(),
  );
}

export interface RefreshInput {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

/** Rotate an expired access token using the stored refresh token. Supabase
 *  rotates the refresh token too, so the caller must persist BOTH returned
 *  values. */
export async function refreshAccessToken(input: RefreshInput): Promise<OAuthTokens> {
  if (!input.refreshToken) throw new OAuthError('Refresh token is required.', 'oauth-config');
  return tokenRequest(
    {
      grant_type: 'refresh_token',
      refresh_token: input.refreshToken,
      client_id: input.clientId,
    },
    input.clientId,
    input.clientSecret,
    input.fetchImpl ?? fetch,
    input.nowMs ?? Date.now(),
  );
}
