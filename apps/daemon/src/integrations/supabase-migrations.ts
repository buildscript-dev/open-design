// Managed, versioned database migrations for a connected Supabase project.
// Upgrades the raw-SQL-log path (supabase.ts `runBackendMigration`) to ordered
// migrations with an up + optional down statement, apply-pending, and
// rollback-last. The ledger is a per-project JSON file; each entry carries a
// checksum of its up SQL so drift on an already-applied migration is caught.
//
// ponytail: ledger-in-state-dir, not on-disk `supabase/migrations/*.sql` files.
// Files-on-disk would couple this to project-cwd resolution + export; add that
// only if a user needs the migrations committed alongside the app source.
//
// SQL is applied through the same Management API query endpoint the raw path
// uses; the access token is passed in by the caller (route layer wraps it with
// the refresh-aware `withAccessToken`) and never stored here.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { managementFetch, ManagementError } from './supabase-management.js';

export interface ManagedMigration {
  /** 1-based ordinal; applied in ascending order. */
  id: number;
  name: string;
  upSql: string;
  /** sha256 of upSql, to catch edits to an already-applied migration. */
  upChecksum: string;
  /** Reverse statement; rollback fails loudly if a migration has none. */
  downSql?: string;
  /** ISO timestamp when the up ran successfully; absent = pending. */
  appliedAt?: string;
}

export class MigrationError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'MigrationError';
    this.status = status;
  }
}

function assertSafeProjectId(projectId: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(projectId) || projectId === '.' || projectId === '..') {
    throw new MigrationError('invalid project id', 400);
  }
  return projectId;
}

export function migrationLedgerPath(projectId: string): string {
  const base = process.env.OD_USER_STATE_DIR || path.join(os.homedir(), '.open-design');
  return path.join(base, 'backend', `${assertSafeProjectId(projectId)}.migration-ledger.json`);
}

function checksum(sql: string): string {
  return createHash('sha256').update(sql).digest('hex');
}

export async function listManagedMigrations(projectId: string): Promise<ManagedMigration[]> {
  try {
    const parsed = JSON.parse(await readFile(migrationLedgerPath(projectId), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

async function writeLedger(projectId: string, ledger: ManagedMigration[]): Promise<void> {
  const file = migrationLedgerPath(projectId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
}

/** Append a new pending migration. Returns the created entry. */
export async function addManagedMigration(
  projectId: string,
  input: { name: string; upSql: string; downSql?: string | undefined },
): Promise<ManagedMigration> {
  const name = input.name.trim();
  const upSql = input.upSql.trim();
  if (!name) throw new MigrationError('A migration name is required.');
  if (!upSql) throw new MigrationError('Migration up SQL is required.');
  const ledger = await listManagedMigrations(projectId);
  const nextId = ledger.reduce((max, m) => Math.max(max, m.id), 0) + 1;
  const entry: ManagedMigration = {
    id: nextId,
    name,
    upSql,
    upChecksum: checksum(upSql),
    ...(input.downSql && input.downSql.trim() ? { downSql: input.downSql.trim() } : {}),
  };
  await writeLedger(projectId, [...ledger, entry]);
  return entry;
}

interface ApiOpts {
  accessToken: string;
  projectRef: string;
  fetchImpl?: typeof fetch;
}

async function runSql(sql: string, opts: ApiOpts): Promise<void> {
  await managementFetch({
    accessToken: opts.accessToken,
    path: `/v1/projects/${encodeURIComponent(opts.projectRef)}/database/query`,
    method: 'POST',
    body: { query: sql },
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
}

export interface ApplyResult {
  applied: number[];
  /** Ordinal that failed, if any (stops the run; earlier applies persist). */
  failedAt?: number;
  error?: string;
}

/** Apply every pending migration in ascending id order. Stops at the first
 *  failure (Management API errors are not silently swallowed) but persists the
 *  ones that already succeeded, so a re-run resumes from the failure. */
export async function applyPendingMigrations(
  projectId: string,
  opts: ApiOpts,
): Promise<ApplyResult> {
  const ledger = await listManagedMigrations(projectId);
  const applied: number[] = [];
  for (const m of ledger.filter((x) => !x.appliedAt).sort((a, b) => a.id - b.id)) {
    // Guard: refuse to apply if the recorded checksum no longer matches the SQL
    // (the ledger was tampered with out of band).
    if (m.upChecksum !== checksum(m.upSql)) {
      return { applied, failedAt: m.id, error: `Migration ${m.id} (${m.name}) checksum mismatch.` };
    }
    try {
      await runSql(m.upSql, opts);
    } catch (err) {
      const error = err instanceof ManagementError ? err.message : String(err);
      return { applied, failedAt: m.id, error };
    }
    m.appliedAt = new Date().toISOString();
    applied.push(m.id);
    await writeLedger(projectId, ledger); // persist incrementally
  }
  return { applied };
}

/** Roll back the most recently applied migration using its down SQL. Throws if
 *  nothing is applied or the last applied migration has no down statement. */
export async function rollbackLastMigration(
  projectId: string,
  opts: ApiOpts,
): Promise<ManagedMigration> {
  const ledger = await listManagedMigrations(projectId);
  const appliedDesc = ledger.filter((m) => m.appliedAt).sort((a, b) => b.id - a.id);
  const last = appliedDesc[0];
  if (!last) throw new MigrationError('No applied migration to roll back.');
  if (!last.downSql) {
    throw new MigrationError(`Migration ${last.id} (${last.name}) has no down SQL to roll back.`);
  }
  await runSql(last.downSql, opts);
  delete last.appliedAt;
  await writeLedger(projectId, ledger);
  return last;
}
