// Flutter live-preview routes. The daemon owns the `flutter run` web-server
// (start/stop/status/hot-restart) and watches app/lib for changes to auto
// hot-restart, so edits show up live. The served port is proxied elsewhere with
// the cross-origin-isolation headers CanvasKit needs.

import type { Express, Request, Response } from 'express';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { FlutterPreviewResponse } from '@open-design/contracts';
import { resolveProjectDir } from '../projects.js';
import {
  getPreview,
  hotRestart,
  startPreview,
  stopPreview,
  type FlutterPreview,
} from '../integrations/flutter-preview.js';
import os from 'node:os';
import {
  connectWireless,
  listDevices,
  pairWireless,
  FlutterDeviceError,
} from '../integrations/flutter-device.js';
import {
  apkUrl,
  buildApk,
  lanAddress,
  RELEASE_APK_REL,
  FlutterInstallError,
} from '../integrations/flutter-install.js';
import { getDeviceRun, startDeviceRun, stopDeviceRun } from '../integrations/flutter-run.js';

export interface RegisterFlutterRoutesDeps {
  http: {
    sendApiError: (res: Response, status: number, code: string, message: string) => unknown;
  };
  projects: {
    projectsRoot: string;
    getMetadata: (projectId: string) => unknown;
  };
}

// Ask the OS for a free TCP port (bind :0, read it back, release).
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

// Per-project file watcher: any change under app/lib triggers a debounced hot
// restart. Kept beside the preview process so stop() can close it.
const watchers = new Map<string, fs.FSWatcher>();
const debounces = new Map<string, ReturnType<typeof setTimeout>>();

function watchForHotRestart(projectId: string, appDir: string): void {
  const libDir = path.join(appDir, 'lib');
  if (watchers.has(projectId) || !fs.existsSync(libDir)) return;
  const watcher = fs.watch(libDir, { recursive: true }, () => {
    const prev = debounces.get(projectId);
    if (prev) clearTimeout(prev);
    debounces.set(projectId, setTimeout(() => hotRestart(projectId), 250));
  });
  watchers.set(projectId, watcher);
}

function stopWatching(projectId: string): void {
  watchers.get(projectId)?.close();
  watchers.delete(projectId);
  const d = debounces.get(projectId);
  if (d) clearTimeout(d);
  debounces.delete(projectId);
}

function toResponse(projectId: string, preview: FlutterPreview | null): FlutterPreviewResponse {
  if (!preview) return { projectId, port: 0, status: 'none', url: '' };
  return {
    projectId,
    port: preview.port,
    status: preview.status,
    // The proxied path (COOP/COEP injected) the iframe loads; relative so it
    // works through the web app's /api proxy to the daemon.
    url: `/api/projects/${encodeURIComponent(projectId)}/flutter/preview/app/`,
    ...(preview.error ? { error: preview.error } : {}),
  };
}

