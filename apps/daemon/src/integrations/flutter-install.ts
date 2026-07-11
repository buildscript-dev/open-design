// Scan-to-install support: build a release APK and expose it on the LAN so a
// phone can download + sideload it. `flutter build apk` and the LAN-address
// lookup are injected so this unit-tests without the SDK or a real network.
//
// The QR image (encoding the apkUrl for the phone camera) is rendered by the
// web layer; this module returns the apkUrl + LAN address. Installing a
// sideloaded APK requires the phone to allow unknown sources — a one-time
// device setting, surfaced in the UI.

import path from 'node:path';
import type { NetworkInterfaceInfo } from 'node:os';
import type { Exec } from './flutter-device.js';

export class FlutterInstallError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'FlutterInstallError';
    this.status = status;
  }
}

/** Where `flutter build apk --release` writes the bundle. */
export const RELEASE_APK_REL = 'build/app/outputs/flutter-apk/app-release.apk';

function defaultExec(): Exec {
  return (command, args) =>
    new Promise((resolve, reject) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
      const { execFile } = require('node:child_process') as typeof import('node:child_process');
      execFile(command, args, { timeout: 600_000 }, (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new FlutterInstallError('`flutter` not found — is the SDK on PATH?', 400));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr), code: err ? ((err.code as number) ?? 1) : 0 });
      });
    });
}

export interface BuildApkResult {
  ok: boolean;
  apkPath?: string;
  error?: string;
}

/** Build a release APK for the Flutter app at `appDir`. Returns its path. */
export async function buildApk(
  appDir: string,
  exec: Exec = defaultExec(),
): Promise<BuildApkResult> {
  const { stderr, code } = await exec('flutter', ['build', 'apk', '--release']);
  if (code !== 0) {
    return { ok: false, error: stderr.trim() || `flutter build apk exited with code ${code}` };
  }
  return { ok: true, apkPath: path.join(appDir, RELEASE_APK_REL) };
}

/** First non-internal IPv4 address, so a phone on the same wifi can reach the
 *  daemon. `interfaces` is injectable for tests. */
export function lanAddress(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): string | null {
  for (const infos of Object.values(interfaces)) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return null;
}

/** Compose the LAN URL a phone downloads the APK from. */
export function apkUrl(lanIp: string, port: number, projectId: string): string {
  return `http://${lanIp}:${port}/api/projects/${encodeURIComponent(projectId)}/flutter/apk`;
}
