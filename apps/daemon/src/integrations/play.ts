// Per-project Google Play publishing (androidpublisher v3 edits flow).
// Mirrors the Supabase backend-connection precedent in ./supabase.ts:
// config lives as a mode-0600 JSON file under OD_USER_STATE_DIR (default
// ~/.open-design), outside the project directory, so credentials never
// ship with exported or deployed project files.
//
// SECURITY: the service-account key JSON is a secret. It is stored at rest
// only, redacted to a `hasServiceAccount` boolean by
// `redactPlayPublishConfig` (contracts), and must NEVER appear in artifact
// files, prompts, or logs. Error messages built here never interpolate the
// key or the derived access token.
//
// Auth is a plain service-account JWT grant — RS256 via node:crypto against
// https://oauth2.googleapis.com/token — so no googleapis dependency.

import { createSign } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PLAY_TRACKS,
  type PlayPublishErrorCode,
  type PlayPublishResponse,
  type PlayPublishStep,
  type PlayReleaseStatus,
  type PlayTrack,
} from '@open-design/contracts';

export interface PlayConfig {
  packageName: string;
  /** Full service-account key file content. Secret at rest only. */
  serviceAccountJson?: string | undefined;
}

export class PlayPublishError extends Error {
  status: number;
  code: PlayPublishErrorCode;

  constructor(message: string, status = 400, code: PlayPublishErrorCode = 'bad-input') {
    super(message);
    this.name = 'PlayPublishError';
    this.status = status;
    this.code = code;
  }
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const API_TIMEOUT_MS = 30_000;
// AAB uploads can be large; give the upload call its own generous budget.
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

const EMPTY_CONFIG: PlayConfig = { packageName: '' };

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

// Project ids come from URL params; refuse anything that could escape the
// publish config directory before it is used as a file name.
function assertSafeProjectId(projectId: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(projectId) || projectId === '.' || projectId === '..') {
    throw new PlayPublishError('invalid project id', 400);
  }
  return projectId;
}

export function playConfigPath(projectId: string): string {
  const base = process.env.OD_USER_STATE_DIR || path.join(os.homedir(), '.open-design');
  return path.join(base, 'play', `${assertSafeProjectId(projectId)}.json`);
}

export async function readPlayConfig(projectId: string): Promise<PlayConfig> {
  try {
    const raw = await readFile(playConfigPath(projectId), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      packageName: typeof parsed.packageName === 'string' ? parsed.packageName : '',
      ...(typeof parsed.serviceAccountJson === 'string' && parsed.serviceAccountJson
        ? { serviceAccountJson: parsed.serviceAccountJson }
        : {}),
    };
  } catch (err) {
    if (isErrnoException(err) && err.code === 'ENOENT') return { ...EMPTY_CONFIG };
    throw err;
  }
}

// Android application ids: dot-separated java-style segments.
function normalizePackageName(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) throw new PlayPublishError('Android package name is required.');
  if (!/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(trimmed)) {
    throw new PlayPublishError(
      'Android package name must look like com.example.app (dot-separated identifiers).',
    );
  }
  return trimmed;
}

// Parse + shape-check a service-account key without ever echoing its
// contents; error messages stay generic by design.
function parseServiceAccount(json: string): { clientEmail: string; privateKey: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new PlayPublishError('Service account key must be valid JSON.', 400, 'auth-failed');
  }
  const sa = parsed as { client_email?: unknown; private_key?: unknown };
  if (typeof sa.client_email !== 'string' || typeof sa.private_key !== 'string'
    || !sa.client_email || !sa.private_key.includes('PRIVATE KEY')) {
    throw new PlayPublishError(
      'Service account key JSON must contain client_email and private_key (download the key file from Google Cloud → IAM → Service Accounts).',
      400,
      'auth-failed',
    );
  }
  return { clientEmail: sa.client_email, privateKey: sa.private_key };
}

export async function writePlayConfig(
  projectId: string,
  input: { packageName?: unknown; serviceAccountJson?: unknown },
): Promise<PlayConfig> {
  const current = await readPlayConfig(projectId);
  const serviceAccountInput =
    typeof input.serviceAccountJson === 'string' ? input.serviceAccountJson.trim() : '';
  if (serviceAccountInput) parseServiceAccount(serviceAccountInput);
  const next: PlayConfig = {
    packageName: normalizePackageName(input.packageName ?? current.packageName),
    // Empty/omitted key input keeps any previously saved key, mirroring how
    // the backend connection keeps a saved key when the client sends blank.
    ...(serviceAccountInput || current.serviceAccountJson
      ? { serviceAccountJson: serviceAccountInput || current.serviceAccountJson }
      : {}),
  };
  const file = playConfigPath(projectId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best effort on filesystems that do not support chmod.
  }
  return next;
}

