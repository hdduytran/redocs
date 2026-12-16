#!/usr/bin/env node
// redocs-hub: serve | migrate | token create | backup | restore. Config comes from --config, $REDOCS_HUB_CONFIG or
// /etc/redocs-hub/hub.yaml; secrets (Entra client secret, admin token) only from the environment.

import { parseArgs } from 'node:util';
import { loadHubConfig } from '../lib/config/load-hub-config.mjs';
import { openHubDatabase } from '../lib/db/open-sqlite-database.mjs';
import { createSessionAndTokenStore, MAX_READ_TOKEN_DAYS } from '../lib/db/session-and-token-store.mjs';
import { createBookCatalog } from '../lib/db/book-catalog-repository.mjs';
import { createHubServer } from '../lib/http/create-hub-server.mjs';
import { REPO_KEY_PATTERN } from '../lib/http/routes-admin-api.mjs';
import { createBackup, restoreBackup } from '../lib/maintenance/backup-and-restore.mjs';

const USAGE = `Usage:
  redocs-hub serve   [--config hub.yaml] [--data-dir DIR] [--host H] [--port N]
  redocs-hub migrate [--config hub.yaml] [--data-dir DIR]
  redocs-hub token create --publish --repo <github:owner/name | gitlab:host/group/name> [--days N] [--label TEXT]
  redocs-hub token create --read --user <email> [--days N] [--label TEXT]
  redocs-hub backup  [--config hub.yaml] [--data-dir DIR] [--out DIR]     snapshot hub.db + books/ into one .tar.gz
  redocs-hub restore <backup.tar.gz> [--config hub.yaml] [--data-dir DIR] [--force]   (stop the hub first)

Environment: REDOCS_HUB_CONFIG, REDOCS_HUB_ENTRA_CLIENT_SECRET (or auth.entra.clientSecretEnv),
REDOCS_HUB_ADMIN_TOKEN (admin API in auth mode none), REDOCS_HUB_COOKIE_SECRET (optional).`;

const OPTIONS = {
  config: { type: 'string' },
  'data-dir': { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  publish: { type: 'boolean' },
  read: { type: 'boolean' },
  repo: { type: 'string' },
  user: { type: 'string' },
  days: { type: 'string' },
  label: { type: 'string' },
  out: { type: 'string' },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

class UsageError extends Error {}

const configFile = (values) => values.config || process.env.REDOCS_HUB_CONFIG || '/etc/redocs-hub/hub.yaml';
const overrides = (values) => (values['data-dir'] ? { dataDir: values['data-dir'] } : {});

function parseDays(value, max) {
  if (value === undefined) return null;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > max) throw new UsageError(`--days must be an integer from 1 to ${max}`);
  return days;
}

async function serve(values) {
  const file = configFile(values);
  const { app, hub } = await createHubServer({ configFile: file, dataDir: values['data-dir'] });
  const port = values.port !== undefined ? Number(values.port) : hub.config.listen.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be 0-65535');
  const shutdown = (signal) => {
    app.log.info({ signal }, 'shutting down');
    app.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  await app.listen({ host: values.host || hub.config.listen.host, port });
}

function migrate(values) {
  const config = loadHubConfig(configFile(values), overrides(values));
  const { db, applied, backup } = openHubDatabase(config.dataDir);
  db.close();
  console.log(applied.length ? `Applied migrations ${applied.join(', ')}${backup ? ` (backup: ${backup})` : ''}` : 'Database is up to date');
}

function tokenCreate(values) {
  if (Boolean(values.publish) === Boolean(values.read)) throw new UsageError('token create needs exactly one of --publish or --read');
  const config = loadHubConfig(configFile(values), overrides(values));
  const { db } = openHubDatabase(config.dataDir);
  try {
    const store = createSessionAndTokenStore(db);
    const catalog = createBookCatalog(db);
    let created;
    if (values.publish) {
      const repo = (values.repo || '').trim().toLowerCase();
      if (!REPO_KEY_PATTERN.test(repo)) throw new UsageError('--repo must look like github:owner/name or gitlab:<host>/group/name');
      created = store.createToken({ kind: 'publish', repo, label: values.label ?? null, days: parseDays(values.days, 3650) });
      catalog.audit('cli', 'token.create', null, { id: created.id, kind: 'publish', repo });
    } else {
      const user = (values.user || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(user)) throw new UsageError('--user must be an email');
      created = store.createToken({ kind: 'read', user, label: values.label ?? null, days: parseDays(values.days, MAX_READ_TOKEN_DAYS) ?? 90 });
      catalog.audit('cli', 'token.create', null, { id: created.id, kind: 'read', user });
    }
    console.log(created.token);
    console.error(`Token #${created.id} ${created.expiresAt ? `expires ${created.expiresAt}` : 'does not expire'}. It is shown only once.`);
  } finally {
    db.close();
  }
}

async function backup(values) {
  const config = loadHubConfig(configFile(values), overrides(values));
  const { file, bytes } = await createBackup({ dataDir: config.dataDir, outDir: values.out || config.backup.dir });
  console.log(file);
  console.error(`Backup written (${bytes} bytes). Restore with: redocs-hub restore ${file} --data-dir <empty dir>`);
}

async function restore(values, file) {
  if (!file) throw new UsageError('restore needs the backup file');
  const config = loadHubConfig(configFile(values), overrides(values));
  const { dataDir, previous } = await restoreBackup({ file, dataDir: config.dataDir, force: Boolean(values.force) });
  const { db, applied } = openHubDatabase(dataDir); // bring an older backup up to this hub version
  db.close();
  console.log(`Restored ${file} into ${dataDir}${previous ? ` (previous data moved to ${previous})` : ''}${applied.length ? `; applied migrations ${applied.join(', ')}` : ''}`);
}

async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  const [command, sub] = positionals;
  if (values.help || !command) return console.log(USAGE);
  if (command === 'serve') return serve(values);
  if (command === 'migrate') return migrate(values);
  if (command === 'token' && sub === 'create') return tokenCreate(values);
  if (command === 'backup') return backup(values);
  if (command === 'restore') return restore(values, sub);
  throw new UsageError(`Unknown command: ${positionals.join(' ')}`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`redocs-hub: ${error.message}`);
  if (error instanceof UsageError || error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') console.error(USAGE);
  process.exit(error instanceof UsageError ? 2 : 1);
});
