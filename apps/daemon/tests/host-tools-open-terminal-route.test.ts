// Route-level coverage for POST /api/projects/:id/open-terminal.
//
// The spawn is mocked at the node:child_process boundary (same shape as
// host-tools-open-in-route.test.ts) so no real terminal window ever opens.
// `process.platform` is pinned to 'linux' for the route tests so the
// emulator preference walk is deterministic on any CI host; the darwin and
// win32 plans are pinned by calling resolveOpenTerminalPlan directly with an
// injected platform + probe.

import { EventEmitter } from 'node:events';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import type { Response } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  registerHostToolsRoutes,
  resolveOpenTerminalPlan,
} from '../src/routes/host-tools.js';
import type { RegisterHostToolsRoutesDeps } from '../src/routes/host-tools.js';

const spawnState = vi.hoisted(() => ({
  fail: false,
  error: 'spawn konsole ENOENT',
  calls: [] as Array<{ command: string; args: string[]; options: Record<string, unknown>; unrefed: boolean }>,
}));

// Which command basenames the mocked $PATH probe "finds".
const probeState = vi.hoisted(() => ({ available: [] as string[] }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args: string[], options: Record<string, unknown>) => {
      const call = { command, args, options, unrefed: false };
      spawnState.calls.push(call);
      const child = new EventEmitter() as EventEmitter & { unref: () => void };
      child.unref = () => { call.unrefed = true; };
      setImmediate(() => {
        if (spawnState.fail) child.emit('error', new Error(spawnState.error));
        else child.emit('spawn');
      });
      return child;
    }),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: async (candidate: string) => {
      if (!probeState.available.some((name) => candidate.endsWith(`/${name}`))) {
        throw new Error('ENOENT');
      }
    },
  };
});

// Absolute baseDir short-circuits projectHostOpenDir, so resolveProjectDir is
// never consulted and no real project layout is needed.
const PROJECT_DIR = path.join(tmpdir(), 'od-open-terminal-project');

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const app = express();
  app.use(express.json());
  registerHostToolsRoutes(app, {
    db: {},
    http: {
      // Mirrors server.ts sendApiError incl. the init spread carrying details.
      sendApiError: (
        res: Response,
        status: number,
        code: string,
        message: string,
        init: Record<string, unknown> = {},
      ) => res.status(status).json({ error: { code, message, ...init } }),
    },
    paths: { PROJECTS_DIR: tmpdir() },
    projectStore: {
      getProject: (_db: unknown, id: string) =>
        id === 'p1' ? { id, metadata: { baseDir: PROJECT_DIR } } : null,
    },
    projectFiles: { resolveProjectDir: () => PROJECT_DIR },
  } as unknown as RegisterHostToolsRoutesDeps);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  Object.defineProperty(process, 'platform', realPlatform);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function postOpenTerminal(projectId: string) {
  return fetch(`${baseUrl}/api/projects/${projectId}/open-terminal`, { method: 'POST' });
}

