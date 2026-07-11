// The Play-publishing API contract: config responses must never echo the
// service-account key. `redactPlayPublishConfig` is the single redaction
// point, so asserting its shape here pins the wire contract for daemon +
// web + CLI.

import { describe, expect, it } from 'vitest';
import { PLAY_TRACKS, redactPlayPublishConfig } from '../src/api/publish.js';

describe('redactPlayPublishConfig', () => {
  it('reduces the service-account key to a boolean and never echoes it', () => {
    const body = redactPlayPublishConfig({
      packageName: 'com.example.app',
      serviceAccountJson: '{"client_email":"x","private_key":"-----BEGIN PRIVATE KEY-----SECRET"}',
    });
    expect(body).toEqual({
      provider: 'google-play',
      connected: true,
      packageName: 'com.example.app',
      hasServiceAccount: true,
    });
    expect(JSON.stringify(body)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(body)).not.toContain('SECRET');
  });

  it('reports a disconnected shape for empty/missing config', () => {
    for (const input of [null, undefined, {}, { packageName: 'com.example.app' }, { serviceAccountJson: '{}' }]) {
      const body = redactPlayPublishConfig(input);
      expect(body.provider).toBe('google-play');
      expect(body.connected).toBe(false);
    }
    expect(redactPlayPublishConfig({ packageName: 'com.example.app' }).hasServiceAccount).toBe(false);
    expect(redactPlayPublishConfig({ serviceAccountJson: '{}' }).packageName).toBe('');
  });

  it('pins the track list shared by daemon route and CLI', () => {
    expect(PLAY_TRACKS).toEqual(['internal', 'alpha', 'beta', 'production']);
  });
});
