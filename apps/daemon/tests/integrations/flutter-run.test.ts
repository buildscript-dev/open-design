// Run-on-device over a controllable fake spawner (no SDK/phone).

import { afterEach, describe, expect, it } from 'vitest';
import {
  getDeviceRun,
  startDeviceRun,
  stopDeviceRun,
} from '../../src/integrations/flutter-run.js';
import type { FlutterSpawner, SpawnedProcess } from '../../src/integrations/flutter-preview.js';

function makeFake() {
  const writes: string[] = [];
  let stdoutCb: ((c: unknown) => void) | undefined;
  const handlers: Record<string, (a: unknown) => void> = {};
  const proc: SpawnedProcess = {
    stdin: { write: (c) => writes.push(c) },
    stdout: { on: (_e, cb) => { stdoutCb = cb; } },
    stderr: { on: () => {} },
    on: ((e: string, cb: (a: unknown) => void) => { handlers[e] = cb; }) as SpawnedProcess['on'],
    kill: () => {},
  };
  const spawner: FlutterSpawner = () => proc;
  return { spawner, writes, emit: (l: string) => stdoutCb?.(l), exit: (c: number) => handlers.exit?.(c) };
}

afterEach(() => {
  for (const id of ['r1', 'r2']) stopDeviceRun(id);
});

describe('startDeviceRun', () => {
  it('requires a device id', () => {
    expect(() => startDeviceRun({ projectId: 'r1', deviceId: '', appDir: '/a' })).toThrow();
  });

  it('spawns flutter run -d <device> and flips to running on the live line', () => {
    const fake = makeFake();
    startDeviceRun({ projectId: 'r1', deviceId: 'PIXEL7', appDir: '/proj/app', spawn: fake.spawner });
    expect(getDeviceRun('r1')?.status).toBe('starting');
    fake.emit('Flutter run key commands.');
    expect(getDeviceRun('r1')?.status).toBe('running');
  });

  it('stops by writing q and forgetting the run', () => {
    const fake = makeFake();
    startDeviceRun({ projectId: 'r2', deviceId: 'PIXEL7', appDir: '/a', spawn: fake.spawner });
    expect(stopDeviceRun('r2')).toBe(true);
    expect(fake.writes).toContain('q\n');
    expect(getDeviceRun('r2')).toBeNull();
  });

  it('marks error when the run exits non-zero', () => {
    const fake = makeFake();
    startDeviceRun({ projectId: 'r1', deviceId: 'PIXEL7', appDir: '/a', spawn: fake.spawner });
    fake.exit(1);
    expect(getDeviceRun('r1')?.status).toBe('error');
  });
});
