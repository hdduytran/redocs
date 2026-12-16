// Publishing from CI: GitHub/GitLab OIDC tokens from a local fake issuer, hub publish tokens,
// book <-> repo binding, unsafe zips, idempotent re-publish, aliases and restart persistence.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fakeHash, makeBundleZip, makeTraversalZip } from './helpers/make-book-bundle-zip.mjs';
import { startFakeOidcIssuer } from './helpers/start-fake-oidc-issuer.mjs';
import { PUBLIC_URL, startTestHub } from './helpers/start-test-hub.mjs';

let github;
let gitlab;
let hub;

const ghToken = (claims = {}, options = {}) => github.sign({ repository: 'acme/payments', ref: 'refs/heads/main', event_name: 'push', ...claims }, { audience: PUBLIC_URL, ...options });
const glToken = (claims = {}) => gitlab.sign({ project_path: 'platform/orders', ref: 'main', ref_type: 'branch', ...claims }, { audience: PUBLIC_URL });

const putVersion = (id, sourceHash, zip, token) => hub.inject({
  method: 'PUT',
  url: `/api/books/${id}/versions/${encodeURIComponent(sourceHash)}`,
  headers: { 'content-type': 'application/zip', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  payload: zip,
});
const putAlias = (id, name, sourceHash, token) => hub.inject({ method: 'PUT', url: `/api/books/${id}/aliases/${name}`, headers: { authorization: `Bearer ${token}` }, payload: { sourceHash } });

before(async () => {
  github = await startFakeOidcIssuer();
  gitlab = await startFakeOidcIssuer();
  hub = await startTestHub({
    config: {
      auth: { mode: 'none' },
      ci: { trustedIssuers: [{ kind: 'github', issuer: github.issuer, host: 'github.com', namespaces: ['acme'] }, { kind: 'gitlab', issuer: gitlab.issuer, host: 'gitlab.acme.dev' }] },
    },
  });
});
after(async () => {
  await hub?.close();
  await github?.close();
  await gitlab?.close();
});

test('GitHub OIDC publish: 201, files on disk, alias serves it; same hash again is a 200 no-op', async () => {
  const { zip, sourceHash } = await makeBundleZip({ id: 'payments', collection: { access: { visibility: 'org' } } });
  const token = await ghToken();
  const created = await putVersion('payments', sourceHash, zip, token);
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().status, 'created');
  assert.ok(existsSync(path.join(hub.hub.files.versionDir('payments', sourceHash), 'index.html')));
  assert.equal(hub.hub.catalog.getBook('payments').repo, 'github:acme/payments');

  const again = await putVersion('payments', sourceHash, zip, token);
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().status, 'exists');

  const alias = await putAlias('payments', 'latest', sourceHash, token);
  assert.equal(alias.statusCode, 200, alias.body);
  const page = await hub.inject({ url: '/b/payments/latest/' });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /http-equiv="refresh"/);
  const byHash = await hub.inject({ url: `/b/payments/${sourceHash}/_redocs/build.json` });
  assert.equal(byHash.statusCode, 200);
  assert.equal(byHash.json().sourceHash, sourceHash);
  const actions = hub.hub.catalog.listAudit({ bookId: 'payments' }).map((e) => e.action);
  assert.ok(actions.includes('version.publish') && actions.includes('book.register') && actions.includes('alias.set'));
});

test('GitLab OIDC publish (self-managed host) binds gitlab:<host>/<path>; bundle without top folder works', async () => {
  const { zip, sourceHash } = await makeBundleZip({ id: 'orders', topFolder: false });
  const response = await putVersion('orders', sourceHash, zip, await glToken());
  assert.equal(response.statusCode, 201, response.body);
  assert.equal(hub.hub.catalog.getBook('orders').repo, 'gitlab:gitlab.acme.dev/platform/orders');
});

