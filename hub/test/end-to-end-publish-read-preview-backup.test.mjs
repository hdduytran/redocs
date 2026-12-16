// End to end on the test harness (no Docker): publish from a fake CI -> anonymous reads public ->
// sign in -> ACL -> latest only from allowed refs -> PR preview opened and closed -> retention ->
// backup with the CLI while the hub runs -> restore into a new data dir and read again ->
// the same data under auth mode none hides the restricted book.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { stringify } from 'yaml';
import { tempDir } from '../../skill/redocs/test/helpers/make-temp-book.mjs';
import { decideLatestRef, refMatches } from '../lib/ci-identity/latest-alias-ref-policy.mjs';
import { fullRef } from '../lib/ci-identity/verify-ci-oidc-token.mjs';
import { pruneBackups, restoreBackup } from '../lib/maintenance/backup-and-restore.mjs';
import { runRetention } from '../lib/maintenance/alias-and-version-retention.mjs';
import { fakeHash, makeBundleZip } from './helpers/make-book-bundle-zip.mjs';
import { startFakeOidcIssuer } from './helpers/start-fake-oidc-issuer.mjs';
import { publishBook, signIn } from './helpers/publish-and-sign-in.mjs';
import { PUBLIC_URL, startTestHub } from './helpers/start-test-hub.mjs';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'redocs-hub.mjs');
const cli = (args) => spawnSync(process.execPath, ['--no-warnings', BIN, ...args], { encoding: 'utf8' });
const DAY = 86400000;

let entra;
let ci;
let hub;
const S = {};

const get = (h, url, cookie) => h.inject({ url, headers: cookie ? { cookie } : {} });
const ciToken = (id, ref, event = 'push') => ci.sign({ repository: `acme/${id}`, ref, event_name: event }, { audience: PUBLIC_URL });
const setAlias = async (id, name, sourceHash, ref, event) => hub.inject({ method: 'PUT', url: `/api/books/${id}/aliases/${name}`, headers: { authorization: `Bearer ${await ciToken(id, ref, event)}` }, payload: { sourceHash } });

before(async () => {
  entra = await startFakeOidcIssuer();
  ci = await startFakeOidcIssuer();
  hub = await startTestHub({
    env: { REDOCS_HUB_ENTRA_CLIENT_SECRET: entra.clientSecret },
    config: {
      auth: { mode: 'entra', entra: { tenantId: 't', clientId: entra.clientId, authority: entra.issuer } },
      admins: ['root@acme.com'],
      teams: { payments: ['bob@acme.com'] },
      ci: { trustedIssuers: [{ kind: 'github', issuer: ci.issuer, namespaces: ['acme'] }] },
    },
  });
});
after(async () => {
  await hub?.close();
  await entra?.close();
  await ci?.close();
});

test('latestRefs policy: default branch learned on first use, tags allowed, globs match whole refs', () => {
  const patterns = ['default-branch', 'refs/tags/*'];
  assert.deepEqual(decideLatestRef(patterns, { latestRef: null }, 'refs/heads/main'), { ok: true, learn: 'refs/heads/main' });
  assert.deepEqual(decideLatestRef(patterns, { latestRef: 'refs/heads/main' }, 'refs/heads/main'), { ok: true });
  assert.equal(decideLatestRef(patterns, { latestRef: 'refs/heads/main' }, 'refs/heads/feature').ok, false);
  assert.equal(decideLatestRef(patterns, { latestRef: 'refs/heads/main' }, 'refs/tags/v2.0').ok, true);
  assert.equal(decideLatestRef(patterns, { latestRef: null }, 'refs/pull/3/merge').ok, false);
  assert.equal(decideLatestRef(patterns, { latestRef: null }, null).ok, false);
  assert.equal(refMatches('refs/heads/release-*', 'refs/heads/release-1.2'), true);
  assert.equal(refMatches('refs/heads/main', 'refs/heads/main2'), false);
  assert.equal(fullRef('gitlab', 'main', 'branch'), 'refs/heads/main');
  assert.equal(fullRef('gitlab', 'v1.0', 'tag'), 'refs/tags/v1.0');
  assert.equal(fullRef('github', 'refs/pull/4/merge', undefined), 'refs/pull/4/merge');
});

