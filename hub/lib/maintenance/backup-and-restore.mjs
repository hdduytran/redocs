// One-file backups of a hub data dir: `VACUUM INTO` gives a consistent SQLite snapshot while the
// hub keeps serving, and books/ holds immutable version folders, so copying them live is safe.
// Both go into redocs-hub-backup-<UTC>.tar.gz (system `tar`, present in node:24-slim).
// Restore unpacks into a staging folder inside the target data dir, checks the database, then
// swaps it in with renames. Run restore while the hub is stopped.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { compactTimestamp } from '../db/open-sqlite-database.mjs';

const run = promisify(execFile);
const BACKUP_FILE = /^redocs-hub-backup-\d{8}T\d{6}Z\.tar\.gz$/;
const TAR_MAX_BUFFER = 256 * 1024 * 1024;

/** Thrown for an unusable backup file or an unsafe restore target. */
export class BackupError extends Error {}

/**
 * Write a backup of `dataDir` into `outDir`.
 * @param {{dataDir: string, outDir: string, db?: import('node:sqlite').DatabaseSync}} options
 *   db: the hub's open connection (scheduled backups); otherwise hub.db is opened read-only.
 * @returns {Promise<{file: string, bytes: number}>}
 */
export async function createBackup({ dataDir, outDir, db }) {
  const dbFile = path.join(dataDir, 'hub.db');
  if (!db && !existsSync(dbFile)) throw new BackupError(`${dbFile} does not exist; is --data-dir right?`);
  mkdirSync(outDir, { recursive: true });
  const work = mkdtempSync(path.join(outDir, '.backup-'));
  const file = path.join(outDir, `redocs-hub-backup-${compactTimestamp()}.tar.gz`);
  const partial = `${file}.partial`;
  try {
    const source = db || new DatabaseSync(dbFile, { readOnly: true });
    try {
      source.prepare('VACUUM INTO ?').run(path.join(work, 'hub.db'));
    } finally {
      if (!db) source.close();
    }
    mkdirSync(path.join(dataDir, 'books'), { recursive: true });
    await run('tar', ['-czf', partial, '--exclude', 'books/.staging', '-C', dataDir, 'books', '-C', work, 'hub.db'], { maxBuffer: TAR_MAX_BUFFER });
    renameSync(partial, file);
    return { file, bytes: statSync(file).size };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(partial, { force: true });
  }
}

/** Delete all but the newest `keep` backups in `outDir`. Returns the deleted file names. */
export function pruneBackups(outDir, keep) {
  const files = existsSync(outDir) ? readdirSync(outDir).filter((n) => BACKUP_FILE.test(n)).sort() : [];
  const doomed = files.slice(0, Math.max(0, files.length - keep));
  for (const name of doomed) rmSync(path.join(outDir, name), { force: true });
  return doomed;
}

/** Entry names of a backup; throws unless it holds hub.db and only books/** besides. */
async function listBackup(file) {
  let stdout;
  try {
    ({ stdout } = await run('tar', ['-tzf', file], { maxBuffer: TAR_MAX_BUFFER }));
  } catch (error) {
    throw new BackupError(`${file} is not a readable .tar.gz: ${error.stderr?.trim() || error.message}`);
  }
  const entries = stdout.split('\n').map((e) => e.replace(/^\.\//, '')).filter(Boolean);
  const bad = entries.find((e) => e.startsWith('/') || e.split('/').includes('..') || !(e === 'hub.db' || e === 'books' || e === 'books/' || e.startsWith('books/')));
  if (bad) throw new BackupError(`${file} is not a ReDocs hub backup (unexpected entry ${JSON.stringify(bad)})`);
  if (!entries.includes('hub.db')) throw new BackupError(`${file} has no hub.db`);
  return entries;
}

const hasData = (dataDir) => existsSync(path.join(dataDir, 'hub.db'))
  || (existsSync(path.join(dataDir, 'books')) && readdirSync(path.join(dataDir, 'books')).some((n) => n !== '.staging'));

/**
 * Restore a backup into `dataDir`. Refuses a data dir that already has data unless `force`, in
 * which case the current hub.db and books/ are moved to <dataDir>/pre-restore-<UTC>/ first.
 * @returns {Promise<{dataDir: string, previous: string|null}>}
 */
export async function restoreBackup({ file, dataDir, force = false }) {
  if (!existsSync(file)) throw new BackupError(`${file} does not exist`);
  await listBackup(file);
  mkdirSync(dataDir, { recursive: true });
  if (hasData(dataDir) && !force) throw new BackupError(`${dataDir} already holds a hub; stop the hub and pass --force to replace it (the current data is kept in pre-restore-<time>/)`);
  const stage = mkdtempSync(path.join(dataDir, '.restore-'));
  try {
    await run('tar', ['-xzf', file, '--no-same-owner', '-C', stage], { maxBuffer: TAR_MAX_BUFFER });
    const check = new DatabaseSync(path.join(stage, 'hub.db'));
    try {
      const result = check.prepare('PRAGMA integrity_check').get();
      if (Object.values(result)[0] !== 'ok') throw new BackupError(`hub.db in ${file} failed the integrity check`);
    } finally {
      check.close();
    }
    let previous = null;
    if (hasData(dataDir)) {
      previous = path.join(dataDir, `pre-restore-${compactTimestamp()}`);
      mkdirSync(previous);
      for (const name of ['hub.db', 'hub.db-wal', 'hub.db-shm', 'books']) {
        if (existsSync(path.join(dataDir, name))) renameSync(path.join(dataDir, name), path.join(previous, name));
      }
    } else {
      rmSync(path.join(dataDir, 'books'), { recursive: true, force: true });
    }
    renameSync(path.join(stage, 'hub.db'), path.join(dataDir, 'hub.db'));
    if (existsSync(path.join(stage, 'books'))) renameSync(path.join(stage, 'books'), path.join(dataDir, 'books'));
    else mkdirSync(path.join(dataDir, 'books'));
    return { dataDir, previous };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
