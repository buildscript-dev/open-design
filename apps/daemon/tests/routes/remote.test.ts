// Remote-access pairing lifecycle over the running daemon (localhost, which the
// middleware always allows). The remote-rejection path is unit-tested in
// integrations/remote-access.test.ts (authorizeRequest).

import type http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../../src/server.js';

describe('remote access routes', () => {
  let server: http.Server;
  let baseUrl: string;
  let stateRoot: string;
  let prev: string | undefined;

  beforeAll(async () => {
    prev = process.env.OD_USER_STATE_DIR;
    stateRoot = await mkdtemp(path.join(os.tmpdir(), 'od-remote-route-'));
    process.env.OD_USER_STATE_DIR = stateRoot;
    const started = (await startServer({ port: 0, returnServer: true })) as { url: string; server: http.Server };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    await fetch(`${baseUrl}/api/remote/disable`, { method: 'DELETE' }).catch(() => {});
    if (prev === undefined) delete process.env.OD_USER_STATE_DIR;
    else process.env.OD_USER_STATE_DIR = prev;
    await rm(stateRoot, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('starts disabled', async () => {
    const resp = await fetch(`${baseUrl}/api/remote/status`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ enabled: false, hasToken: false });
  });

  it('enable returns the token once; status then reports enabled without echoing it', async () => {
    const enable = await fetch(`${baseUrl}/api/remote/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'my phone' }),
    });
    expect(enable.status).toBe(200);
    const body = await enable.json() as { enabled: boolean; token: string };
    expect(body.enabled).toBe(true);
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{40,}$/);

    const status = await fetch(`${baseUrl}/api/remote/status`);
    const s = await status.json() as { enabled: boolean; hasToken: boolean };
    expect(s).toMatchObject({ enabled: true, hasToken: true });
    // Status must never echo the token.
    expect(JSON.stringify(s)).not.toContain(body.token);
  });

  it('local /api requests keep working while remote access is enabled', async () => {
    // A normal localhost API call is unaffected by the gate.
    const resp = await fetch(`${baseUrl}/api/projects/nonexistent/flutter/preview`);
    expect(resp.status).toBe(200);
  });

  it('disable clears it', async () => {
    const resp = await fetch(`${baseUrl}/api/remote/disable`, { method: 'DELETE' });
    expect(resp.status).toBe(200);
    expect(await (await fetch(`${baseUrl}/api/remote/status`)).json()).toMatchObject({ enabled: false });
  });
});
