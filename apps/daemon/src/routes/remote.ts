// Secure remote-access routes + the auth middleware that gates every /api
// request when a non-localhost caller reaches the daemon. See
// integrations/remote-access.ts for the threat model. Enabling/disabling remote
// access is itself localhost-only, so a remote (even paired) client cannot turn
// it off or rotate the token.

import type { Express, NextFunction, Request, Response } from 'express';
import os from 'node:os';
import type {
  RemoteAccessStatusResponse,
  RemoteEnableResponse,
} from '@open-design/contracts';
import {
  authorizeRequest,
  disableRemoteAccess,
  enableRemoteAccess,
  isLocalAddress,
  readRemoteAccess,
  type RemoteAccessState,
} from '../integrations/remote-access.js';
import { lanAddress } from '../integrations/flutter-install.js';

// Cached state so the per-request middleware never touches disk. Refreshed at
// startup and after every enable/disable.
let cached: RemoteAccessState = { enabled: false };

export async function refreshRemoteAccessCache(): Promise<void> {
  cached = await readRemoteAccess();
}

function lanUrl(port: number): string | undefined {
  const ip = lanAddress(os.networkInterfaces());
  return ip ? `http://${ip}:${port}` : undefined;
}

export interface RemoteRoutesDeps {
  http: { sendApiError: (res: Response, status: number, code: string, message: string) => unknown };
}

/** Express middleware: enforce the paired token for remote callers on /api.
 *  Must be registered BEFORE the /api routes (self-contained error response so
 *  it can sit right after the JSON body parser, ahead of any route deps). */
export function remoteAccessMiddleware(req: Request, res: Response, next: NextFunction) {
  if (!req.path.startsWith('/api')) return next();
  const decision = authorizeRequest(cached, {
    address: req.socket.remoteAddress,
    authHeader: req.headers.authorization,
  });
  if (decision.ok) return next();
  res.status(decision.status).json({
    error: { code: decision.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', message: decision.reason },
  });
}

export function registerRemoteRoutes(app: Express, ctx: RemoteRoutesDeps) {
  const { sendApiError } = ctx.http;

  const requireLocal = (req: Request, res: Response): boolean => {
    if (isLocalAddress(req.socket.remoteAddress)) return true;
    sendApiError(res, 403, 'FORBIDDEN', 'Remote access can only be enabled or disabled from the local machine.');
    return false;
  };

  app.get('/api/remote/status', (req, res) => {
    const lu = cached.enabled ? lanUrl(req.socket.localPort ?? 0) : undefined;
    const body: RemoteAccessStatusResponse = {
      enabled: cached.enabled,
      hasToken: Boolean(cached.token),
      ...(lu ? { lanUrl: lu } : {}),
      ...(cached.createdAt ? { createdAt: cached.createdAt } : {}),
      ...(cached.label ? { label: cached.label } : {}),
    };
    res.json(body);
  });

  app.post('/api/remote/enable', async (req, res) => {
    if (!requireLocal(req, res)) return;
    try {
      const label = typeof req.body?.label === 'string' && req.body.label.trim() ? req.body.label.trim() : undefined;
      const state = await enableRemoteAccess(new Date().toISOString(), label);
      await refreshRemoteAccessCache();
      const lu = lanUrl(req.socket.localPort ?? 0);
      const body: RemoteEnableResponse = {
        enabled: true,
        token: state.token!,
        createdAt: state.createdAt!,
        ...(lu ? { lanUrl: lu } : {}),
      };
      res.json(body);
    } catch (err) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String((err as Error)?.message || err));
    }
  });

  app.delete('/api/remote/disable', async (req, res) => {
    if (!requireLocal(req, res)) return;
    try {
      await disableRemoteAccess();
      await refreshRemoteAccessCache();
      res.json({ enabled: false, hasToken: false } satisfies RemoteAccessStatusResponse);
    } catch (err) {
      sendApiError(res, 500, 'INTERNAL_ERROR', String((err as Error)?.message || err));
    }
  });
}
