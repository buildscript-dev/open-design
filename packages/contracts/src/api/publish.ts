// Shared DTOs for per-project Google Play publishing
// (/api/projects/:id/publish/android). The daemon stores
// `{ packageName, serviceAccountJson }` per project; the service-account
// JSON is a secret and API responses NEVER echo it back — clients only see
// the packageName (non-secret) plus a boolean `hasServiceAccount` flag.
// The service-account key must never reach artifact files, prompts, or logs.

export type PlayPublishProvider = 'google-play';

export type PlayTrack = 'internal' | 'alpha' | 'beta' | 'production';

/** Runtime const so daemon route + `od publish` CLI validate the same list. */
export const PLAY_TRACKS: readonly PlayTrack[] = ['internal', 'alpha', 'beta', 'production'];

// 'inProgress' is a staged rollout (paired with userFraction); 'halted' pauses
// one. 'completed' = full rollout, 'draft' = unreviewed.
export type PlayReleaseStatus = 'draft' | 'completed' | 'inProgress' | 'halted';

/** Request body for `PUT /api/projects/:id/publish/android/config`. */
export interface PlayPublishConfigInput {
  /** Android application id, e.g. com.example.app. Non-secret. */
  packageName: string;
  /**
   * Google Cloud service-account key JSON (the full file content). Secret —
   * stored at rest only, never echoed, never injected into artifacts,
   * prompts, or logs. Omitted/empty keeps any previously saved key.
   */
  serviceAccountJson?: string;
}

/**
 * Redacted view for `GET`/`PUT`/`DELETE /api/projects/:id/publish/android/config`.
 * Contains no key material by construction.
 */
export interface PlayPublishConfigResponse {
  provider: PlayPublishProvider;
  connected: boolean;
  /** Non-secret; echoed as stored. */
  packageName: string;
  hasServiceAccount: boolean;
}

/**
 * Pure redaction helper — the single place a stored publishing config is
 * turned into a client-visible shape. The service-account JSON is reduced
 * to a boolean so a route handler cannot accidentally leak it.
 */
export function redactPlayPublishConfig(config: {
  packageName?: string | undefined;
  serviceAccountJson?: string | undefined;
} | null | undefined): PlayPublishConfigResponse {
  const packageName = typeof config?.packageName === 'string' ? config.packageName : '';
  const hasServiceAccount =
    typeof config?.serviceAccountJson === 'string' && config.serviceAccountJson.length > 0;
  return {
    provider: 'google-play',
    connected: Boolean(packageName && hasServiceAccount),
    packageName,
    hasServiceAccount,
  };
}

/**
 * Request body for `POST /api/projects/:id/publish/android` and
 * `POST /api/projects/:id/publish/android/validate`.
 */
export interface PlayPublishInput {
  /**
   * Absolute path to the release .aab on the daemon host. Optional: when
   * omitted, the daemon resolves the bundle from the project workspace
   * (`app/build/release/` or `build/app/outputs/bundle/release/`), which is how
   * the web "Publish now" button triggers a publish without a host path.
   */
  aabPath?: string;
  /** Defaults to 'internal'. */
  track?: PlayTrack;
  /**
   * Absolute path to a conventional store-listing directory:
   * `<dir>/<locale>/listing.json` (+ optional icon.png, featureGraphic.png,
   * phoneScreenshots/*). Optional — omit to publish the bundle only.
   */
  listingDir?: string;
  /** Track release status. Defaults to 'completed'. */
  releaseStatus?: PlayReleaseStatus;
  /**
   * Staged-rollout fraction in [0,1] (e.g. 0.1 = 10%). Only meaningful with
   * releaseStatus 'inProgress'; ignored otherwise.
   */
  userFraction?: number;
  /** Release notes (default-language 'en-US') attached to the track release. */
  releaseNotes?: string;
}

/** Stable machine-readable failure categories for the publish flow. */
export type PlayPublishErrorCode =
  | 'auth-failed'
  | 'package-not-found'
  | 'quota-exceeded'
  | 'invalid-aab'
  | 'bad-input'
  | 'network'
  | 'api-error';

/** One step of the androidpublisher edits flow, in execution order. */
export interface PlayPublishStep {
  /** e.g. 'auth', 'createEdit', 'uploadBundle', 'listing:en-US', 'track', 'validate', 'commit'. */
  step: string;
  ok: boolean;
  detail?: string;
}

/** Response body for the publish + validate endpoints. */
export interface PlayPublishResponse {
  ok: boolean;
  /** True when the edit was validated but intentionally not committed. */
  validateOnly: boolean;
  track?: PlayTrack;
  /** Version code Google parsed out of the uploaded bundle. */
  versionCode?: number;
  steps: PlayPublishStep[];
  error?: string;
  errorCode?: PlayPublishErrorCode;
}