test('publish from CI, anonymous reads public, sign-in, ACL, latest only from allowed refs', async () => {
  S.handbook = await publishBook(hub, ci, { id: 'handbook', title: 'Handbook', access: { visibility: 'public' } });
  S.platform = await publishBook(hub, ci, { id: 'platform', title: 'Platform', access: { visibility: 'org' } });
  S.ledger = await publishBook(hub, ci, { id: 'ledger', title: 'Ledger Secret', access: { visibility: 'restricted', teams: ['payments'] } });
  assert.equal(hub.hub.catalog.getBook('platform').latestRef, 'refs/heads/main');

  assert.equal((await get(hub, '/b/handbook/latest/v1/index.html')).statusCode, 200);
  assert.equal((await get(hub, '/b/platform/latest/v1/index.html')).statusCode, 302);
  S.carol = await signIn(hub, entra, { email: 'carol@acme.com' });
  S.bob = await signIn(hub, entra, { email: 'bob@acme.com' });
  S.root = await signIn(hub, entra, { email: 'root@acme.com' });
  assert.equal((await get(hub, '/b/platform/latest/v1/index.html', S.carol)).statusCode, 200);
  assert.equal((await get(hub, '/b/ledger/latest/v1/index.html', S.carol)).statusCode, 404);
  assert.equal((await get(hub, '/b/ledger/latest/v1/index.html', S.bob)).statusCode, 200);

  // A new version from a feature branch may be uploaded but may not become latest.
  const { zip, sourceHash } = await makeBundleZip({ id: 'platform', title: 'Platform', sourceHash: fakeHash('platform-feature'), collection: { access: { visibility: 'org' } } });
  const upload = await hub.inject({ method: 'PUT', url: `/api/books/platform/versions/${sourceHash}`, headers: { authorization: `Bearer ${await ciToken('platform', 'refs/heads/feature')}`, 'content-type': 'application/zip' }, payload: zip });
  assert.equal(upload.statusCode, 201);
  const refused = await setAlias('platform', 'latest', sourceHash, 'refs/heads/feature');
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.json().code, 'ERR_REF_NOT_ALLOWED');
  assert.match(refused.json().error, /default branch is refs\/heads\/main/);
  // A tag publish sets its own alias and leaves latest where it was.
  assert.equal((await setAlias('platform', 'v1.0', sourceHash, 'refs/tags/v1.0')).statusCode, 200);
  assert.equal(hub.hub.catalog.resolveAlias('platform', 'latest'), S.platform.sourceHash);
  S.tagged = sourceHash;
});

test('PR preview: published to pr-<n>, readable under the book ACL, deleted when the PR closes', async () => {
  const { zip, sourceHash } = await makeBundleZip({ id: 'platform', title: 'Platform', sourceHash: fakeHash('platform-pr-7'), collection: { access: { visibility: 'org' } } });
  const token = await ciToken('platform', 'refs/pull/7/merge', 'pull_request');
  const auth = { authorization: `Bearer ${token}` };
  assert.equal((await hub.inject({ method: 'PUT', url: `/api/books/platform/versions/${sourceHash}`, headers: { ...auth, 'content-type': 'application/zip' }, payload: zip })).statusCode, 201);
  assert.equal((await hub.inject({ method: 'PUT', url: '/api/books/platform/aliases/pr-7', headers: auth, payload: { sourceHash } })).statusCode, 200);
  assert.equal((await setAlias('platform', 'latest', sourceHash, 'refs/pull/7/merge', 'pull_request')).statusCode, 403, 'a PR never moves latest');
  assert.equal((await get(hub, '/b/platform/pr-7/v1/index.html', S.carol)).statusCode, 200);
  assert.equal((await get(hub, '/b/platform/pr-7/v1/index.html')).statusCode, 302, 'previews follow the book ACL');
  assert.equal((await hub.inject({ method: 'DELETE', url: '/api/books/platform/aliases/pr-7', headers: auth })).statusCode, 204);
  assert.equal((await get(hub, '/b/platform/pr-7/v1/index.html', S.carol)).statusCode, 404);
  S.pr7 = sourceHash;
});

