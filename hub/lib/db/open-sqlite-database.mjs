// SQLite through node:sqlite (no native module). WAL so readers never block the single writer.
// Migrations are numbered .sql files applied in order inside a transaction; PRAGMA user_version
// records the last applied number. Before migrating a database that already has data, the hub
// snapshots it with VACUUM INTO so a bad migration can be rolled back by copying a file.

import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const DEFAULT_MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
const MIGRATION_FILE = /^(\d+)-[a-z0-9-]+\.sql$/;

/** Migration files sorted by number: [{ version, file }]. */
export function listMigrations(dir = DEFAULT_MIGRATIONS_DIR) {
  return readdirSync(dir)
    .map((name) => ({ name, match: MIGRATION_FILE.exec(name) }))
    .filter((entry) => entry.match)
    .map((entry) => ({ version: Number(entry.match[1]), file: path.join(dir, entry.name) }))
    .sort((a, b) => a.version - b.version);
}

/** Filesystem-safe UTC timestamp, e.g. 20261204T081500Z. */
export function compactTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/**
 * Apply pending migrations. Returns the versions applied and the pre-migration backup path, if any.
 * @param {DatabaseSync} db
 * @param {{migrationsDir?: string, backupDir: string}} options
 */
export function migrateDatabase(db, { migrationsDir = DEFAULT_MIGRATIONS_DIR, backupDir }) {
  const currentVersion = db.prepare('PRAGMA user_version').get().user_version;
  const pending = listMigrations(migrationsDir).filter((m) => m.version > currentVersion);
  if (!pending.length) return { applied: [], backup: null };
  let backup = null;
  if (currentVersion > 0) {
    mkdirSync(backupDir, { recursive: true });
    backup = path.join(backupDir, `pre-migrate-${currentVersion}-${compactTimestamp()}.db`);
    db.prepare('VACUUM INTO ?').run(backup);
  }
  for (const migration of pending) {
    const sql = readFileSync(migration.file, 'utf8');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`Migration ${path.basename(migration.file)} failed: ${error.message}${backup ? ` (pre-migration backup: ${backup})` : ''}`, { cause: error });
    }
  }
  return { applied: pending.map((m) => m.version), backup };
}

/**
 * Open (creating if needed) <dataDir>/hub.db, set WAL + busy timeout + foreign keys, and migrate.
 * @param {string} dataDir
 * @param {{migrationsDir?: string}} [options]
 * @returns {{db: DatabaseSync, applied: number[], backup: string|null}}
 */
export function openHubDatabase(dataDir, { migrationsDir } = {}) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'hub.db'));
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA synchronous = NORMAL');
    const result = migrateDatabase(db, { migrationsDir, backupDir: path.join(dataDir, 'backups') });
    return { db, ...result };
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Run `fn` inside BEGIN IMMEDIATE / COMMIT; roll back and rethrow on error.
 * @template T
 * @param {DatabaseSync} db
 * @param {() => T} fn
 * @returns {T}
 */
export function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
