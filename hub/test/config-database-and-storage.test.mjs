// hub.yaml validation and defaults, SQLite migrations with the pre-migration VACUUM INTO backup,
// and the storage guards (upload size cap, zip entry/size caps, path resolution).
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { tempDir } from '../../skill/redocs/test/helpers/make-temp-book.mjs';
import { HubConfigError, loadHubConfig, normalizeHubConfig } from '../lib/config/load-hub-config.mjs';
import { listMigrations, openHubDatabase } from '../lib/db/open-sqlite-database.mjs';
import { resolveLlmConfig } from '../lib/llm/llm-proxy-config.mjs';
import { createBookFileStore } from '../lib/storage/book-file-store.mjs';
import { checkEntryName, extractZipSafely, writeStreamWithLimit } from '../lib/storage/extract-zip-safely.mjs';
import { makeBundleZip } from './helpers/make-book-bundle-zip.mjs';

const ENTRA = { mode: 'entra', entra: { tenantId: 't-1', clientId: 'c-1' } };

test('config: defaults, lowercased emails, entra authority, issuer hosts', () => {
  const config = normalizeHubConfig({
    publicUrl: 'https://docs.acme.dev/',
    auth: ENTRA,
    admins: ['Alice@Acme.com'],
    teams: { payments: ['Bob@Acme.com'] },
    ci: { trustedIssuers: [{ kind: 'github', issuer: 'https://token.actions.githubusercontent.com' }, { kind: 'gitlab', issuer: 'https://gitlab.acme.dev/' }] },
  });
  assert.equal(config.publicUrl, 'https://docs.acme.dev');
  assert.equal(config.dataDir, path.resolve('/data'));
  assert.deepEqual(config.listen, { host: '0.0.0.0', port: 8080 });
  assert.equal(config.trustProxy, false, 'X-Forwarded-* is ignored unless the operator names a proxy');
  assert.equal(config.auth.entra.authority, 'https://login.microsoftonline.com/t-1/v2.0');
  assert.equal(config.auth.entra.clientSecretEnv, 'REDOCS_HUB_ENTRA_CLIENT_SECRET');
  assert.deepEqual(config.admins, ['alice@acme.com']);
  assert.deepEqual(config.teams.payments, ['bob@acme.com']);
  assert.deepEqual(config.ci.trustedIssuers.map((i) => [i.issuer, i.host]), [['https://token.actions.githubusercontent.com', 'github.com'], ['https://gitlab.acme.dev', 'gitlab.acme.dev']]);
  assert.equal(config.autoRegister, true);
  assert.ok(config.limits.maxUploadBytes > 0);
});

test('config: mode defaults to entra (needs auth.entra); mode none needs nothing; bad values rejected', () => {
  assert.throws(() => normalizeHubConfig({ publicUrl: 'https://x.dev' }), /auth.entra/);
  assert.equal(normalizeHubConfig({ publicUrl: 'https://x.dev', auth: { mode: 'none' } }).auth.entra, null);
  for (const bad of [
    {},
    { publicUrl: 'docs.acme.dev', auth: { mode: 'none' } },
    { publicUrl: 'https://x.dev/path', auth: { mode: 'none' } },
    { publicUrl: 'https://x.dev', auth: { mode: 'none' }, teams: { 'Bad Team': [] } },
    { publicUrl: 'https://x.dev', auth: { mode: 'none' }, admins: ['not-an-email'] },
    { publicUrl: 'https://x.dev', auth: { mode: 'sometimes' } },
    { publicUrl: 'https://x.dev', auth: { mode: 'none' }, ci: { trustedIssuers: [{ kind: 'bitbucket', issuer: 'https://b.org' }] } },
    { publicUrl: 'https://x.dev', auth: { mode: 'none' }, unknownKey: 1 },
    { publicUrl: 'https://x.dev', booksHost: 'https://x.dev', auth: { mode: 'none' } },
    { publicUrl: 'https://x.dev', auth: { mode: 'none' }, trustProxy: 'yes' },
    { publicUrl: 'https://x.dev', auth: { mode: 'none' }, trustProxy: 0 },
  ]) assert.throws(() => normalizeHubConfig(bad), HubConfigError, JSON.stringify(bad));
});