test('identity failures: no token 401, wrong audience/issuer/signature/namespace 403, other repo 403', async () => {
  const { zip, sourceHash } = await makeBundleZip({ id: 'payments', sourceHash: fakeHash('identity') });
  assert.equal((await putVersion('payments', sourceHash, zip, null)).statusCode, 401);
  assert.equal((await putVersion('payments', sourceHash, zip, 'garbage')).statusCode, 401);
  const wrongAudience = await putVersion('payments', sourceHash, zip, await ghToken({}, { audience: 'https://other.example' }));
  assert.equal(wrongAudience.statusCode, 403);
  assert.equal(wrongAudience.json().code, 'ERR_CI_IDENTITY');
  assert.equal((await putVersion('payments', sourceHash, zip, await ghToken({}, { iss: 'https://evil.example' }))).statusCode, 403);
  assert.equal((await putVersion('payments', sourceHash, zip, await ghToken({}, { key: await github.foreignKey() }))).statusCode, 403);
  assert.equal((await putVersion('payments', sourceHash, zip, await ghToken({ repository: 'outsider/payments' }))).statusCode, 403, 'outside namespaces');
  const otherRepo = await putVersion('payments', sourceHash, zip, await ghToken({ repository: 'acme/not-payments' }));
  assert.equal(otherRepo.statusCode, 403);
  assert.equal(otherRepo.json().code, 'ERR_BOOK_OWNED');
  const gitlabOnGithubBook = await putVersion('payments', sourceHash, zip, await glToken());
  assert.equal(gitlabOnGithubBook.statusCode, 403);
  assert.equal(hub.hub.catalog.getVersion('payments', sourceHash), null);
});

test('unsafe or invalid bundles are 400 and leave nothing behind', async () => {
  const token = await ghToken();
  const hash = fakeHash('unsafe');
  const traversal = await putVersion('payments', hash, await makeTraversalZip(), token);
  assert.equal(traversal.statusCode, 400, traversal.body);
  assert.equal(traversal.json().code, 'ERR_BUNDLE_UNSAFE');

  const { zip: symlink } = await makeBundleZip({ sourceHash: hash, extra: [{ name: 'payments-book/link', data: '/etc/passwd', mode: 0o120777 }] });
  assert.equal((await putVersion('payments', hash, symlink, token)).json().code, 'ERR_BUNDLE_UNSAFE');

  const { zip: wrongId } = await makeBundleZip({ id: 'other', sourceHash: hash });
  const mismatch = await putVersion('payments', hash, wrongId, token);
  assert.equal(mismatch.statusCode, 400);
  assert.equal(mismatch.json().code, 'ERR_BUNDLE_MISMATCH');

  const { zip: otherHash } = await makeBundleZip({ sourceHash: fakeHash('different') });
  assert.equal((await putVersion('payments', hash, otherHash, token)).json().code, 'ERR_BUNDLE_MISMATCH');

  const { zip: badManifest } = await makeBundleZip({ sourceHash: hash, manifest: { schema: 'redocs/bundle', id: 'payments' } });
  assert.equal((await putVersion('payments', hash, badManifest, token)).json().code, 'ERR_BUNDLE_INVALID');

  assert.equal((await putVersion('payments', hash, Buffer.from('not a zip'), token)).statusCode, 400);
  assert.equal((await putVersion('payments', 'sha256:nothex', Buffer.from('x'), token)).statusCode, 400);
  assert.equal(hub.hub.catalog.getVersion('payments', hash), null);
  assert.equal(existsSync(hub.hub.files.versionDir('payments', hash)), false);
});

test('bundle without redocs-bundle.json: manifest derived from _redocs/build.json, visibility org', async () => {
  const { zip, sourceHash } = await makeBundleZip({ id: 'legacy', manifest: false });
  const response = await putVersion('legacy', sourceHash, zip, await ghToken({ repository: 'acme/legacy' }));
  assert.equal(response.statusCode, 201, response.body);
  const version = hub.hub.catalog.getVersion('legacy', sourceHash);
  assert.deepEqual(version.manifest.collection, { access: { visibility: 'org' } });
  assert.ok(version.manifest.milestones.some((m) => m.current));
});