export function registerFlutterRoutes(app: Express, ctx: RegisterFlutterRoutesDeps) {
  const { sendApiError } = ctx.http;

  const appDirOf = (projectId: string): string => {
    const dir = resolveProjectDir(ctx.projects.projectsRoot, projectId, ctx.projects.getMetadata(projectId));
    return path.join(dir, 'app');
  };

  app.post('/api/projects/:id/flutter/preview', async (req, res) => {
    try {
      const appDir = appDirOf(req.params.id);
      if (!fs.existsSync(appDir)) {
        return sendApiError(res, 404, 'NOT_FOUND', 'No Flutter app/ directory yet — scaffold the app first.');
      }
      const running = getPreview(req.params.id);
      if (running && running.status !== 'stopped' && running.status !== 'error') {
        return res.json(toResponse(req.params.id, running));
      }
      const port = await freePort();
      const preview = startPreview({ projectId: req.params.id, appDir, port });
      watchForHotRestart(req.params.id, appDir);
      res.json(toResponse(req.params.id, preview));
    } catch (err) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String((err as Error)?.message || err));
    }
  });

  app.get('/api/projects/:id/flutter/preview', (req, res) => {
    res.json(toResponse(req.params.id, getPreview(req.params.id)));
  });

  app.post('/api/projects/:id/flutter/preview/restart', (req, res) => {
    const ok = hotRestart(req.params.id);
    if (!ok) return sendApiError(res, 409, 'CONFLICT', 'No running preview to restart.');
    res.json(toResponse(req.params.id, getPreview(req.params.id)));
  });

  app.delete('/api/projects/:id/flutter/preview', (req, res) => {
    stopWatching(req.params.id);
    const stopped = stopPreview(req.params.id);
    res.json({ ok: stopped, ...toResponse(req.params.id, null) });
  });

  // Proxy the flutter dev-server through the daemon, injecting the cross-origin
  // isolation headers CanvasKit needs (SharedArrayBuffer/wasm workers). The web
  // preview iframe points at this path; the raw dev-server omits these headers,
  // so a direct iframe of localhost:<port> would fail to load CanvasKit.
  const proxy = async (req: Request, res: Response) => {
    const projectId = String(req.params.id);
    const preview = getPreview(projectId);
    if (!preview || preview.status !== 'ready') {
      return sendApiError(res, 503, 'UNAVAILABLE', 'Flutter preview is not running/ready.');
    }
    // Express 5 named wildcard: `*rest` captures the remainder as an array.
    const restParam = (req.params as Record<string, unknown>).rest;
    const rest = Array.isArray(restParam) ? restParam.join('/') : String(restParam ?? '');
    const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const target = `http://localhost:${preview.port}/${rest}${query}`;
    try {
      // Preview serving is GET/HEAD (static Flutter web assets); no body to
      // forward, which keeps the proxy simple and stream-only.
      const accept = req.headers.accept;
      const upstream = await fetch(target, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: { accept: (Array.isArray(accept) ? accept[0] : accept) ?? '*/*' },
      });
      res.status(upstream.status);
      const ct = upstream.headers.get('content-type');
      if (ct) res.setHeader('content-type', ct);
      // The isolation headers — the whole point of proxying.
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      const prefix = `/api/projects/${encodeURIComponent(projectId)}/flutter/preview/app/`;
      if (ct && ct.includes('text/html')) {
        // Flutter's index.html ships `<base href="/">`; served under the proxy
        // prefix that makes every asset (main.dart.js, canvaskit/*, flutter
        // bootstrap) resolve at the site root and 404 -> blank canvas. Rewrite
        // the base href to the proxy prefix so assets load. HTML is small, so
        // buffering is fine.
        const html = (await upstream.text()).replace(
          /<base href="\/"\s*\/?>/i,
          `<base href="${prefix}">`,
        );
        res.setHeader('content-length', Buffer.byteLength(html));
        res.end(html);
      } else if (upstream.body) {
        Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
      } else {
        res.end();
      }
    } catch (err) {
      sendApiError(res, 502, 'BAD_GATEWAY', `Preview proxy failed: ${(err as Error).message}`);
    }
  };
  app.all('/api/projects/:id/flutter/preview/app', proxy);
  app.all('/api/projects/:id/flutter/preview/app/*rest', proxy);

  // ---- Physical devices (USB + wireless) ----------------------------------

  const deviceError = (res: Response, err: unknown) => {
    if (err instanceof FlutterDeviceError) return sendApiError(res, err.status, 'BAD_REQUEST', err.message);
    sendApiError(res, 500, 'INTERNAL_ERROR', String((err as Error)?.message || err));
  };

  app.get('/api/projects/:id/flutter/devices', async (_req, res) => {
    try {
      /** @type {import('@open-design/contracts').FlutterDevice[]} */
      const body = await listDevices();
      res.json(body);
    } catch (err) {
      deviceError(res, err);
    }
  });

  app.post('/api/projects/:id/flutter/pair', async (req, res) => {
    try {
      const host = typeof req.body?.host === 'string' ? req.body.host : '';
      const code = typeof req.body?.code === 'string' ? req.body.code : '';
      const result = await pairWireless({ host, code });
      res.json(result);
    } catch (err) {
      deviceError(res, err);
    }
  });

  app.post('/api/projects/:id/flutter/connect', async (req, res) => {
    try {
      const host = typeof req.body?.host === 'string' ? req.body.host : '';
      const result = await connectWireless(host);
      res.json(result);
    } catch (err) {
      deviceError(res, err);
    }
  });

  // ---- Scan-to-install: build APK + expose it on the LAN ------------------

  app.post('/api/projects/:id/flutter/install', async (req, res) => {
    try {
      const appDir = appDirOf(req.params.id);
      if (!fs.existsSync(appDir)) {
        return sendApiError(res, 404, 'NOT_FOUND', 'No Flutter app/ directory yet — scaffold the app first.');
      }
      const build = await buildApk(appDir);
      if (!build.ok) {
        return res.json({ ok: false, error: build.error });
      }
      const lanIp = lanAddress(os.networkInterfaces());
      if (!lanIp) {
        return res.json({ ok: false, error: 'No LAN address found — the phone must be on the same network to download the APK.' });
      }
      const port = req.socket.localPort ?? 0;
      /** @type {import('@open-design/contracts').FlutterInstallResponse} */
      const body = { ok: true, apkUrl: apkUrl(lanIp, port, req.params.id) };
      res.json(body);
    } catch (err) {
      if (err instanceof FlutterInstallError) return sendApiError(res, err.status, 'BAD_REQUEST', err.message);
      sendApiError(res, 500, 'INTERNAL_ERROR', String((err as Error)?.message || err));
    }
  });

  // ---- Run on a connected device (USB/wireless) ---------------------------

  app.post('/api/projects/:id/flutter/run', (req, res) => {
    try {
      const appDir = appDirOf(req.params.id);
      if (!fs.existsSync(appDir)) {
        return sendApiError(res, 404, 'NOT_FOUND', 'No Flutter app/ directory yet — scaffold the app first.');
      }
      const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : '';
      if (!deviceId) return sendApiError(res, 400, 'BAD_REQUEST', 'deviceId is required.');
      const run = startDeviceRun({ projectId: req.params.id, deviceId, appDir });
      res.json(run);
    } catch (err) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String((err as Error)?.message || err));
    }
  });

  app.get('/api/projects/:id/flutter/run', (req, res) => {
    res.json(getDeviceRun(req.params.id) ?? { projectId: req.params.id, deviceId: '', status: 'stopped' });
  });

  app.delete('/api/projects/:id/flutter/run', (req, res) => {
    res.json({ ok: stopDeviceRun(req.params.id) });
  });

  // The phone downloads the built APK from here (opened via the scan QR / URL).
  app.get('/api/projects/:id/flutter/apk', (req, res) => {
    const apkPath = path.join(appDirOf(req.params.id), RELEASE_APK_REL);
    if (!fs.existsSync(apkPath)) {
      return sendApiError(res, 404, 'NOT_FOUND', 'No built APK — run install first.');
    }
    res.setHeader('content-type', 'application/vnd.android.package-archive');
    res.setHeader('content-disposition', 'attachment; filename="app-release.apk"');
    fs.createReadStream(apkPath).pipe(res);
  });
}
