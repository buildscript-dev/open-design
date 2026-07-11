// Config persistence for the staged OAuth/provision flow: the backend
// connection is populated incrementally (OAuth app creds first, tokens after
// the authorize callback, project url/keys after provisioning), so the store
// must accept a config with no url/anonKey yet and never leak secrets.

import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  backendConfigPath,
  backendPromptBlock,
  mergeBackendConfig,
  readBackendConfig,
  writeBackendConfig,
  BACKEND_SECRET_KEYS,
} from '../../src/integrations/supabase.js';

let stateDir: string;
let prevStateDir: string | undefined;
const PROJECT = 'proj-oauth';

beforeEach(async () => {
  prevStateDir = process.env.OD_USER_STATE_DIR;
  stateDir = await mkdtemp(path.join(os.tmpdir(), 'od-backend-cfg-'));
  process.env.OD_USER_STATE_DIR = stateDir;
});

afterEach(async () => {
  if (prevStateDir === undefined) delete process.env.OD_USER_STATE_DIR;
  else process.env.OD_USER_STATE_DIR = prevStateDir;
  await rm(stateDir, { recursive: true, force: true });
});

describe('mergeBackendConfig (staged OAuth/provision persistence)', () => {
  it('stores OAuth app credentials before any project exists (no url/anonKey required)', async () => {
    const saved = await mergeBackendConfig(PROJECT, {
      oauthClientId: 'client-abc',
      oauthClientSecret: 'secret-xyz',
    });
    expect(saved.oauthClientId).toBe('client-abc');
    expect(saved.oauthClientSecret).toBe('secret-xyz');
    expect(saved.url).toBe('');
    expect(saved.anonKey).toBe('');

    const reloaded = await readBackendConfig(PROJECT);
    expect(reloaded.oauthClientId).toBe('client-abc');
    expect(reloaded.oauthClientSecret).toBe('secret-xyz');
  });

  it('populates the connection in stages: app creds -> tokens -> project url/keys', async () => {
    await mergeBackendConfig(PROJECT, { oauthClientId: 'c', oauthClientSecret: 's' });
    await mergeBackendConfig(PROJECT, { refreshToken: 'rt-1', accessToken: 'at-1' });
    const final = await mergeBackendConfig(PROJECT, {
      url: 'https://ref.supabase.co',
      anonKey: 'anon-1',
      projectRef: 'ref',
      serviceRoleKey: 'srk-1',
    });
    expect(final).toMatchObject({
      oauthClientId: 'c',
      oauthClientSecret: 's',
      refreshToken: 'rt-1',
      accessToken: 'at-1',
      url: 'https://ref.supabase.co',
      anonKey: 'anon-1',
      projectRef: 'ref',
      serviceRoleKey: 'srk-1',
    });
  });

  it('ignores undefined patch values (never clears a saved field)', async () => {
    await mergeBackendConfig(PROJECT, { oauthClientId: 'keep', oauthClientSecret: 'keep-secret' });
    const after = await mergeBackendConfig(PROJECT, { refreshToken: 'rt' });
    expect(after.oauthClientId).toBe('keep');
    expect(after.oauthClientSecret).toBe('keep-secret');
  });

  it('writes the config file with 0600 permissions', async () => {
    await mergeBackendConfig(PROJECT, { oauthClientId: 'c', oauthClientSecret: 's' });
    const mode = (await stat(backendConfigPath(PROJECT))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('manual writeBackendConfig preserves an existing OAuth connection', async () => {
    await mergeBackendConfig(PROJECT, {
      oauthClientId: 'c',
      oauthClientSecret: 's',
      refreshToken: 'rt',
    });
    const saved = await writeBackendConfig(PROJECT, {
      url: 'https://ref.supabase.co',
      anonKey: 'anon-1',
    });
    expect(saved.oauthClientId).toBe('c');
    expect(saved.oauthClientSecret).toBe('s');
    expect(saved.refreshToken).toBe('rt');
    expect(saved.url).toBe('https://ref.supabase.co');
  });

  it('never leaks OAuth secret or refresh token into the prompt block', async () => {
    const config = await mergeBackendConfig(PROJECT, {
      url: 'https://ref.supabase.co',
      anonKey: 'anon-1',
      oauthClientSecret: 'secret-should-not-appear',
      refreshToken: 'refresh-should-not-appear',
    });
    const block = backendPromptBlock(config, PROJECT) ?? '';
    expect(block).toContain('anonKey: anon-1');
    expect(block).not.toContain('secret-should-not-appear');
    expect(block).not.toContain('refresh-should-not-appear');
    // Every declared secret key's value must be absent from the prompt.
    for (const key of BACKEND_SECRET_KEYS) {
      const value = (config as unknown as Record<string, unknown>)[key];
      if (typeof value === 'string' && value) expect(block).not.toContain(value);
    }
  });
});
