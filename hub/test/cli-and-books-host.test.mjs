// The redocs-hub CLI (migrate, token create) and the optional booksHost split: books are served
// only from the books origin, which exposes nothing else of the hub.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openHubDatabase } from '../lib/db/open-sqlite-database.mjs';
import { createSessionAndTokenStore } from '../lib/db/session-and-token-store.mjs';
import { startTestHub } from './helpers/start-test-hub.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'redocs-hub.mjs');
const run = (args) => spawnSync(process.execPath, ['--no-warnings', BIN, ...args], { encoding: 'utf8' });

test('CLI: migrate, token create --publish/--read, usage errors exit 2', async () => {
  const hub = await startTestHub({ config: { auth: { mode: 'none' } } });
  await hub.close();
  const migrate = run(['migrate', '--config', hub.configFile]);
  assert.equal(migrate.status, 0, migrate.stderr);
  assert.match(migrate.stdout, /up to date/);

  const publish = execFileSync(process.execPath, ['--no-warnings', BIN, 'token', 'create', '--publish', '--repo', 'GitLab:git.acme.dev/Team/Docs', '--config', hub.configFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  assert.match(publish, /^rdh_pub_/);
  const read = run(['token', 'create', '--read', '--user', 'bob@acme.com', '--days', '3', '--config', hub.configFile]);
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stderr, /shown only once/);

  const { db } = openHubDatabase(path.join(hub.dir, 'data'));
  const store = createSessionAndTokenStore(db);
  assert.equal(store.verifyToken(publish, 'publish').repo, 'gitlab:git.acme.dev/team/docs');
  assert.equal(store.verifyToken(read.stdout.trim(), 'read').user, 'bob@acme.com');
  db.close();

  assert.equal(run(['token', 'create', '--publish', '--repo', 'nope', '--config', hub.configFile]).status, 2);
  assert.equal(run(['token', 'create', '--config', hub.configFile]).status, 2);
  assert.equal(run(['frobnicate']).status, 2);
  assert.equal(run(['migrate', '--config', path.join(hub.dir, 'missing.yaml')]).status, 1);
});

test('booksHost: /b/* moves to the books origin, which serves nothing but books, sign-in and health', async () => {
  const hub = await startTestHub({ config: { auth: { mode: 'none' }, booksHost: 'https://books.hub.test' } });
  try {
    const moved = await hub.inject({ url: '/b/demo/latest/x.html?q=1' });
    assert.equal(moved.statusCode, 302);
    assert.equal(moved.headers.location, 'https://books.hub.test/b/demo/latest/x.html?q=1');
    const onBooks = (url) => hub.inject({ url, headers: { host: 'books.hub.test' } });
    assert.equal((await onBooks('/b/demo/latest/')).statusCode, 404, 'served (and gated) on the books origin');
    assert.equal((await onBooks('/healthz')).statusCode, 200);
    for (const url of ['/', '/api/books', '/api/admin/books', '/me/tokens', '/api/tokens', '/mcp', '/api/query', '/api/search?q=x', '/admin', '/collection-search-index.js']) assert.equal((await onBooks(url)).statusCode, 404, url);
    assert.equal((await onBooks('/_hub/host.js')).statusCode, 200, 'book pages on the books origin load chat host defaults from it');
    assert.equal((await hub.inject({ url: '/' })).statusCode, 200);
  } finally {
    await hub.close();
  }
});