test('hub publish token is a fallback identity bound to one repo', async () => {
  const { token } = hub.hub.store.createToken({ kind: 'publish', repo: 'gitlab:git.internal/team/search' });
  const { zip, sourceHash } = await makeBundleZip({ id: 'search' });
  assert.equal((await putVersion('search', sourceHash, zip, token)).statusCode, 201);
  assert.equal(hub.hub.catalog.getBook('search').repo, 'gitlab:git.internal/team/search');
  const { zip: z2, sourceHash: h2 } = await makeBundleZip({ id: 'payments', sourceHash: fakeHash('tok') });
  assert.equal((await putVersion('payments', h2, z2, token)).statusCode, 403, 'token repo does not own payments');
  assert.equal((await putVersion('search', sourceHash, zip, 'rdh_pub_unknown')).statusCode, 401);
  const { token: readToken } = hub.hub.store.createToken({ kind: 'read', user: 'a@acme.com', days: 1 });
  assert.equal((await putVersion('search', sourceHash, zip, readToken)).statusCode, 403);
});

test('aliases: names validated, version must exist, CI may delete only pr-* of its own book', async () => {
  const token = await ghToken();
  const { zip, sourceHash } = await makeBundleZip({ id: 'payments', sourceHash: fakeHash('pr-version') });
  assert.equal((await putVersion('payments', sourceHash, zip, token)).statusCode, 201);
  assert.equal((await putAlias('payments', 'pr-42', sourceHash, token)).statusCode, 200);
  assert.equal((await putAlias('payments', 'v1.2.0', sourceHash, token)).statusCode, 200);
  assert.equal((await putAlias('payments', 'Bad Name', sourceHash, token)).statusCode, 400);
  assert.equal((await putAlias('payments', 'latest', fakeHash('never'), token)).statusCode, 404);
  assert.equal((await putAlias('payments', 'latest', sourceHash, await ghToken({ repository: 'acme/other' }))).statusCode, 403);
  assert.equal((await hub.inject({ url: '/b/payments/pr-42/' })).statusCode, 200);

  const del = (name, t) => hub.inject({ method: 'DELETE', url: `/api/books/payments/aliases/${name}`, headers: { authorization: `Bearer ${t}` } });
  assert.equal((await del('pr-42', await ghToken({ repository: 'acme/other' }))).statusCode, 403);
  assert.equal((await del('v1.2.0', token)).statusCode, 403);
  assert.equal((await del('pr-42', token)).statusCode, 204);
  assert.equal((await del('pr-42', token)).statusCode, 404);
  assert.equal((await hub.inject({ url: '/b/payments/pr-42/' })).statusCode, 404);
});

test('upload size limit: 413 from Content-Length before reading the body', async () => {
  const small = await startTestHub({ config: { auth: { mode: 'none' }, limits: { maxUploadBytes: 2048 }, ci: { trustedIssuers: [{ kind: 'github', issuer: github.issuer }] } } });
  try {
    const { zip, sourceHash } = await makeBundleZip({ id: 'payments' });
    const response = await small.inject({ method: 'PUT', url: `/api/books/payments/versions/${sourceHash}`, headers: { 'content-type': 'application/zip', authorization: `Bearer ${await ghToken()}` }, payload: zip });
    assert.equal(response.statusCode, 413);
    assert.equal(response.json().code, 'ERR_BUNDLE_TOO_LARGE');
  } finally {
    await small.close();
  }
});

test('restart keeps books, versions, aliases and files', async () => {
  const before = hub.hub.catalog.listBooks().map((b) => b.id);
  await hub.restart();
  assert.deepEqual(hub.hub.catalog.listBooks().map((b) => b.id), before);
  const page = await hub.inject({ url: '/b/payments/latest/' });
  assert.equal(page.statusCode, 200);
  const list = await hub.inject({ url: '/api/books' });
  assert.ok(list.json().books.some((b) => b.id === 'payments' && b.aliases.includes('latest')));
});
