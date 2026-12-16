// `redocs pack --bundle` and `redocs publish` against a fake hub: auth header, URL-encoded hash,
// retries, the 200 no-op, alias calls, token precedence and the bundle manifest in the zip.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { normalizeHubUrl, resolveHubToken } from '../../lib/ci-oidc-token-sources.mjs';
import { addEntity } from '../../lib/command-add-page-entity-variant.mjs';
import { buildBook } from '../../lib/command-build-book-site.mjs';
import { detectBundleSource, packBook } from '../../lib/command-pack-book-zip.mjs';
import { publishBook } from '../../lib/command-publish-to-hub.mjs';
import { validateBundleManifest } from '../../lib/collection-bundle-manifest.mjs';
import { startFakeHub } from '../helpers/fake-redocs-hub.mjs';
import { editJson, starterBook, tempDir } from '../helpers/make-temp-book.mjs';

const HAS_UNZIP = spawnSync('unzip', ['-v']).status === 0;
const NO_CI = {}; // keep the runner's own CI variables out of the bundle source

/** One entry of a zip as text (needs the unzip tool). */
function zipEntry(zip, name) {
  const r = spawnSync('unzip', ['-p', zip, name], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

let book;
let sourceHash;
before(() => {
  book = starterBook('demo');
  editJson(path.join(book, 'book.json'), (c) => {
    c.collection = { team: 'payments', access: { visibility: 'restricted', teams: ['payments'] } };
  });
  addEntity({ book, id: 'svc:billing', type: 'service', name: 'Billing' });
  sourceHash = buildBook({ book }).sourceHash;
});

let hub;
after(async () => { if (hub) await hub.close(); });

test('pack --bundle writes <id>-book/redocs-bundle.json and stays deterministic', async () => {
  const dir = tempDir();
  const a = await packBook({ book, out: path.join(dir, 'a.zip'), bundle: true, env: NO_CI });
  const b = await packBook({ book, out: path.join(dir, 'b.zip'), bundle: true, env: NO_CI });
  assert.equal(a.bundle, 'demo-book/redocs-bundle.json');
  assert.equal(a.sourceHash, sourceHash);
  assert.ok(readFileSync(a.zip).equals(readFileSync(b.zip)), 'same book, same zip bytes');
  const plain = await packBook({ book, out: path.join(dir, 'plain.zip') });
  assert.equal(plain.files, a.files - 1);
  assert.equal(plain.bundle, undefined);
  if (HAS_UNZIP) {
    const manifest = JSON.parse(zipEntry(a.zip, 'demo-book/redocs-bundle.json'));
    assert.deepEqual(validateBundleManifest(manifest), []);
    assert.equal(manifest.source.provider, 'local');
    assert.deepEqual(manifest.collection.access, { visibility: 'restricted', teams: ['payments'], users: [] });
    assert.deepEqual(manifest.entities, [{ id: 'svc:billing', type: 'service', title: 'Billing' }]);
  }
});

test('pack refuses a symbolic link in the site instead of zipping its target', async () => {
  const dir = tempDir();
  const secret = path.join(dir, 'ci-secret.txt');
  writeFileSync(secret, 'REDOCS_HUB_TOKEN=rdh_pub_should_never_ship');
  const link = path.join(book, 'dist', 'leak.txt');
  symlinkSync(secret, link);
  try {
    await assert.rejects(packBook({ book, out: path.join(dir, 'x.zip'), bundle: true, env: NO_CI }), (error) => error.code === 'ERR_REDOCS_PATH' && /leak\.txt .*symbolic link/.test(error.message));
  } finally {
    rmSync(link);
  }
});

test('bundle source comes from GitHub/GitLab variables, with malformed values dropped', () => {
  const gh = detectBundleSource(book, {
    GITHUB_ACTIONS: 'true', GITHUB_SERVER_URL: 'https://github.example.com', GITHUB_REPOSITORY: 'acme/pay',
    GITHUB_REF: 'refs/pull/42/merge', GITHUB_REF_NAME: '42/merge', GITHUB_HEAD_REF: 'feat/x', GITHUB_SHA: 'a'.repeat(40),
  });
  assert.deepEqual(gh, { provider: 'github', host: 'github.example.com', repo: 'acme/pay', ref: 'feat/x', commit: 'a'.repeat(40), pr: 42 });
  const gl = detectBundleSource(book, {
    GITLAB_CI: 'true', CI_SERVER_HOST: 'gitlab.acme.dev', CI_PROJECT_PATH: 'g/sub/pay', CI_COMMIT_REF_NAME: 'main', CI_COMMIT_SHA: 'not-a-sha',
  });
  assert.equal(gl.provider, 'gitlab');
  assert.equal(gl.host, 'gitlab.acme.dev');
  assert.equal(gl.repo, 'g/sub/pay');
  assert.equal(gl.ref, 'main');
  assert.equal('commit' in gl, false, 'a malformed sha is dropped');
  assert.equal(gl.pr, undefined);
  assert.equal(detectBundleSource(book, { GITLAB_CI: 'true', CI_MERGE_REQUEST_IID: '9', CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: 'mr' }).pr, 9);
});

test('publish uploads the bundle with the token, then points the channel at it', async () => {
  hub = await startFakeHub();
  const r = await publishBook({ book, hub: `${hub.url}/`, token: 'tok-1', env: NO_CI, retryDelaysMs: [1] });
  assert.equal(r.ok, true);
  assert.equal(r.created, true);
  assert.equal(r.url, `${hub.url}/b/demo/latest/`);
  assert.equal(r.tokenSource, 'flag');
  assert.ok(!JSON.stringify(r).includes('tok-1'), 'the token is never in the receipt');
  const [put, alias] = hub.requests;
  assert.equal(put.method, 'PUT');
  assert.equal(put.path, `/api/books/demo/versions/${sourceHash.replace(':', '%3A')}`);
  assert.equal(put.headers.authorization, 'Bearer tok-1');
  assert.equal(put.headers['content-type'], 'application/zip');
  assert.equal(put.body.subarray(0, 2).toString(), 'PK');
  assert.ok(put.body.includes('demo-book/redocs-bundle.json'));
  assert.equal(alias.path, '/api/books/demo/aliases/latest');
  assert.equal(alias.headers.authorization, 'Bearer tok-1');
  assert.deepEqual(JSON.parse(alias.body.toString()), { sourceHash });

  // Same sources again: the hub answers 200 and publish still moves the alias.
  const again = await publishBook({ book, hub: hub.url, channel: 'v1.2.0', token: 'tok-1', env: NO_CI, retryDelaysMs: [1] });
  assert.equal(again.created, false);
  assert.match(again.summary, /already on the hub/);
  assert.equal(hub.aliases.get('demo/v1.2.0'), sourceHash);
  await hub.close();
  hub = null;
});

test('publish retries 5xx and network errors, then succeeds', async () => {
  hub = await startFakeHub({ failFirst: 2 });
  let calls = 0;
  const flaky = (url, init) => {
    calls += 1;
    if (calls === 1) return Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }));
    return fetch(url, init);
  };
  const r = await publishBook({ book, hub: hub.url, channel: 'pr-7', token: 't', env: NO_CI, fetchImpl: flaky, retryDelaysMs: [1, 1, 1, 1] });
  assert.equal(r.url, `${hub.url}/b/demo/pr-7/`);
  assert.equal(r.source.pr, 7, 'a pr-<n> channel marks the bundle as a preview');
  assert.equal(hub.requests.filter((q) => q.path.includes('/versions/')).length, 3, 'network error + two 503s + success');
  await hub.close();
  hub = null;

  const down = await startFakeHub({ failFirst: 99 });
  await assert.rejects(publishBook({ book, hub: down.url, token: 't', env: NO_CI, retryDelaysMs: [1, 1] }), (e) => e.code === 'ERR_REDOCS_HUB' && /3 attempts: HTTP 503/.test(e.message));
  await down.close();
});

