// The backend-connection API contract: responses must never echo key
// material. `redactBackendConnection` is the single redaction point, so
// asserting its shape here pins the wire contract for daemon + web + CLI.

import { describe, expect, it } from 'vitest';
import { redactBackendConnection } from '../src/api/backend.js';

describe('redactBackendConnection', () => {
  it('reduces keys to boolean flags and never echoes secrets', () => {
    const body = redactBackendConnection({
      url: 'https://xyz.supabase.co',
      anonKey: 'anon-public-key',
      serviceRoleKey: 'service-role-SECRET',
      accessToken: 'sbp_access-token-SECRET',
      projectRef: 'xyzref',
      oauthClientId: 'client-id-public',
      oauthClientSecret: 'client-SECRET',
      refreshToken: 'refresh-SECRET',
    });
    expect(body).toEqual({
      provider: 'supabase',
      connected: true,
      url: 'https://xyz.supabase.co',
      hasAnonKey: true,
      hasServiceRoleKey: true,
      hasAccessToken: true,
      hasOAuthApp: true,
      hasRefreshToken: true,
      projectRef: 'xyzref',
    });
    expect(JSON.stringify(body)).not.toContain('anon-public-key');
    expect(JSON.stringify(body)).not.toContain('service-role-SECRET');
    expect(JSON.stringify(body)).not.toContain('sbp_access-token-SECRET');
    expect(JSON.stringify(body)).not.toContain('client-SECRET');
    expect(JSON.stringify(body)).not.toContain('refresh-SECRET');
  });

  it('reports hasOAuthApp only when BOTH client id and secret are present', () => {
    expect(redactBackendConnection({ oauthClientId: 'id' }).hasOAuthApp).toBe(false);
    expect(redactBackendConnection({ oauthClientSecret: 's' }).hasOAuthApp).toBe(false);
    expect(redactBackendConnection({ oauthClientId: 'id', oauthClientSecret: 's' }).hasOAuthApp).toBe(true);
    expect(redactBackendConnection({ refreshToken: 'rt' }).hasRefreshToken).toBe(true);
  });

  it('reports a disconnected shape for empty/missing config', () => {
    for (const input of [null, undefined, {}, { url: 'https://xyz.supabase.co' }, { anonKey: 'k' }]) {
      const body = redactBackendConnection(input);
      expect(body.provider).toBe('supabase');
      expect(body.connected).toBe(false);
      expect(body.hasServiceRoleKey).toBe(false);
      expect(body.hasAccessToken).toBe(false);
      expect(body.projectRef).toBe('');
    }
    expect(redactBackendConnection({ url: 'https://x.supabase.co' }).hasAnonKey).toBe(false);
  });
});
