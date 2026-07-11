// Daemon-managed `flutter run` web-server, one per Flutter project. This is the
// heart of the live preview: a long-lived process the daemon owns (it must
// outlive a single agent turn and OD must know its port to proxy it), with
// hot-restart on demand. Spawning is injected so this unit tests without the
// Flutter SDK.
//
// The preview is served by `flutter run -d web-server` (CanvasKit, bundled
// locally via --no-web-resources-cdn so it loads on an unstable network and
// stays low-RAM) — never an emulator. The web layer proxies the served port and
// adds the cross-origin-isolation headers CanvasKit needs.

export interface SpawnedProcess {
  stdin: { write(chunk: string): void; end?(): void };
  stdout: { on(event: 'data', cb: (chunk: unknown) => void): void };
  stderr: { on(event: 'data', cb: (chunk: unknown) => void): void };
  on(event: 'exit', cb: (code: number | null) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  kill(signal?: string): void;
}

export type FlutterSpawner = (
  command: string,
  args: string[],
  options: { cwd: string },
) => SpawnedProcess;

export type PreviewStatus = 'starting' | 'ready' | 'stopped' | 'error';

export interface FlutterPreview {
  projectId: string;
  port: number;
  status: PreviewStatus;
  /** URL the flutter dev-server serves on (proxied by the web layer). */
  url: string;
  /** Dart VM service URI, once seen — used later by the widget inspector. */
  vmServiceUri?: string;
  error?: string;
}

interface PreviewProcess extends FlutterPreview {
  proc: SpawnedProcess;
}

const previews = new Map<string, PreviewProcess>();

// Flutter prints these on a `-d web-server` run; we parse them to flip to
// 'ready' and to capture the VM service URI for the inspector.
const SERVED_RE = /is being served at (https?:\/\/[^\s]+)/i;
const VM_SERVICE_RE = /Dart VM Service[^]*?(https?:\/\/[^\s]+)/i;

function defaultSpawn(): FlutterSpawner {
  // Lazy require so tests that inject a spawner never load child_process.
  return (command, args, options) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    const { spawn } = require('node:child_process') as typeof import('node:child_process');
    return spawn(command, args, { cwd: options.cwd, stdio: 'pipe' }) as unknown as SpawnedProcess;
  };
}

export interface StartPreviewInput {
  projectId: string;
  /** The Flutter app directory (project workspace `app/`). */
  appDir: string;
  port: number;
  spawn?: FlutterSpawner;
  /** Notified when the server reports it is serving. */
  onReady?: (preview: FlutterPreview) => void;
}

function publicView(p: PreviewProcess): FlutterPreview {
  const { proc: _proc, ...view } = p;
  return view;
}

/** Start (or return the existing) dev-server for a project. */
export function startPreview(input: StartPreviewInput): FlutterPreview {
  const existing = previews.get(input.projectId);
  if (existing && existing.status !== 'stopped' && existing.status !== 'error') {
    return publicView(existing);
  }
  const spawn = input.spawn ?? defaultSpawn();
  const proc = spawn(
    'flutter',
    [
      'run', '-d', 'web-server',
      '--web-port', String(input.port),
      '--no-web-resources-cdn',
      '--dart-define=OD_PREVIEW=true',
    ],
    { cwd: input.appDir },
  );
  const entry: PreviewProcess = {
    projectId: input.projectId,
    port: input.port,
    status: 'starting',
    url: `http://localhost:${input.port}`,
    proc,
  };
  previews.set(input.projectId, entry);

  const handle = (chunk: unknown) => {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    if (!entry.vmServiceUri) {
      const vm = text.match(VM_SERVICE_RE);
      if (vm?.[1]) entry.vmServiceUri = vm[1];
    }
    if (entry.status === 'starting' && SERVED_RE.test(text)) {
      entry.status = 'ready';
      input.onReady?.(publicView(entry));
    }
  };
  proc.stdout.on('data', handle);
  proc.stderr.on('data', handle);
  proc.on('exit', (code) => {
    entry.status = code === 0 || code === null ? 'stopped' : 'error';
    if (entry.status === 'error') entry.error = `flutter run exited with code ${code}`;
  });
  // Spawn failure (e.g. the Flutter SDK is not on PATH) emits 'error', not
  // 'exit' — surface it so the preview does not hang in 'starting' forever.
  proc.on('error', (err) => {
    entry.status = 'error';
    entry.error = `Could not start flutter run: ${err.message}. Is the Flutter SDK on PATH?`;
  });
  return publicView(entry);
}

/** Trigger a hot restart (the `R` command on the flutter run console). */
export function hotRestart(projectId: string): boolean {
  const entry = previews.get(projectId);
  if (!entry || entry.status === 'stopped' || entry.status === 'error') return false;
  entry.proc.stdin.write('R\n');
  return true;
}

/** Stop the dev-server (graceful `q`, then ensure the process is gone). */
export function stopPreview(projectId: string): boolean {
  const entry = previews.get(projectId);
  if (!entry) return false;
  try {
    entry.proc.stdin.write('q\n');
  } catch {
    // fall through to kill
  }
  entry.proc.kill('SIGTERM');
  entry.status = 'stopped';
  previews.delete(projectId);
  return true;
}

export function getPreview(projectId: string): FlutterPreview | null {
  const entry = previews.get(projectId);
  return entry ? publicView(entry) : null;
}
