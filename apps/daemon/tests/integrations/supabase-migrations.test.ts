// Managed migration ledger: ordering, apply-pending (with resume-after-fail),
// rollback-last, and the checksum-drift guard. SQL runs through a stubbed
// Management API fetch; the ledger persists under a temp OD_USER_STATE_DIR.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addManagedMigration,
  applyPendingMigrations,
  listManagedMigrations,
  migrationLedgerPath,
  rollbackLastMigration,
  MigrationError,
} from '../../src/integrations/supabase-migrations.js';

let stateDir: string;
let prev: string | undefined;
const PROJECT = 'proj-mig';
const api = (fetchImpl: typeof fetch) => ({ accessToken: 't', projectRef: 'ref', fetchImpl });

function okFetch() {
  return vi.fn(async () => new Response('[]', { status: 200 })) as unknown as typeof fetch;
}

beforeEach(async () => {
  prev = process.env.OD_USER_STATE_DIR;
  stateDir = await mkdtemp(path.join(os.tmpdir(), 'od-mig-'));
  process.env.OD_USER_STATE_DIR = stateDir;
});
afterEach(async () => {
  if (prev === undefined) delete process.env.OD_USER_STATE_DIR;
  else process.env.OD_USER_STATE_DIR = prev;
  await rm(stateDir, { recursive: true, force: true });
});

describe('addManagedMigration', () => {
  it('assigns ascending ids and a checksum, keeps optional down SQL', async () => {
    const a = await addManagedMigration(PROJECT, { name: 'first', upSql: 'create table a()' });
    const b = await addManagedMigration(PROJECT, { name: 'second', upSql: 'create table b()', downSql: 'drop table b' });
    expect(a.id).toBe(1);
    expect(b.id).toBe(2);
    expect(a.upChecksum).toMatch(/^[0-9a-f]{64}$/);
    expect(a.downSql).toBeUndefined();
    expect(b.downSql).toBe('drop table b');
  });

  it('rejects empty name or up SQL', async () => {
    await expect(addManagedMigration(PROJECT, { name: '', upSql: 'x' })).rejects.toBeInstanceOf(MigrationError);
    await expect(addManagedMigration(PROJECT, { name: 'x', upSql: '  ' })).rejects.toBeInstanceOf(MigrationError);
  });
});

describe('applyPendingMigrations', () => {
  it('applies all pending in id order and marks them applied', async () => {
    await addManagedMigration(PROJECT, { name: 'a', upSql: 'create table a()' });
    await addManagedMigration(PROJECT, { name: 'b', upSql: 'create table b()' });
    const fetchImpl = okFetch();
    const result = await applyPendingMigrations(PROJECT, api(fetchImpl));
    expect(result.applied).toEqual([1, 2]);
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
    const ledger = await listManagedMigrations(PROJECT);
    expect(ledger.every((m) => m.appliedAt)).toBe(true);
    // Re-running applies nothing (all applied).
    const again = await applyPendingMigrations(PROJECT, api(okFetch()));
    expect(again.applied).toEqual([]);
  });

  it('stops at the first failure but persists earlier successes (resume)', async () => {
    await addManagedMigration(PROJECT, { name: 'a', upSql: 'create table a()' });
    await addManagedMigration(PROJECT, { name: 'b', upSql: 'boom' });
    await addManagedMigration(PROJECT, { name: 'c', upSql: 'create table c()' });
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      return call === 2 ? new Response('{"message":"syntax error"}', { status: 400 }) : new Response('[]', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await applyPendingMigrations(PROJECT, api(fetchImpl));
    expect(result.applied).toEqual([1]);
    expect(result.failedAt).toBe(2);
    // First migration persisted as applied; 2 and 3 still pending.
    const ledger = await listManagedMigrations(PROJECT);
    expect(ledger.find((m) => m.id === 1)?.appliedAt).toBeTruthy();
    expect(ledger.find((m) => m.id === 3)?.appliedAt).toBeUndefined();
  });

  it('refuses to apply a migration whose SQL was tampered after recording', async () => {
    await addManagedMigration(PROJECT, { name: 'a', upSql: 'create table a()' });
    // Tamper the ledger file: change upSql without updating upChecksum.
    const ledger = await listManagedMigrations(PROJECT);
    ledger[0]!.upSql = 'drop database everything';
    await writeFile(migrationLedgerPath(PROJECT), JSON.stringify(ledger));
    const result = await applyPendingMigrations(PROJECT, api(okFetch()));
    expect(result.failedAt).toBe(1);
    expect(result.error).toMatch(/checksum/i);
  });
});

describe('rollbackLastMigration', () => {
  it('runs the down SQL of the last applied migration and unmarks it', async () => {
    await addManagedMigration(PROJECT, { name: 'a', upSql: 'create table a()', downSql: 'drop table a' });
    await applyPendingMigrations(PROJECT, api(okFetch()));
    const down = vi.fn(async () => new Response('[]', { status: 200 })) as unknown as typeof fetch;
    const rolled = await rollbackLastMigration(PROJECT, api(down));
    expect(rolled.id).toBe(1);
    expect((down as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    const ledger = await listManagedMigrations(PROJECT);
    expect(ledger[0]!.appliedAt).toBeUndefined();
  });

  it('throws when nothing is applied or the last has no down SQL', async () => {
    await expect(rollbackLastMigration(PROJECT, api(okFetch()))).rejects.toBeInstanceOf(MigrationError);
    await addManagedMigration(PROJECT, { name: 'no-down', upSql: 'create table a()' });
    await applyPendingMigrations(PROJECT, api(okFetch()));
    await expect(rollbackLastMigration(PROJECT, api(okFetch()))).rejects.toThrow(/no down sql/i);
  });
});