test('config file: YAML errors and missing files are HubConfigError', () => {
  const dir = tempDir('redocs-hub-cfg-');
  assert.throws(() => loadHubConfig(path.join(dir, 'missing.yaml')), HubConfigError);
  const broken = path.join(dir, 'hub.yaml');
  writeFileSync(broken, 'publicUrl: [unclosed');
  assert.throws(() => loadHubConfig(broken), /not valid YAML/);
  writeFileSync(broken, 'publicUrl: https://x.dev\nauth:\n  mode: none\n');
  assert.equal(loadHubConfig(broken, { dataDir: dir }).dataDir, dir);
  const example = loadHubConfig(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hub.example.yaml'));
  assert.equal(example.auth.mode, 'entra');
  assert.deepEqual(example.ci.trustedIssuers.map((i) => i.host), ['github.com', 'gitlab.com', 'gitlab.acme.dev']);
  assert.deepEqual(example.ci.latestRefs, ['default-branch', 'refs/tags/*']);
  assert.equal(resolveLlmConfig(example.llm, { REDOCS_HUB_LLM_KEY: 'k' }).config.defaultModel, 'claude-sonnet-4-5');
  assert.equal(resolveLlmConfig(example.llm, {}).config, null, 'no key in the environment: proxy off');
  const defaults = normalizeHubConfig({ publicUrl: 'https://x.dev', auth: { mode: 'none' } }, { dataDir: dir });
  assert.deepEqual(defaults.retention, { prPreviewDays: 30, unaliasedVersionDays: 7 });
  assert.deepEqual(defaults.backup, { dir: path.join(dir, 'backups'), intervalHours: null, keep: 7 });
  assert.equal(defaults.title, 'Documentation');
});

test('database: WAL, migrations once, VACUUM INTO backup before migrating an existing database', () => {
  const dataDir = tempDir('redocs-hub-db-');
  const first = openHubDatabase(dataDir);
  assert.deepEqual(first.applied, listMigrations().map((m) => m.version));
  assert.equal(first.backup, null, 'a new database has nothing to back up');
  assert.equal(first.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  for (const table of ['books', 'versions', 'aliases', 'sessions', 'tokens', 'llm_usage', 'audit']) {
    assert.ok(first.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), table);
  }
  first.db.prepare("INSERT INTO audit (at, actor, action) VALUES ('2026-01-01', 'test', 'seed')").run();
  first.db.close();

  // The real migrations plus one more the existing database has not seen.
  const last = listMigrations().at(-1).version;
  const pad = (n) => String(n).padStart(3, '0');
  const migrations = tempDir('redocs-hub-mig-');
  for (const m of listMigrations()) copyFileSync(m.file, path.join(migrations, path.basename(m.file)));
  writeFileSync(path.join(migrations, `${pad(last + 1)}-add-note.sql`), 'ALTER TABLE books ADD COLUMN note TEXT;');
  const second = openHubDatabase(dataDir, { migrationsDir: migrations });
  assert.deepEqual(second.applied, [last + 1]);
  assert.ok(second.backup && existsSync(second.backup));
  assert.match(path.basename(second.backup), new RegExp(`^pre-migrate-${last}-\\d{8}T\\d{6}Z\\.db$`));
  const snapshot = new DatabaseSync(second.backup);
  assert.equal(snapshot.prepare('SELECT action FROM audit').get().action, 'seed');
  snapshot.close();
  assert.deepEqual(openHubDatabase(dataDir, { migrationsDir: migrations }).applied, []);
  second.db.close();

  writeFileSync(path.join(migrations, `${pad(last + 2)}-broken.sql`), 'THIS IS NOT SQL;');
  assert.throws(() => openHubDatabase(dataDir, { migrationsDir: migrations }), new RegExp(`${pad(last + 2)}-broken.sql failed.*pre-migration backup`));
  assert.equal(readdirSync(path.join(dataDir, 'backups')).length, 2);
});

test('storage: upload size cap, zip entry and unpacked caps, entry name checks', async () => {
  const dir = tempDir('redocs-hub-store-');
  await assert.rejects(writeStreamWithLimit(Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), path.join(dir, 'a.zip'), 1000), { status: 413 });
  assert.equal(await writeStreamWithLimit(Readable.from([Buffer.alloc(600)]), path.join(dir, 'b.zip'), 1000), 600);

  const { zip } = await makeBundleZip();
  writeFileSync(path.join(dir, 'bundle.zip'), zip);
  await assert.rejects(extractZipSafely(path.join(dir, 'bundle.zip'), path.join(dir, 'x1'), { maxEntries: 3, maxUnpackedBytes: 1e9 }), { status: 413 });
  await assert.rejects(extractZipSafely(path.join(dir, 'bundle.zip'), path.join(dir, 'x2'), { maxEntries: 1e6, maxUnpackedBytes: 2048 }), { status: 413 });
  const ok = await extractZipSafely(path.join(dir, 'bundle.zip'), path.join(dir, 'x3'), { maxEntries: 1e6, maxUnpackedBytes: 1e9 });
  assert.ok(ok.files > 10);

  for (const name of ['/etc/passwd', 'C:/x', 'a/../../b', 'a\\b', '']) assert.throws(() => checkEntryName(name), { status: 400 }, name);
  assert.doesNotThrow(() => checkEntryName('payments-book/v1/index.html'));
});

test('file store: resolveFile stays inside the version and refuses symlinks', () => {
  const dataDir = tempDir('redocs-hub-files-');
  const files = createBookFileStore(dataDir);
  const hash = `sha256:${'b'.repeat(64)}`;
  const root = files.versionDir('demo', hash);
  mkdirSync(path.join(root, 'v1'), { recursive: true });
  writeFileSync(path.join(root, 'index.html'), 'home');
  writeFileSync(path.join(root, 'v1', 'index.html'), 'v1');
  symlinkSync('/etc/hosts', path.join(root, 'link.txt'));
  assert.equal(files.resolveFile('demo', hash, '').file, path.join(root, 'index.html'));
  assert.deepEqual(files.resolveFile('demo', hash, 'v1'), { directory: true });
  assert.equal(files.resolveFile('demo', hash, 'v1/').file, path.join(root, 'v1', 'index.html'));
  for (const rel of ['../x', 'v1/../../x', 'link.txt', 'missing.html', 'a\\b', 'x\0y']) assert.equal(files.resolveFile('demo', hash, rel), null, rel);
  assert.throws(() => files.versionDir('../x', hash));
});