test('publish stops on a 4xx with the hub error and never sets the alias', async () => {
  hub = await startFakeHub({ rejectWith: { status: 403, body: { error: 'repo acme/x does not own demo', code: 'book_owned_elsewhere' } } });
  await assert.rejects(publishBook({ book, hub: hub.url, token: 't', env: NO_CI, retryDelaysMs: [1] }), (e) => {
    assert.equal(e.code, 'ERR_REDOCS_HUB');
    assert.match(e.message, /HTTP 403 book_owned_elsewhere.*does not own demo/);
    assert.match(e.hint, /audience/);
    return true;
  });
  assert.equal(hub.requests.length, 1);
  await hub.close();
  hub = null;
});

test('publish validates its arguments before touching the network', async () => {
  await assert.rejects(publishBook({ book, hub: 'ftp://x', token: 't' }), { code: 'ERR_REDOCS_ARGS' });
  await assert.rejects(publishBook({ book, hub: 'https://h', channel: '../etc', token: 't' }), { code: 'ERR_REDOCS_ARGS' });
  await assert.rejects(publishBook({ book, hub: 'https://h', env: NO_CI }), { code: 'ERR_REDOCS_HUB_AUTH' });
  assert.deepEqual(normalizeHubUrl('https://docs.acme.dev/hub/'), { base: 'https://docs.acme.dev/hub', origin: 'https://docs.acme.dev' });
  assert.throws(() => normalizeHubUrl('https://u:p@h'), { code: 'ERR_REDOCS_ARGS' });
});

test('token precedence: flag, REDOCS_HUB_TOKEN, GitLab id_token, GitHub OIDC with the hub origin as audience', async () => {
  const oidc = await startFakeHub();
  const github = { ACTIONS_ID_TOKEN_REQUEST_URL: `${oidc.url}/oidc?api-version=2.0`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req' };
  const hubUrl = 'https://docs.acme.dev/sub/';
  assert.equal((await resolveHubToken({ hub: hubUrl, token: 'f', env: { ...github, REDOCS_HUB_TOKEN: 'e' } })).source, 'flag');
  assert.deepEqual(await resolveHubToken({ hub: hubUrl, env: { ...github, REDOCS_HUB_TOKEN: 'e', REDOCS_HUB_ID_TOKEN: 'g' } }), { token: 'e', source: 'REDOCS_HUB_TOKEN' });
  assert.deepEqual(await resolveHubToken({ hub: hubUrl, env: { ...github, REDOCS_HUB_ID_TOKEN: 'g' } }), { token: 'g', source: 'gitlab-id-token' });
  const gh = await resolveHubToken({ hub: hubUrl, env: github });
  assert.deepEqual(gh, { token: 'oidc-for:https://docs.acme.dev', source: 'github-oidc' });
  assert.equal(oidc.requests[0].headers.authorization, 'bearer req');
  await oidc.close();
});