export async function clearPlayConfig(projectId: string): Promise<void> {
  await rm(playConfigPath(projectId), { force: true });
}

// ---- Google service-account auth -------------------------------------------
// RS256 JWT signed with node:crypto, exchanged for an OAuth access token.
// The token and the private key never leave this module except as the
// Authorization header on androidpublisher calls.

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

// Cache minted access tokens per service account (client_email) so repeated
// publishes in a session don't re-sign a JWT + round-trip Google each time.
// Keyed by client_email; a token is reused until 60s before it expires.
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

export async function playAccessToken(serviceAccountJson: string): Promise<string> {
  const { clientEmail, privateKey } = parseServiceAccount(serviceAccountJson);
  const cached = tokenCache.get(clientEmail);
  if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
    JSON.stringify({ iss: clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }),
  )}`;
  let signature: string;
  try {
    signature = createSign('RSA-SHA256').update(unsigned).end().sign(privateKey).toString('base64url');
  } catch {
    throw new PlayPublishError(
      'Could not sign the Google auth JWT — the service account private_key looks malformed.',
      400,
      'auth-failed',
    );
  }
  let resp: Response;
  try {
    resp = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }).toString(),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (err) {
    throw new PlayPublishError(
      `Could not reach Google's token endpoint: ${err instanceof Error ? err.message : String(err)}`,
      502,
      'network',
    );
  }
  const body = (await resp.json().catch(() => null)) as
    | { access_token?: string; expires_in?: number; error?: string; error_description?: string }
    | null;
  if (!resp.ok || !body?.access_token) {
    const detail = body?.error_description || body?.error || `HTTP ${resp.status}`;
    throw new PlayPublishError(
      `Google Play auth failed (${detail}). Check the service-account key is current and the account is invited in Play Console → Users and permissions.`,
      401,
      'auth-failed',
    );
  }
  const ttlSec = typeof body.expires_in === 'number' ? body.expires_in : 3600;
  tokenCache.set(clientEmail, { token: body.access_token, expiresAt: Date.now() + ttlSec * 1000 });
  return body.access_token;
}

// ---- Store listing directory convention -------------------------------------
// <listingDir>/<locale>/listing.json  { title, shortDescription, fullDescription }
// <listingDir>/<locale>/icon.png            (512×512)
// <listingDir>/<locale>/featureGraphic.png  (1024×500)
// <listingDir>/<locale>/phoneScreenshots/*.png|jpg

export interface PlayListingLocale {
  language: string;
  title: string;
  shortDescription: string;
  fullDescription: string;
  icon?: string | undefined;
  featureGraphic?: string | undefined;
  phoneScreenshots: string[];
}

const IMAGE_EXT = /\.(png|jpe?g)$/i;