test('retention: stale pr-* aliases and unaliased versions go, tagged versions stay', async () => {
  const { sourceHash } = await publishBook(hub, ci, { id: 'platform', label: 'platform-pr-8', alias: 'pr-8', ref: 'refs/pull/8/merge', event: 'pull_request', title: 'Platform' });
  // An admin removes the tag alias: the version stays because a tag once pointed at it.
  const untag = await hub.inject({ method: 'DELETE', url: '/api/admin/books/platform/aliases/v1.0', headers: { cookie: S.root, 'x-redocs-hub': '1' } });
  assert.equal(untag.statusCode, 204);
  assert.deepEqual(runRetention(hub.hub), { aliases: [], versions: [] }, 'nothing is old enough yet');
  const removed = runRetention(hub.hub, Date.now() + 31 * DAY);
  assert.deepEqual(removed.aliases, ['platform/pr-8']);
  assert.deepEqual(removed.versions.sort(), [`platform@${S.pr7}`, `platform@${sourceHash}`].sort());
  assert.ok(hub.hub.catalog.getVersion('platform', S.tagged), 'tag version kept');
  assert.ok(!existsSync(hub.hub.files.versionDir('platform', sourceHash)));
  assert.ok(hub.hub.catalog.getVersion('platform', S.platform.sourceHash), 'latest kept');
  assert.ok(hub.hub.catalog.listAudit({ bookId: 'platform' }).some((e) => e.actor === 'retention' && e.action === 'version.delete'));
});

test('backup while serving, restore into a new data dir, read again; mode none hides restricted', async () => {
  const outDir = tempDir('redocs-hub-backups-');
  const backup = cli(['backup', '--config', hub.configFile, '--out', outDir]);
  assert.equal(backup.status, 0, backup.stderr);
  const file = backup.stdout.trim();
  assert.match(path.basename(file), /^redocs-hub-backup-\d{8}T\d{6}Z\.tar\.gz$/);

  const restoredDir = path.join(tempDir('redocs-hub-restore-'), 'data');
  const restore = cli(['restore', file, '--config', hub.configFile, '--data-dir', restoredDir]);
  assert.equal(restore.status, 0, restore.stderr);
  assert.equal(cli(['restore', file, '--config', hub.configFile, '--data-dir', restoredDir]).status, 1, 'a data dir with a hub is not overwritten without --force');

  // A second hub on the restored data, in auth mode none.
  const restored = await startTestHub({ config: { dataDir: restoredDir, auth: { mode: 'none' }, teams: { payments: ['bob@acme.com'] } } });
  try {
    assert.equal((await get(restored, '/b/handbook/latest/v1/index.html')).statusCode, 200);
    assert.equal((await get(restored, '/b/platform/latest/v1/index.html')).statusCode, 200);
    assert.equal((await get(restored, '/b/ledger/latest/v1/index.html')).statusCode, 404);
    assert.equal((await get(restored, `/b/platform/${S.tagged}/v1/index.html`)).statusCode, 200);
    const home = await get(restored, '/');
    assert.match(home.body, /Platform/);
    assert.doesNotMatch(home.body, /Ledger/);
    assert.equal(restored.hub.catalog.getBook('platform').latestRef, 'refs/heads/main');
  } finally {
    await restored.close();
  }

  // --force keeps the replaced data aside.
  const forced = await restoreBackup({ file, dataDir: restoredDir, force: true });
  assert.ok(forced.previous && existsSync(path.join(forced.previous, 'hub.db')));

  const junk = path.join(outDir, 'junk.tar.gz');
  writeFileSync(junk, 'not a tarball');
  await assert.rejects(restoreBackup({ file: junk, dataDir: path.join(outDir, 'x') }), /not a readable \.tar\.gz/);
});

test('scheduled backups: config is validated; pruning keeps the newest backup.keep files', async () => {
  const dir = tempDir('redocs-hub-cfg-');
  const file = path.join(dir, 'hub.yaml');
  writeFileSync(file, stringify({ publicUrl: PUBLIC_URL, dataDir: path.join(dir, 'data'), auth: { mode: 'none' }, backup: { intervalHours: 0 } }));
  assert.match(cli(['migrate', '--config', file]).stderr, /backup\/intervalHours/);
  writeFileSync(file, stringify({ publicUrl: PUBLIC_URL, dataDir: path.join(dir, 'data'), auth: { mode: 'none' }, backup: { intervalHours: 24, keep: 3 }, retention: { prPreviewDays: 14 }, ci: { latestRefs: ['refs/heads/main', 'refs/tags/*'] } }));
  assert.equal(cli(['migrate', '--config', file]).status, 0);

  const out = tempDir('redocs-hub-prune-');
  const names = ['20261201T000000Z', '20261202T000000Z', '20261203T000000Z'].map((t) => `redocs-hub-backup-${t}.tar.gz`);
  for (const name of [...names, 'notes.txt']) writeFileSync(path.join(out, name), 'x');
  assert.deepEqual(pruneBackups(out, 2), [names[0]]);
  assert.ok(existsSync(path.join(out, 'notes.txt')), 'other files are left alone');
});
