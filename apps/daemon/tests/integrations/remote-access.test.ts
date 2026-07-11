// Remote-access auth: localhost is always allowed; remote needs opt-in + a
// valid paired token, compared in constant time.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  authorizeRequest,
  bearerFrom,
  disableRemoteAccess,
  enableRemoteAccess,
  isLocalAddress,
  readRemoteAccess,
  verifyToken,
} from '../../src/integrations/remote-access.js';

let dir: string;
let prev: string | undefined;
beforeEach(async () => {
  prev = process.env.OD_USER_STATE_DIR;
  dir = await mkdtemp(path.join(os.tmpdir(), 'od-remote-'));
  process.env.OD_USER_STATE_DIR = dir;
});
afterEach(async () => {
  if (prev === undefined) delete process.env.OD_USER_STATE_DIR;
  else process.env.OD_USER_STATE_DIR = prev;
  await rm(dir, { recursive: true, force: true });
});

describe('isLocalAddress', () => {
  it('recognizes loopback (incl. IPv4-mapped IPv6)', () => {
    expect(isLocalAddress('127.0.0.1')).toBe(true);
    expect(isLocalAddress('::1')).toBe(true);
    expect(isLocalAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLocalAddress('192.168.1.5')).toBe(false);
    expect(isLocalAddress(undefined)).toBe(false);
  });
});

describe('verifyToken / bearerFrom', () => {
  it('constant-time compares and rejects mismatch/empty', () => {
    expect(verifyToken('abc', 'abc')).toBe(true);
    expect(verifyToken('abc', 'abd')).toBe(false);
    expect(verifyToken('abc', 'ab')).toBe(false);
    expect(verifyToken(undefined, 'x')).toBe(false);
    expect(verifyToken('x', undefined)).toBe(false);
  });
  it('parses a bearer header', () => {
    expect(bearerFrom('Bearer tok-123')).toBe('tok-123');
    expect(bearerFrom('bearer  tok-xyz')).toBe('tok-xyz');
    expect(bearerFrom('Basic abc')).toBeUndefined();
    expect(bearerFrom(undefined)).toBeUndefined();
  });
});

describe('enable/disable persistence', () => {
  it('mints a token on enable and forgets it on disable', async () => {
    const state = await enableRemoteAccess('2026-07-11T00:00:00Z', 'my phone');
    expect(state.enabled).toBe(true);
    expect(state.token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect((await readRemoteAccess()).token).toBe(state.token);
    await disableRemoteAccess();
    expect(await readRemoteAccess()).toEqual({ enabled: false });
  });

  it('rotates the token on re-enable', async () => {
    const a = await enableRemoteAccess('2026-07-11T00:00:00Z');
    const b = await enableRemoteAccess('2026-07-11T00:01:00Z');
    expect(a.token).not.toBe(b.token);
  });
});

describe('authorizeRequest', () => {
  it('always allows localhost, no token needed', () => {
    expect(authorizeRequest({ enabled: false }, { address: '127.0.0.1', authHeader: undefined }))
      .toEqual({ ok: true });
  });

  it('rejects remote when disabled (403)', () => {
    const res = authorizeRequest({ enabled: false }, { address: '192.168.1.9', authHeader: 'Bearer x' });
    expect(res).toMatchObject({ ok: false, status: 403 });
  });

  it('rejects remote with a bad/missing token (401), allows with the right token', () => {
    const state = { enabled: true, token: 'secret-token' };
    expect(authorizeRequest(state, { address: '192.168.1.9', authHeader: 'Bearer wrong' }))
      .toMatchObject({ ok: false, status: 401 });
    expect(authorizeRequest(state, { address: '192.168.1.9', authHeader: undefined }))
      .toMatchObject({ ok: false, status: 401 });
    expect(authorizeRequest(state, { address: '192.168.1.9', authHeader: 'Bearer secret-token' }))
      .toEqual({ ok: true });
  });
});