describe('POST /api/projects/:id/open-terminal (linux)', () => {
  it('spawns the first available emulator detached with cwd = project dir and unrefs it', async () => {
    spawnState.fail = false;
    spawnState.calls.length = 0;
    probeState.available = ['konsole', 'xterm'];

    const resp = await postOpenTerminal('p1');

    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true, command: 'konsole', path: PROJECT_DIR });
    expect(spawnState.calls).toHaveLength(1);
    const call = spawnState.calls[0]!;
    expect(call.command.endsWith('/konsole')).toBe(true);
    expect(call.args).toEqual(['--workdir', PROJECT_DIR]);
    expect(call.options).toMatchObject({ detached: true, stdio: 'ignore', cwd: PROJECT_DIR });
    expect(call.unrefed).toBe(true);
  });

  it('passes an explicit working-directory flag to single-instance emulators (ptyxis)', async () => {
    spawnState.fail = false;
    spawnState.calls.length = 0;
    probeState.available = ['ptyxis', 'xterm'];

    const resp = await postOpenTerminal('p1');

    expect(resp.status).toBe(200);
    const call = spawnState.calls[0]!;
    expect(call.command.endsWith('/ptyxis')).toBe(true);
    // -d alone is ignored without an action verb, and ptyxis ignores the
    // inherited cwd — so both --new-window and -d <dir> must be present.
    expect(call.args).toEqual(['--new-window', '-d', PROJECT_DIR]);
  });

  it('prefers xdg-terminal-exec when everything is installed', async () => {
    spawnState.fail = false;
    spawnState.calls.length = 0;
    probeState.available = ['xdg-terminal-exec', 'x-terminal-emulator', 'konsole'];

    const resp = await postOpenTerminal('p1');

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { command: string };
    expect(body.command).toBe('xdg-terminal-exec');
  });

  it('returns 404 for an unknown project', async () => {
    const resp = await postOpenTerminal('nope');
    expect(resp.status).toBe(404);
    const body = (await resp.json()) as { error: { code: string } };
    expect(body.error.code).toBe('PROJECT_NOT_FOUND');
  });

  it('returns 500 TERMINAL_NOT_AVAILABLE with the path when no emulator is on PATH', async () => {
    spawnState.calls.length = 0;
    probeState.available = [];

    const resp = await postOpenTerminal('p1');

    expect(resp.status).toBe(500);
    const body = (await resp.json()) as {
      error: { code: string; message: string; details: { path: string } };
    };
    expect(body.error.code).toBe('TERMINAL_NOT_AVAILABLE');
    expect(body.error.message).toContain(PROJECT_DIR);
    expect(body.error.details.path).toBe(PROJECT_DIR);
    expect(spawnState.calls).toHaveLength(0);
  });

  it('returns 500 TERMINAL_LAUNCH_FAILED when the OS refuses the spawn', async () => {
    spawnState.fail = true;
    probeState.available = ['konsole'];

    const resp = await postOpenTerminal('p1');

    expect(resp.status).toBe(500);
    const body = (await resp.json()) as {
      error: { code: string; message: string; details: { path: string } };
    };
    expect(body.error.code).toBe('TERMINAL_LAUNCH_FAILED');
    expect(body.error.message).toContain('konsole');
    expect(body.error.message).toContain('spawn konsole ENOENT');
    expect(body.error.details.path).toBe(PROJECT_DIR);
    spawnState.fail = false;
  });
});

describe('resolveOpenTerminalPlan (darwin / win32)', () => {
  it('darwin uses open -a Terminal <dir> as a plain argv array', async () => {
    const plan = await resolveOpenTerminalPlan('/tmp/proj', { platform: 'darwin' });
    expect(plan).not.toBeNull();
    expect(plan!.commandName).toBe('Terminal');
    expect(plan!.args).toEqual(['-a', 'Terminal', '/tmp/proj']);
  });

  it('win32 prefers wt -d <dir> when Windows Terminal is on PATH', async () => {
    const plan = await resolveOpenTerminalPlan('C:\\proj', {
      platform: 'win32',
      probe: async (cmd) => (cmd === 'wt' ? 'C:\\wt.exe' : null),
    });
    expect(plan).toMatchObject({
      commandName: 'wt',
      command: 'C:\\wt.exe',
      args: ['-d', 'C:\\proj'],
      options: { shell: false },
    });
  });

  it('win32 falls back to a cmd start console with cwd carrying the path', async () => {
    const plan = await resolveOpenTerminalPlan('C:\\proj', {
      platform: 'win32',
      probe: async () => null,
      env: { ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
    });
    expect(plan).toMatchObject({
      commandName: 'cmd',
      command: 'C:\\Windows\\system32\\cmd.exe',
      options: { cwd: 'C:\\proj', windowsVerbatimArguments: true },
    });
    // The project path must never appear on the cmd command line itself.
    expect(plan!.args.join(' ')).not.toContain('proj');
  });
});
