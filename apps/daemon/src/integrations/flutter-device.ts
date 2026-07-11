// Physical-device support for Flutter: list connected devices (USB + wireless),
// pair/connect a wireless-debugging phone, and (later) run on one. `flutter
// devices --machine` and `adb` are invoked through an injectable exec so this
// unit-tests against recorded output without the SDK or a phone.
//
// Runs on a real device need the Flutter SDK + adb + a phone with USB debugging
// (or wireless pairing) — those paths are user-verified, not CI-green.

import type { FlutterDevice } from '@open-design/contracts';

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}
export type Exec = (command: string, args: string[]) => Promise<ExecResult>;

export class FlutterDeviceError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'FlutterDeviceError';
    this.status = status;
  }
}

function defaultExec(): Exec {
  return (command, args) =>
    new Promise((resolve, reject) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
      const { execFile } = require('node:child_process') as typeof import('node:child_process');
      execFile(command, args, { timeout: 30_000 }, (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new FlutterDeviceError(`\`${command}\` not found — is it installed and on PATH?`, 400));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr), code: err ? (err.code ?? 1) as number : 0 });
      });
    });
}

// A wireless-adb device id looks like an ip:port (e.g. 192.168.1.20:5555).
const WIRELESS_ID_RE = /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/;

function toDevice(raw: Record<string, unknown>): FlutterDevice {
  const id = String(raw.id ?? '');
  const platformType = String(raw.platformType ?? '');
  const emulator = raw.emulator === true;
  const physical = !emulator && (platformType === 'android' || platformType === 'ios');
  return {
    id,
    name: String(raw.name ?? id),
    platform: platformType,
    physical,
    ...(WIRELESS_ID_RE.test(id) ? { wireless: true } : {}),
  };
}

/** List connected devices via `flutter devices --machine` (JSON). */
export async function listDevices(exec: Exec = defaultExec()): Promise<FlutterDevice[]> {
  const { stdout } = await exec('flutter', ['devices', '--machine']);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  return (Array.isArray(parsed) ? parsed : []).map((r) => toDevice(r as Record<string, unknown>));
}

/** Pair a wireless-debugging phone: `adb pair <host:port> <code>`. */
export async function pairWireless(
  input: { host: string; code: string },
  exec: Exec = defaultExec(),
): Promise<{ ok: boolean; message: string }> {
  if (!input.host || !input.code) {
    throw new FlutterDeviceError('Wireless pairing needs the phone host:port and the 6-digit code.');
  }
  const { stdout, stderr, code } = await exec('adb', ['pair', input.host, input.code]);
  const message = (stdout || stderr).trim();
  return { ok: code === 0 && /successfully paired/i.test(message), message };
}

/** Connect to an already-paired wireless phone: `adb connect <host:port>`. */
export async function connectWireless(
  host: string,
  exec: Exec = defaultExec(),
): Promise<{ ok: boolean; message: string }> {
  if (!host) throw new FlutterDeviceError('A phone host:port is required.');
  const { stdout, stderr, code } = await exec('adb', ['connect', host]);
  const message = (stdout || stderr).trim();
  return { ok: code === 0 && /connected to/i.test(message), message };
}
