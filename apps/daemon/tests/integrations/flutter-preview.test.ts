// The managed flutter-run dev-server over a fake spawner (no Flutter SDK):
// correct command, ready-on-served-line, VM-service capture, hot-restart, stop.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getPreview,
  hotRestart,
  startPreview,
  stopPreview,
  type FlutterSpawner,
  type SpawnedProcess,
} from '../../src/integrations/flutter-preview.js';

// A controllable fake child process: capture writes, expose emitters.
function makeFake() {
  const writes: string[] = [];
  let stdoutCb: ((c: unknown) => void) | undefined;
  const handlers: Record<string, (arg: unknown) => void> = {};
  const killed: string[] = [];
  const proc: SpawnedProcess = {
    stdin: { write: (c) => writes.push(c) },
    stdout: { on: (_e, cb) => { stdoutCb = cb; } },
    stderr: { on: () => {} },
    on: ((event: string, cb: (arg: unknown) => void) => { handlers[event] = cb; }) as SpawnedProcess['on'],
    kill: (sig) => { killed.push(sig ?? 'SIGTERM'); },
  };
  return {
    proc,
    writes,
    killed,
    emitStdout: (line: string) => stdoutCb?.(line),
    emitExit: (code: number | null) => handlers.exit?.(code),
    emitError: (err: Error) => handlers.error?.(err),
  };
}

function fakeSpawner(fake: ReturnType<typeof makeFake>) {
  const calls: Array<{ command: string; args: string[]; cwd: string }> = [];
  const spawner: FlutterSpawner = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    return fake.proc;
  };
  return { spawner, calls };
}

afterEach(() => {
  // Ensure module-level state doesn't leak between tests.
  for (const id of ['p1', 'p2', 'p3', 'p4']) stopPreview(id);
});

describe('startPreview', () => {
  it('spawns flutter run -d web-server with the low-RAM/non-emulator flags', () => {
    const fake = makeFake();
    const { spawner, calls } = fakeSpawner(fake);
    const view = startPreview({ projectId: 'p1', appDir: '/proj/app', port: 5123, spawn: spawner });
    expect(view.status).toBe('starting');
    expect(view.url).toBe('http://localhost:5123');
    expect(calls[0]!.command).toBe('flutter');
    expect(calls[0]!.cwd).toBe('/proj/app');
    expect(calls[0]!.args).toEqual([
      'run', '-d', 'web-server', '--web-port', '5123',
      '--no-web-resources-cdn', '--dart-define=OD_PREVIEW=true',
    ]);
  });

  it('flips to ready on the served line and fires onReady', () => {
    const fake = makeFake();
    const { spawner } = fakeSpawner(fake);
    const onReady = vi.fn();
    startPreview({ projectId: 'p2', appDir: '/a', port: 5200, spawn: spawner, onReady });
    expect(getPreview('p2')?.status).toBe('starting');
    fake.emitStdout('lib/main.dart is being served at http://localhost:5200');
    expect(getPreview('p2')?.status).toBe('ready');
    expect(onReady).toHaveBeenCalledOnce();
  });

  it('captures the Dart VM service URI for the inspector', () => {
    const fake = makeFake();
    const { spawner } = fakeSpawner(fake);
    startPreview({ projectId: 'p3', appDir: '/a', port: 5300, spawn: spawner });
    fake.emitStdout('A Dart VM Service on Web Server is available at: http://127.0.0.1:5301/abc=/');
    expect(getPreview('p3')?.vmServiceUri).toBe('http://127.0.0.1:5301/abc=/');
  });

  it('returns the existing preview instead of double-spawning', () => {
    const fake = makeFake();
    const { spawner, calls } = fakeSpawner(fake);
    startPreview({ projectId: 'p4', appDir: '/a', port: 5400, spawn: spawner });
    startPreview({ projectId: 'p4', appDir: '/a', port: 5400, spawn: spawner });
    expect(calls).toHaveLength(1);
  });
});

describe('hotRestart / stopPreview', () => {
  it('writes R on hot restart and q + kill on stop', () => {
    const fake = makeFake();
    const { spawner } = fakeSpawner(fake);
    startPreview({ projectId: 'p1', appDir: '/a', port: 5100, spawn: spawner });
    expect(hotRestart('p1')).toBe(true);
    expect(fake.writes).toContain('R\n');
    expect(stopPreview('p1')).toBe(true);
    expect(fake.writes).toContain('q\n');
    expect(fake.killed.length).toBeGreaterThan(0);
    expect(getPreview('p1')).toBeNull();
  });

  it('hotRestart is a no-op for an unknown/exited preview', () => {
    expect(hotRestart('nope')).toBe(false);
  });

  it('marks error status when the process exits non-zero', () => {
    const fake = makeFake();
    const { spawner } = fakeSpawner(fake);
    startPreview({ projectId: 'p2', appDir: '/a', port: 5250, spawn: spawner });
    fake.emitExit(1);
    expect(getPreview('p2')?.status).toBe('error');
  });
});