async function existingFile(...segments: string[]): Promise<string | undefined> {
  const file = path.join(...segments);
  try {
    return (await stat(file)).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

export async function readListingDir(dir: string): Promise<PlayListingLocale[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    throw new PlayPublishError(`Listing directory not found: ${dir}`);
  }
  const locales: PlayListingLocale[] = [];
  for (const entry of entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const localeDir = path.join(dir, entry.name);
    let listing: { title?: unknown; shortDescription?: unknown; fullDescription?: unknown };
    try {
      listing = JSON.parse(await readFile(path.join(localeDir, 'listing.json'), 'utf8'));
    } catch (err) {
      if (isErrnoException(err) && err.code === 'ENOENT') continue; // not a locale folder
      throw new PlayPublishError(`Invalid listing.json in ${localeDir}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (typeof listing.title !== 'string' || !listing.title.trim()) {
      throw new PlayPublishError(`listing.json in ${localeDir} needs a non-empty "title".`);
    }
    let screenshots: string[] = [];
    try {
      screenshots = (await readdir(path.join(localeDir, 'phoneScreenshots')))
        .filter((name) => IMAGE_EXT.test(name))
        .sort()
        .map((name) => path.join(localeDir, 'phoneScreenshots', name));
    } catch {
      // no screenshots folder — fine
    }
    locales.push({
      language: entry.name,
      title: listing.title.trim(),
      shortDescription: typeof listing.shortDescription === 'string' ? listing.shortDescription : '',
      fullDescription: typeof listing.fullDescription === 'string' ? listing.fullDescription : '',
      icon: (await existingFile(localeDir, 'icon.png')) ?? (await existingFile(localeDir, 'icon.jpg')),
      featureGraphic:
        (await existingFile(localeDir, 'featureGraphic.png')) ?? (await existingFile(localeDir, 'featureGraphic.jpg')),
      phoneScreenshots: screenshots,
    });
  }
  if (locales.length === 0) {
    throw new PlayPublishError(
      `Listing directory ${dir} has no <locale>/listing.json entries (expected e.g. ${path.join(dir, 'en-US', 'listing.json')}).`,
    );
  }
  return locales;
}

// ---- androidpublisher v3 edits flow -----------------------------------------

export interface PlayPublishRun {
  aabPath: string;
  track: PlayTrack;
  listingDir?: string | undefined;
  releaseStatus?: PlayReleaseStatus | undefined;
  /** Staged-rollout fraction [0,1]; applied only when status is 'inProgress'. */
  userFraction?: number | undefined;
  /** Default-language release notes for the track release. */
  releaseNotes?: string | undefined;
  validateOnly: boolean;
}

function apiBase(packageName: string): string {
  return `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`;
}

function uploadBase(packageName: string): string {
  return `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`;
}

// Turn a failed androidpublisher response into a typed error. Messages are
// built from Google's error body + our own hints; they never contain the
// access token or the service-account key.
async function playApiError(step: string, resp: Response, packageName: string): Promise<PlayPublishError> {
  const text = await resp.text().catch(() => '');
  let message = `HTTP ${resp.status}`;
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } };
    if (parsed?.error?.message) message = parsed.error.message;
  } catch {
    if (text) message = text.slice(0, 500);
  }
  if (resp.status === 404 && step === 'createEdit') {
    return new PlayPublishError(
      `Google Play has no app entry for package "${packageName}". This first step cannot be automated: create the app once in Play Console (All apps → Create app) with this exact package name, then retry.`,
      404,
      'package-not-found',
    );
  }
  if (resp.status === 401 || resp.status === 403) {
    return new PlayPublishError(
      `Google Play rejected the request at step "${step}" (${message}). Check the service account is linked in Play Console → Users and permissions and has the Release permission.`,
      resp.status,
      'auth-failed',
    );
  }
  if (resp.status === 429) {
    return new PlayPublishError(
      `Google Play API quota exceeded at step "${step}" (${message}). Wait and retry.`,
      429,
      'quota-exceeded',
    );
  }
  if (step === 'uploadBundle') {
    return new PlayPublishError(
      `Google Play rejected the app bundle (${message}). Make sure the .aab is a signed release build (flutter build appbundle --release) with a version code higher than any previous upload.`,
      resp.status,
      'invalid-aab',
    );
  }
  return new PlayPublishError(`Google Play API error at step "${step}": ${message}`, resp.status, 'api-error');
}

async function playFetch(
  step: string,
  token: string,
  packageName: string,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<unknown> {
  const { timeoutMs, ...rest } = init;
  let resp: Response;
  try {
    resp = await fetch(url, {
      ...rest,
      headers: { Authorization: `Bearer ${token}`, ...(rest.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(timeoutMs ?? API_TIMEOUT_MS),
    });
  } catch (err) {
    throw new PlayPublishError(
      `Could not reach the Google Play API at step "${step}": ${err instanceof Error ? err.message : String(err)}`,
      502,
      'network',
    );
  }
  if (!resp.ok) throw await playApiError(step, resp, packageName);
  const text = await resp.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

function imageContentType(file: string): string {
  return /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png';
}

/**
 * Run the full androidpublisher v3 edits flow:
 * create edit → upload AAB → listings → images → track release → validate
 * [→ commit]. Returns a structured step log; never throws — failures land
 * in `{ ok: false, error, errorCode, steps }` so every caller (route, CLI,
 * agent) gets the same typed shape.
 */
export async function publishAndroid(config: PlayConfig, run: PlayPublishRun): Promise<PlayPublishResponse> {
  const steps: PlayPublishStep[] = [];
  const fail = (err: unknown): PlayPublishResponse => {
    const e = err instanceof PlayPublishError
      ? err
      : new PlayPublishError(err instanceof Error ? err.message : String(err), 500, 'api-error');
    return {
      ok: false,
      validateOnly: run.validateOnly,
      track: run.track,
      steps,
      error: e.message,
      errorCode: e.code,
    };
  };
  const step = async <T>(name: string, work: () => Promise<T>, detail?: (result: T) => string): Promise<T> => {
    try {
      const result = await work();
      steps.push({ step: name, ok: true, ...(detail ? { detail: detail(result) } : {}) });
      return result;
    } catch (err) {
      steps.push({ step: name, ok: false, ...(err instanceof Error ? { detail: err.message } : {}) });
      throw err;
    }
  };

  try {
    if (!config.packageName || !config.serviceAccountJson) {
      throw new PlayPublishError(
        'Google Play publishing is not configured for this project. Save a package name and service-account key first (Settings → Publishing, or `od publish config set`).',
      );
    }
    if (!PLAY_TRACKS.includes(run.track)) {
      throw new PlayPublishError(`Unknown track "${run.track}" (expected ${PLAY_TRACKS.join('|')}).`);
    }
    const packageName = config.packageName;

    // Read local inputs before touching the network.
    let aab: Buffer;
    try {
      aab = await readFile(run.aabPath);
    } catch {
      throw new PlayPublishError(`App bundle not found or unreadable: ${run.aabPath}`, 400, 'invalid-aab');
    }
    const listing = run.listingDir ? await readListingDir(run.listingDir) : [];

    const token = await step('auth', () => playAccessToken(config.serviceAccountJson!));
    const base = apiBase(packageName);
    const upload = uploadBase(packageName);

    const edit = (await step(
      'createEdit',
      () => playFetch('createEdit', token, packageName, `${base}/edits`, { method: 'POST' }),
      (r) => `edit ${(r as { id?: string })?.id ?? ''}`.trim(),
    )) as { id: string };
    const editId = encodeURIComponent(edit.id);

    // .aab uploads to the bundles endpoint; .apk to the apks endpoint. Both
    // return { versionCode } and slot into the same track release.
    const isApk = run.aabPath.toLowerCase().endsWith('.apk');
    const uploadKind = isApk ? 'apks' : 'bundles';
    const bundle = (await step(
      'uploadBundle',
      () => playFetch('uploadBundle', token, packageName, `${upload}/edits/${editId}/${uploadKind}?uploadType=media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(aab),
        timeoutMs: UPLOAD_TIMEOUT_MS,
      }),
      (r) => `versionCode ${(r as { versionCode?: number })?.versionCode ?? '?'}`,
    )) as { versionCode: number };

    for (const locale of listing) {
      const lang = encodeURIComponent(locale.language);
      await step(`listing:${locale.language}`, () =>
        playFetch(`listing:${locale.language}`, token, packageName, `${base}/edits/${editId}/listings/${lang}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            language: locale.language,
            title: locale.title,
            shortDescription: locale.shortDescription,
            fullDescription: locale.fullDescription,
          }),
        }));
      const images: Array<[string, string[]]> = [
        ['icon', locale.icon ? [locale.icon] : []],
        ['featureGraphic', locale.featureGraphic ? [locale.featureGraphic] : []],
        ['phoneScreenshots', locale.phoneScreenshots],
      ];
      for (const [imageType, files] of images) {
        if (files.length === 0) continue;
        await step(`images:${locale.language}:${imageType}`, async () => {
          // Replace, don't append: repeated publishes would otherwise pile
          // screenshots up to Play's per-type limit and then fail.
          await playFetch(`images:${locale.language}:${imageType}`, token, packageName,
            `${base}/edits/${editId}/listings/${lang}/${imageType}`, { method: 'DELETE' });
          for (const file of files) {
            await playFetch(`images:${locale.language}:${imageType}`, token, packageName,
              `${upload}/edits/${editId}/listings/${lang}/${imageType}?uploadType=media`, {
                method: 'POST',
                headers: { 'Content-Type': imageContentType(file) },
                body: new Uint8Array(await readFile(file)),
                timeoutMs: UPLOAD_TIMEOUT_MS,
              });
          }
        }, () => `${files.length} file${files.length === 1 ? '' : 's'}`);
      }
    }

    const releaseStatus = run.releaseStatus ?? 'completed';
    // userFraction is only valid for a staged ('inProgress') rollout; Google
    // rejects it on completed/draft releases, so gate it on the status.
    const stagedFraction = releaseStatus === 'inProgress' && typeof run.userFraction === 'number'
      ? Math.min(Math.max(run.userFraction, 0), 1)
      : undefined;
    await step('track', () =>
      playFetch('track', token, packageName, `${base}/edits/${editId}/tracks/${encodeURIComponent(run.track)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          track: run.track,
          releases: [{
            status: releaseStatus,
            versionCodes: [String(bundle.versionCode)],
            ...(stagedFraction !== undefined ? { userFraction: stagedFraction } : {}),
            ...(run.releaseNotes && run.releaseNotes.trim()
              ? { releaseNotes: [{ language: 'en-US', text: run.releaseNotes.trim() }] }
              : {}),
          }],
        }),
      }), () => `${run.track} (${releaseStatus}${stagedFraction !== undefined ? ` ${Math.round(stagedFraction * 100)}%` : ''})`);

    await step('validate', () =>
      playFetch('validate', token, packageName, `${base}/edits/${editId}:validate`, { method: 'POST' }));

    if (!run.validateOnly) {
      await step('commit', () =>
        playFetch('commit', token, packageName, `${base}/edits/${editId}:commit`, { method: 'POST' }));
    }

    return {
      ok: true,
      validateOnly: run.validateOnly,
      track: run.track,
      versionCode: bundle.versionCode,
      steps,
    };
  } catch (err) {
    return fail(err);
  }
}
