// Auth mode none: boots without any Entra setting or secret, everyone reads public + org books,
// restricted books are never served, there is no sign-in, and the admin API needs
// REDOCS_HUB_ADMIN_TOKEN.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fakeHash, makeBundleZip } from './helpers/make-book-bundle-zip.mjs';
import { startFakeOidcIssuer } from './helpers/start-fake-oidc-issuer.mjs';
import { PUBLIC_URL, startTestHub } from './helpers/start-test-hub.mjs';

const ADMIN = 'admin-secret-for-tests';
let ci;
let hub;

async function publish(id, access) {
  const token = await ci.sign({ repository: `acme/${id}`, ref: 'refs/heads/main' }, { audience: PUBLIC_URL });
  const { zip, sourceHash } = await makeBundleZip({ id, sourceHash: fakeHash(id), collection: { access } });
  const auth = { authorization: `Bearer ${token}` };
  assert.equal((await hub.inject({ method: 'PUT', url: `/api/books/${id}/versions/${sourceHash}`, headers: { ...auth, 'content-type': 'application/zip' }, payload: zip })).statusCode, 201);
  assert.equal((await hub.inject({ method: 'PUT', url: `/api/books/${id}/aliases/latest`, headers: auth, payload: { sourceHash } })).statusCode, 200);
}

before(async () => {
  ci = await startFakeOidcIssuer();
  hub = await startTestHub({
    env: { REDOCS_HUB_ADMIN_TOKEN: ADMIN },
    config: { auth: { mode: 'none' }, teams: { payments: ['bob@acme.com'] }, ci: { trustedIssuers: [{ kind: 'github', issuer: ci.issuer }] } },
  });
  await publish('handbook', { visibility: 'public' });
  await publish('platform', { visibility: 'org' });
  await publish('ledger', { visibility: 'restricted', teams: ['payments'] });
});
after(async () => {
  await hub?.close();
  await ci?.close();
});

test('mode none boots with no Entra configuration and no Entra environment', () => {
  assert.equal(hub.hub.config.auth.mode, 'none');
  assert.equal(hub.hub.config.auth.entra, null);
  assert.equal(hub.hub.entra, null);
});

test('everyone reads public and org; restricted is 404 on every route, never a login redirect', async () => {
  assert.equal((await hub.inject({ url: '/b/handbook/latest/' })).statusCode, 200);
  assert.equal((await hub.inject({ url: '/b/platform/latest/' })).statusCode, 200);
  for (const url of ['/b/ledger', '/b/ledger/latest', '/b/ledger/latest/', `/b/ledger/${fakeHash('ledger')}/index.html`, '/b/unknown/latest/']) {
    assert.equal((await hub.inject({ url })).statusCode, 404, url);
  }
  const home = await hub.inject({ url: '/' });
  assert.match(home.body, /platform/);
  assert.doesNotMatch(home.body, /ledger/);
  assert.deepEqual((await hub.inject({ url: '/api/books' })).json().books.map((b) => b.id).sort(), ['handbook', 'platform']);
});

test('no sign-in routes; read tokens and sessions are ignored', async () => {
  assert.equal((await hub.inject({ url: '/auth/login' })).statusCode, 404);
  assert.equal((await hub.inject({ url: '/auth/callback?code=x' })).statusCode, 404);
  assert.deepEqual((await hub.inject({ url: '/auth/me' })).json(), { mode: 'none', user: null });
  const { token } = hub.hub.store.createToken({ kind: 'read', user: 'bob@acme.com', days: 1 });
  assert.equal((await hub.inject({ url: '/b/ledger/latest/', headers: { authorization: `Bearer ${token}` } })).statusCode, 404);
  assert.equal((await hub.inject({ method: 'POST', url: '/api/tokens', headers: { 'x-redocs-hub': '1' }, payload: {} })).statusCode, 401);
});

test('admin API: 401 without or with a wrong token; works with REDOCS_HUB_ADMIN_TOKEN and warns about restricted', async () => {
  assert.equal((await hub.inject({ url: '/api/admin/books' })).statusCode, 401);
  assert.equal((await hub.inject({ url: '/api/admin/books', headers: { authorization: 'Bearer wrong' } })).statusCode, 401);
  const ok = await hub.inject({ url: '/api/admin/books', headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().mode, 'none');
  assert.ok(ok.json().warnings.length);
  assert.ok(ok.json().books.find((b) => b.id === 'ledger').warnings.some((w) => /not served/.test(w)));
  const del = await hub.inject({ method: 'DELETE', url: '/api/admin/books/handbook/aliases/latest', headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(del.statusCode, 204);
  assert.equal((await hub.inject({ url: '/b/handbook/latest/' })).statusCode, 404);
  const audit = await hub.inject({ url: '/api/admin/audit?book=handbook', headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(audit.json().entries[0].action, 'alias.delete');
  assert.equal(audit.json().entries[0].actor, 'admin-token');
});

test('admin API is disabled (401) when REDOCS_HUB_ADMIN_TOKEN is unset', async () => {
  const bare = await startTestHub({ config: { auth: { mode: 'none' } } });
  try {
    const response = await bare.inject({ url: '/api/admin/books', headers: { authorization: 'Bearer anything' } });
    assert.equal(response.statusCode, 401);
    assert.match(response.json().error, /REDOCS_HUB_ADMIN_TOKEN/);
  } finally {
    await bare.close();
  }
});
