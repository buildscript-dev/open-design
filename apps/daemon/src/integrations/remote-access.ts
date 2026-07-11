// Secure remote access for OD Remote (phone/other device driving the daemon).
//
// THREAT MODEL: the daemon can run arbitrary CLIs, spawn agents, and read the
// user's files. So remote access is:
//   - OFF by default. The daemon binds localhost only until the user opts in.
//   - When enabled, every request from a NON-localhost address must carry a
//     paired bearer token (Authorization: Bearer <token>). Localhost requests
//     stay unauthenticated so the local web/CLI are unaffected.
//   - The token is high-entropy, stored 0600 outside the project, compared in
//     constant time, and rotatable. Pairing hands it to a device once (QR).
//
// This module is pure/persistence + verification; the Express middleware and
// the LAN bind live in the server + routes and consume these.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface RemoteAccessState {
  /** LAN access opt-in. When false the daemon must stay localhost-only. */
  enabled: boolean;
  /** Bearer token required from non-localhost callers. Secret at rest only. */
  token?: string;
  createdAt?: string;
  /** Human label for the paired device, if any. */
  label?: string;
}

const EMPTY: RemoteAccessState = { enabled: false };

function statePath(): string {
  const base = process.env.OD_USER_STATE_DIR || path.join(os.homedir(), '.open-design');
  return path.join(base, 'remote-access.json');
}

export async function readRemoteAccess(): Promise<RemoteAccessState> {
  try {
    const parsed = JSON.parse(await readFile(statePath(), 'utf8'));
    return {
      enabled: parsed.enabled === true,
      ...(typeof parsed.token === 'string' && parsed.token ? { token: parsed.token } : {}),
      ...(typeof parsed.createdAt === 'string' ? { createdAt: parsed.createdAt } : {}),
      ...(typeof parsed.label === 'string' ? { label: parsed.label } : {}),
    };
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...EMPTY };
    }
    throw err;
  }
}

async function writeState(state: RemoteAccessState): Promise<void> {
  const file = statePath();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

/** Enable remote access, minting a fresh token (rotates any existing one). */
export async function enableRemoteAccess(nowIso: string, label?: string): Promise<RemoteAccessState> {
  const state: RemoteAccessState = {
    enabled: true,
    token: randomBytes(32).toString('base64url'),
    createdAt: nowIso,
    ...(label ? { label } : {}),
  };
  await writeState(state);
  return state;
}

/** Disable remote access and forget the token (daemon should re-bind localhost). */
export async function disableRemoteAccess(): Promise<void> {
  await rm(statePath(), { force: true });
}

/** True for loopback callers, who never need a token. */
export function isLocalAddress(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1' || a === 'localhost';
}

/** Constant-time token check. */
export function verifyToken(expected: string | undefined, presented: string | undefined): boolean {
  if (!expected || !presented) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Extract a bearer token from an Authorization header value. */
export function bearerFrom(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1] : undefined;
}

/**
 * The authorization decision for one request. Localhost is always allowed.
 * Remote callers are allowed only when remote access is enabled AND they
 * present the paired token. Enforced by the middleware.
 */
export function authorizeRequest(
  state: RemoteAccessState,
  input: { address: string | undefined; authHeader: string | undefined },
): { ok: true } | { ok: false; status: number; reason: string } {
  if (isLocalAddress(input.address)) return { ok: true };
  if (!state.enabled) {
    return { ok: false, status: 403, reason: 'Remote access is disabled on this daemon.' };
  }
  if (!verifyToken(state.token, bearerFrom(input.authHeader))) {
    return { ok: false, status: 401, reason: 'A valid pairing token is required for remote access.' };
  }
  return { ok: true };
}
