// Open the user's system terminal at a project's working directory
// (`POST /api/projects/:id/open-terminal`). The daemon resolves the
// platform terminal itself — macOS Terminal via `open -a`, the first
// emulator found on $PATH on Linux, Windows Terminal or a cmd console on
// Windows — and spawns it detached with the project directory as cwd.
// Clients never send a command string; the request has no body.

/** Error codes for `POST /api/projects/:id/open-terminal`. */
export type OpenTerminalErrorCode =
  | 'PROJECT_NOT_FOUND'
  /** No terminal emulator was found on $PATH (error `details.path` still carries the project directory). */
  | 'TERMINAL_NOT_AVAILABLE'
  /** The OS refused the spawn (missing binary, EACCES, quarantine). */
  | 'TERMINAL_LAUNCH_FAILED';

/** Response body for `POST /api/projects/:id/open-terminal`. */
export interface OpenTerminalResponse {
  ok: true;
  /** Terminal launcher that was used, e.g. `konsole`, `Terminal`, `wt`, `cmd`. */
  command?: string;
  /** Absolute project working directory the terminal was opened in. */
  path: string;
}
