// Run a Flutter app on a physical device: `flutter run -d <deviceId>`. Like the
// web preview it's a long-lived process the daemon owns, but the UI is on the
// phone (USB or wireless) — OD just starts/stops it and reports status. Spawning
// is injected so this unit-tests without the SDK or a phone.

import type { FlutterSpawner, SpawnedProcess } from './flutter-preview.js';

export type DeviceRunStatus = 'starting' | 'running' | 'stopped' | 'error';

export interface DeviceRun {
  projectId: string;
  deviceId: string;
  status: DeviceRunStatus;
  error?: string;
}

interface DeviceRunProcess extends DeviceRun {
  proc: SpawnedProcess;
}

const runs = new Map<string, DeviceRunProcess>();

// flutter run prints this once the app is live on the device.
const RUNNING_RE = /Flutter run key commands|Syncing files to device|Application started/i;

function defaultSpawn(): FlutterSpawner {
  return (command, args, options) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const { spawn } = require('node:child_process') as typeof import('node:child_process');
    return spawn(command, args, { cwd: options.cwd, stdio: 'pipe' }) as unknown as SpawnedProcess;
  };
}

function view(p: DeviceRunProcess): DeviceRun {
  const { proc: _proc, ...rest } = p;
  return rest;
}

export interface StartDeviceRunInput {
  projectId: string;
  deviceId: string;
  appDir: string;
  spawn?: FlutterSpawner;
}

export function startDeviceRun(input: StartDeviceRunInput): DeviceRun {
  if (!input.deviceId) throw new Error('A device id is required to run on a device.');
  const existing = runs.get(input.projectId);
  if (existing && existing.status !== 'stopped' && existing.status !== 'error') {
    return view(existing);
  }
  const spawn = input.spawn ?? defaultSpawn();
  const proc = spawn('flutter', ['run', '-d', input.deviceId], { cwd: input.appDir });
  const entry: DeviceRunProcess = {
    projectId: input.projectId,
    deviceId: input.deviceId,
    status: 'starting',
    proc,
  };
  runs.set(input.projectId, entry);

  const handle = (chunk: unknown) => {
    if (entry.status === 'starting' && RUNNING_RE.test(String(chunk))) entry.status = 'running';
  };
  proc.stdout.on('data', handle);
  proc.stderr.on('data', handle);
  proc.on('exit', (code) => {
    entry.status = code === 0 || code === null ? 'stopped' : 'error';
    if (entry.status === 'error') entry.error = `flutter run exited with code ${code}`;
  });
  proc.on('error', (err) => {
    entry.status = 'error';
    entry.error = `Could not run on device: ${err.message}. Is the Flutter SDK + adb on PATH and the device connected?`;
  });
  return view(entry);
}

export function stopDeviceRun(projectId: string): boolean {
  const entry = runs.get(projectId);
  if (!entry) return false;
  try {
    entry.proc.stdin.write('q\n');
  } catch {
    /* fall through to kill */
  }
  entry.proc.kill('SIGTERM');
  runs.delete(projectId);
  return true;
}

export function getDeviceRun(projectId: string): DeviceRun | null {
  const entry = runs.get(projectId);
  return entry ? view(entry) : null;
}
