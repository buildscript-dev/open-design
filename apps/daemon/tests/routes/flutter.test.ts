// Flutter preview route wiring. The spawn happy-path needs the Flutter SDK +
// a scaffolded app/ (user-verified); here we cover the SDK-independent paths:
// start 404s without an app/, status reports 'none', restart 409s with nothing
// running, and stop is a safe no-op.

import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../../src/server.js';
import {
  startPreview,
  stopPreview,
  getPreview,
  type FlutterSpawner,
  type SpawnedProcess,
} from '../../src/integrations/flutter-preview.js';

describe('flutter preview routes', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const started = (await startServer({ port: 0, returnServer: true })) as {
      url: string;
      server: http.Server;
    };
    baseUrl = started.url;
    server = started.server;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const route = (id = 'flutter-route-project') => `${baseUrl}/api/projects/${id}/flutter/preview`;

  it('start 404s when the project has no app/ directory', async () => {
    const resp = await fetch(route(), { method: 'POST' });
    expect(resp.status).toBe(404);
    expect(await resp.text()).toMatch(/scaffold the app first|app\/ directory/i);
  });

  it('status reports none when no preview is running', async () => {
    const resp = await fetch(route());
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ projectId: 'flutter-route-project', port: 0, status: 'none', url: '' });
  });

  it('restart 409s when nothing is running', async () => {
    const resp = await fetch(`${route()}/restart`, { method: 'POST' });
    expect(resp.status).toBe(409);
  });

  it('stop is a safe no-op when nothing is running', async () => {
    const resp = await fetch(route(), { method: 'DELETE' });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ ok: false, status: 'none' });
  });

  describe('device routes (guards, no binary spawn)', () => {
    it('pair 400s without host + code', async () => {
      const resp = await fetch(`${baseUrl}/api/projects/p/flutter/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(resp.status).toBe(400);
    });

    it('connect 400s without a host', async () => {
      const resp = await fetch(`${baseUrl}/api/projects/p/flutter/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(resp.status).toBe(400);
    });

    it('apk download 404s when no APK has been built', async () => {
      const resp = await fetch(`${baseUrl}/api/projects/flutter-no-apk/flutter/apk`);
      expect(resp.status).toBe(404);
    });
  });

  describe('preview proxy (COOP/COEP)', () => {
    const pid = 'flutter-proxy-project';
    let upstream: http.Server;
    let stdoutCb: ((c: unknown) => void) | undefined;

    beforeAll(async () => {
      upstream = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end('<html>flutter-index</html>');
      });
      await new Promise<void>((resolve) => upstream.listen(0, resolve));
      const upstreamPort = (upstream.address() as { port: number }).port;

      // Controllable fake process: capture the stdout handler so we can feed the
      // "served" line and flip the preview to ready, pointing at the fake upstream.
      const proc: SpawnedProcess = {
        stdin: { write: () => {} },
        stdout: { on: (_e, cb) => { stdoutCb = cb; } },
        stderr: { on: () => {} },
        on: () => {},
        kill: () => {},
      };
      const spawner: FlutterSpawner = () => proc;
      startPreview({ projectId: pid, appDir: '/x', port: upstreamPort, spawn: spawner });
    });

    afterAll(async () => {
      stopPreview(pid);
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    });

    it('503s while the preview is not ready, then proxies with isolation headers once ready', async () => {
      expect(getPreview(pid)?.status).toBe('starting');
      const notReady = await fetch(`${baseUrl}/api/projects/${pid}/flutter/preview/app/`);
      expect(notReady.status).toBe(503);

      // Flip to ready via the served line, then the proxy forwards + adds COOP/COEP.
      stdoutCb?.(`lib/main.dart is being served at ${getPreview(pid)?.url}`);
      expect(getPreview(pid)?.status).toBe('ready');

      const ok = await fetch(`${baseUrl}/api/projects/${pid}/flutter/preview/app/`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(ok.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
      expect(await ok.text()).toContain('flutter-index');
    });
  });
});
