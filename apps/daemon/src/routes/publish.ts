// Per-project Google Play publishing routes
// (/api/projects/:id/publish/android). Registered next to the backend
// routes in server.ts — the publishing config is the store-release sibling
// of the backend connection, and both keep secrets in OD_USER_STATE_DIR.
//
// Config responses go through `redactPlayPublishConfig` (contracts) so the
// service-account key never leaves the daemon. The publish/validate
// endpoints run the androidpublisher edits flow server-side and return a
// structured step log.

import type { Express, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { PLAY_TRACKS, redactPlayPublishConfig, type PlayTrack } from '@open-design/contracts';
import {
  PlayPublishError,
  clearPlayConfig,
  publishAndroid,
  readPlayConfig,
  writePlayConfig,
} from '../integrations/play.js';
import { resolveProjectDir } from '../projects.js';

export interface RegisterPublishRoutesDeps {
  http: {
    sendApiError: (
      res: Response,
      status: number,
      code: string,
      message: string,
    ) => unknown;
  };
  // Lets the web "Publish now" button omit aabPath — the daemon finds the AAB
  // in the project's own workspace instead of the caller passing a host path.
  projects: {
    projectsRoot: string;
    getMetadata: (projectId: string) => unknown;
  };
}

// The two conventional locations a Flutter release bundle lands in: the
// play-publish skill stages it at app/build/release/, and `flutter build
// appbundle` writes the raw output under build/app/outputs/bundle/release/.
const AAB_SEARCH_DIRS = ['app/build/release', 'build/app/outputs/bundle/release'];

// Paths arrive from CLI/agent callers on the same host; require absolute
// paths so nothing silently resolves against the daemon's cwd.
function requireAbsolutePath(value: unknown, label: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !path.isAbsolute(raw)) {
    throw new PlayPublishError(`${label} must be an absolute path.`);
  }
  return raw;
}

export function registerPublishRoutes(app: Express, ctx: RegisterPublishRoutesDeps) {
  const { sendApiError } = ctx.http;

  const handleError = (res: Response, err: unknown) => {
    if (err instanceof PlayPublishError) {
      return sendApiError(res, err.status, 'BAD_REQUEST', err.message);
    }
    sendApiError(res, 500, 'INTERNAL_ERROR', String((err as Error)?.message || err));
  };

  // Discover the release .aab inside the project workspace so the web caller
  // does not need to know a host path. Requires exactly one match.
  const resolveWorkspaceAab = (projectId: string): string => {
    const dir = resolveProjectDir(ctx.projects.projectsRoot, projectId, ctx.projects.getMetadata(projectId));
    const found: string[] = [];
    for (const rel of AAB_SEARCH_DIRS) {
      const abs = path.join(dir, rel);
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(abs);
      } catch {
        continue;
      }
      for (const name of entries) {
        const lower = name.toLowerCase();
        if (lower.endsWith('.aab') || lower.endsWith('.apk')) found.push(path.join(abs, name));
      }
    }
    if (found.length === 0) {
      throw new PlayPublishError(
        'No .aab found in the project workspace. Build a release bundle first (flutter build appbundle --release).',
        404,
      );
    }
    if (found.length > 1) {
      throw new PlayPublishError(`Multiple .aab files found (${found.length}); pass an explicit aabPath.`);
    }
    return found[0]!;
  };

  app.get('/api/projects/:id/publish/android/config', async (req, res) => {
    try {
      /** @type {import('@open-design/contracts').PlayPublishConfigResponse} */
      const body = redactPlayPublishConfig(await readPlayConfig(req.params.id));
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.put('/api/projects/:id/publish/android/config', async (req, res) => {
    try {
      /** @type {import('@open-design/contracts').PlayPublishConfigResponse} */
      const body = redactPlayPublishConfig(
        await writePlayConfig(req.params.id, req.body || {}),
      );
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  app.delete('/api/projects/:id/publish/android/config', async (req, res) => {
    try {
      await clearPlayConfig(req.params.id);
      /** @type {import('@open-design/contracts').PlayPublishConfigResponse} */
      const body = redactPlayPublishConfig(null);
      res.json(body);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Shared body parsing for the publish + validate endpoints. Both run the
  // same edits flow; validate stops before commit.
  const runPublish = async (req: { params: { id: string }; body: unknown }, res: Response, validateOnly: boolean) => {
    try {
      const config = await readPlayConfig(req.params.id);
      const body = (req.body || {}) as {
        aabPath?: unknown;
        track?: unknown;
        listingDir?: unknown;
        releaseStatus?: unknown;
        userFraction?: unknown;
        releaseNotes?: unknown;
      };
      const track = typeof body.track === 'string' && body.track ? body.track : 'internal';
      if (!PLAY_TRACKS.includes(track as PlayTrack)) {
        return sendApiError(res, 400, 'BAD_REQUEST', `track must be one of ${PLAY_TRACKS.join('|')}`);
      }
      const releaseStatus =
        body.releaseStatus === 'draft' || body.releaseStatus === 'completed' ||
        body.releaseStatus === 'inProgress' || body.releaseStatus === 'halted'
          ? body.releaseStatus
          : undefined;
      let userFraction: number | undefined;
      if (typeof body.userFraction === 'number') {
        if (body.userFraction < 0 || body.userFraction > 1) {
          return sendApiError(res, 400, 'BAD_REQUEST', 'userFraction must be between 0 and 1');
        }
        userFraction = body.userFraction;
      }
      const releaseNotes = typeof body.releaseNotes === 'string' && body.releaseNotes.trim()
        ? body.releaseNotes.trim()
        : undefined;
      // aabPath is optional from the web caller: fall back to the workspace AAB.
      const aabPath = body.aabPath !== undefined && body.aabPath !== ''
        ? requireAbsolutePath(body.aabPath, 'aabPath')
        : resolveWorkspaceAab(req.params.id);
      /** @type {import('@open-design/contracts').PlayPublishResponse} */
      const result = await publishAndroid(config, {
        aabPath,
        track: track as PlayTrack,
        listingDir: body.listingDir !== undefined && body.listingDir !== ''
          ? requireAbsolutePath(body.listingDir, 'listingDir')
          : undefined,
        releaseStatus,
        userFraction,
        releaseNotes,
        validateOnly,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  };

  app.post('/api/projects/:id/publish/android', (req, res) => runPublish(req, res, false));
  app.post('/api/projects/:id/publish/android/validate', (req, res) => runPublish(req, res, true));
}
