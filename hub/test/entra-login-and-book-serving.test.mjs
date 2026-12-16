// Auth mode entra against a fake Entra issuer: login (code + PKCE) -> session cookie -> ACL gate
// on every read route, cache/ETag/CSP headers, personal read tokens, admin API with CSRF checks,
// and hub.yaml team edits taking effect without a restart.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fakeHash, makeBundleZip } from './helpers/make-book-bundle-zip.mjs';
import { startFakeOidcIssuer } from './helpers/start-fake-oidc-issuer.mjs';
import { cookieFrom, PUBLIC_URL, startTestHub } from './helpers/start-test-hub.mjs';

let entra;
let ci;
let hub;
const H = {};

/** Publish `id` with the given access and point latest at it. */
async function publish(id, access, label = id) {
  const token = await ci.sign({ repository: `acme/${id}`, ref: 'refs/heads/main', event_name: 'push' }, { audience: PUBLIC_URL });
  const { zip, sourceHash } = await makeBundleZip({ id, sourceHash: fakeHash(label), collection: { access, owners: ['olivia@acme.com'] } });
  const auth = { authorization: `Bearer ${token}` };
  const put = await hub.inject({ method: 'PUT', url: `/api/books/${id}/versions/${sourceHash}`, headers: { ...auth, 'content-type': 'application/zip' }, payload: zip });
  assert.equal(put.statusCode, 201, put.body);
  const alias = await hub.inject({ method: 'PUT', url: `/api/books/${id}/aliases/latest`, headers: auth, payload: { sourceHash } });
  assert.equal(alias.statusCode, 200, alias.body);
  return sourceHash;
}

/** Full browser-like login through the fake Entra; returns the session cookie. */
async function login(user, next = '/') {
  entra.state.nextUser = user;
  const start = await hub.inject({ url: `/auth/login?next=${encodeURIComponent(next)}` });
  assert.equal(start.statusCode, 302);
  const loginCookie = cookieFrom(start, 'rdh_login');
  const authorize = await fetch(start.headers.location, { redirect: 'manual' });
  assert.equal(authorize.status, 302);
  const callback = new URL(authorize.headers.get('location'));
  assert.equal(callback.origin + callback.pathname, `${PUBLIC_URL}/auth/callback`);
  const done = await hub.inject({ url: callback.pathname + callback.search, headers: { cookie: loginCookie } });
  assert.equal(done.statusCode, 302, done.body);
  assert.equal(done.headers.location, next);
  const setCookie = [].concat(done.headers['set-cookie']).find((c) => c.startsWith('rdh_session='));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Max-Age=28800/);
  return cookieFrom(done, 'rdh_session');
}

const get = (url, cookie, headers = {}) => hub.inject({ url, headers: { ...(cookie ? { cookie } : {}), ...headers } });

before(async () => {
  entra = await startFakeOidcIssuer();
  ci = await startFakeOidcIssuer();
  hub = await startTestHub({
    watchConfig: true,
    env: { REDOCS_HUB_ENTRA_CLIENT_SECRET: entra.clientSecret },
    config: {
      auth: { mode: 'entra', entra: { tenantId: 'tenant-1', clientId: entra.clientId, authority: entra.issuer } },
      admins: ['root@acme.com'],
      teams: { payments: ['bob@acme.com'] },
      ci: { trustedIssuers: [{ kind: 'github', issuer: ci.issuer }] },
    },
  });
  H.public = await publish('handbook', { visibility: 'public' });
  H.org = await publish('platform', { visibility: 'org' });
  H.restricted = await publish('ledger', { visibility: 'restricted', teams: ['payments'], users: [] });
});
after(async () => {
  await hub?.close();
  await entra?.close();
  await ci?.close();
});

test('anonymous: public book readable without login; org/restricted/unknown redirect to sign-in', async () => {
  const page = await get('/b/handbook/latest/');
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.equal(page.headers['cache-control'], 'private, no-cache');
  assert.match(page.headers['content-security-policy'], /script-src 'self' 'unsafe-inline'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  for (const url of ['/b/platform/latest/', '/b/ledger/latest/index.html', '/b/nope/latest/', `/b/ledger/${H.restricted}/`]) {
    const response = await get(url);
    assert.equal(response.statusCode, 302, url);
    assert.equal(response.headers.location, `/auth/login?next=${encodeURIComponent(url)}`);
  }
  const home = await get('/');
  assert.match(home.body, /handbook/);
  assert.doesNotMatch(home.body, /platform|ledger/);
  assert.deepEqual((await get('/api/books')).json().books.map((b) => b.id), ['handbook']);
});

test('hash URLs are immutable, alias URLs revalidate with an ETag (304)', async () => {
  const byHash = await get(`/b/handbook/${encodeURIComponent(H.public)}/_redocs/redocs.css`);
  assert.equal(byHash.statusCode, 200);
  assert.equal(byHash.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.match(byHash.headers['content-type'], /text\/css/);
  const alias = await get('/b/handbook/latest/_redocs/redocs.js');
  assert.match(alias.headers['content-type'], /text\/javascript/);
  const again = await get('/b/handbook/latest/_redocs/redocs.js', null, { 'if-none-match': alias.headers.etag });
  assert.equal(again.statusCode, 304);
  assert.equal((await get('/b/handbook/latest/v1')).statusCode, 301, 'folder without slash redirects');
  assert.equal((await get('/b/handbook')).headers.location, '/b/handbook/latest/');
});

test('signed-in user without team: org readable, restricted is 404 on every read route', async () => {
  const eve = await login({ email: 'eve@acme.com', oid: 'oid-eve', name: 'Eve' }, '/b/platform/latest/');
  assert.equal((await get('/b/platform/latest/', eve)).statusCode, 200);
  for (const url of ['/b/ledger', '/b/ledger/', '/b/ledger/latest', '/b/ledger/latest/', '/b/ledger/latest/index.html', `/b/ledger/${H.restricted}/`, `/b/ledger/${encodeURIComponent(H.restricted)}/_redocs/build.json`, '/b/ledger/pr-1/']) {
    assert.equal((await get(url, eve)).statusCode, 404, url);
  }
  assert.equal((await get('/b/handbook/latest/../../ledger/latest/', eve)).statusCode, 404);
  assert.equal((await get('/b/platform/latest/..%2f..%2fhub.db', eve)).statusCode, 404);
  assert.deepEqual((await get('/api/books', eve)).json().books.map((b) => b.id).sort(), ['handbook', 'platform']);
  const me = (await get('/auth/me', eve)).json();
  assert.equal(me.user.email, 'eve@acme.com');
  assert.equal(me.user.admin, false);
});

test('team member and owner read the restricted book; logout ends the session', async () => {
  const bob = await login({ email: 'Bob@Acme.com', oid: 'oid-bob', name: 'Bob' });
  assert.equal((await get('/b/ledger/latest/', bob)).statusCode, 200);
  const olivia = await login({ email: 'olivia@acme.com', oid: 'oid-o', name: 'Olivia', upnOnly: true });
  assert.equal((await get('/b/ledger/latest/', olivia)).statusCode, 200, 'owner (identity from preferred_username)');
  const out = await get('/auth/logout', bob);
  assert.equal(out.statusCode, 302);
  assert.equal((await get('/b/ledger/latest/', bob)).statusCode, 302, 'session gone: back to sign-in');
});

test('login rejects a callback without the signed state cookie and an open redirect in next', async () => {
  entra.state.nextUser = { email: 'eve@acme.com', oid: 'x', name: 'Eve' };
  const start = await get('/auth/login?next=https://evil.example/');
  const authorize = await fetch(start.headers.location, { redirect: 'manual' });
  const callback = new URL(authorize.headers.get('location'));
  assert.equal((await get(callback.pathname + callback.search)).statusCode, 400);
  const tampered = await get(callback.pathname + callback.search, 'rdh_login=forged');
  assert.equal(tampered.statusCode, 400);
  const ok = await get(callback.pathname + callback.search, cookieFrom(start, 'rdh_login'));
  assert.equal(ok.headers.location, '/', 'absolute next is replaced by /');
});

test('login next with a tab or other control character is no open redirect (browsers strip them)', async () => {
  for (const next of ['/\t/evil.example', '/\t\\evil.example', '/\x0b/evil.example', '/ok\x7f']) {
    entra.state.nextUser = { email: 'eve@acme.com', oid: 'x', name: 'Eve' };
    const start = await get(`/auth/login?next=${encodeURIComponent(next)}`);
    const authorize = await fetch(start.headers.location, { redirect: 'manual' });
    const callback = new URL(authorize.headers.get('location'));
    const done = await get(callback.pathname + callback.search, cookieFrom(start, 'rdh_login'));
    assert.equal(done.statusCode, 302, JSON.stringify(next));
    assert.equal(done.headers.location, '/', JSON.stringify(next));
  }
});

test('hub.yaml team edit changes access without a restart', async () => {
  const eve = await login({ email: 'eve@acme.com', oid: 'oid-eve', name: 'Eve' });
  assert.equal((await get('/b/ledger/latest/', eve)).statusCode, 404);
  const raw = hub.raw();
  raw.teams.payments.push('eve@acme.com');
  hub.writeConfig(raw);
  const deadline = Date.now() + 5000;
  let status = 404;
  while (status !== 200 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    status = (await get('/b/ledger/latest/', eve)).statusCode;
  }
  assert.equal(status, 200);
  raw.teams.payments = ['bob@acme.com'];
  hub.writeConfig(raw);
  assert.ok(hub.hub.configHolder.reload() || hub.hub.config.teams.payments.length === 1);
  assert.equal((await get('/b/ledger/latest/', eve)).statusCode, 404);
});

test('personal read token: created with CSRF header, reads as its user, revocable', async () => {
  const bob = await login({ email: 'bob@acme.com', oid: 'oid-bob', name: 'Bob' });
  assert.equal((await hub.inject({ method: 'POST', url: '/api/tokens', headers: { cookie: bob }, payload: { label: 'mcp' } })).statusCode, 403, 'no CSRF header');
  const created = await hub.inject({ method: 'POST', url: '/api/tokens', headers: { cookie: bob, 'x-redocs-hub': '1', 'sec-fetch-site': 'same-origin' }, payload: { label: 'mcp', days: 7 } });
  assert.equal(created.statusCode, 201, created.body);
  const { token, id } = created.json();
  assert.match(token, /^rdh_read_/);
  assert.equal((await get('/b/ledger/latest/', null, { authorization: `Bearer ${token}` })).statusCode, 200);
  assert.equal((await get('/me/tokens', bob)).statusCode, 200);
  assert.equal((await hub.inject({ method: 'DELETE', url: `/api/tokens/${id}`, headers: { cookie: bob, 'x-redocs-hub': '1' } })).statusCode, 204);
  assert.equal((await get('/b/ledger/latest/', null, { authorization: `Bearer ${token}` })).statusCode, 302);
});

test('admin API: 401 anonymous, 403 non-admin, CSRF enforced; lock access and transfer repo are audited', async () => {
  const root = await login({ email: 'root@acme.com', oid: 'oid-root', name: 'Root' });
  const eve = await login({ email: 'eve@acme.com', oid: 'oid-eve', name: 'Eve' });
  const csrf = { 'x-redocs-hub': '1', 'sec-fetch-site': 'same-origin' };
  assert.equal((await get('/api/admin/books')).statusCode, 401);
  assert.equal((await get('/api/admin/books', eve, csrf)).statusCode, 403);
  assert.equal((await get('/api/admin/books', root)).statusCode, 403, 'missing CSRF header');
  assert.equal((await get('/api/admin/books', root, { 'x-redocs-hub': '1', 'sec-fetch-site': 'same-site' })).statusCode, 403);
  const list = await get('/api/admin/books', root, csrf);
  assert.equal(list.statusCode, 200);
  assert.ok(list.json().books.find((b) => b.id === 'handbook').warnings.some((w) => w.startsWith('public')));
  assert.equal((await get('/b/ledger/latest/', root)).statusCode, 200, 'admin reads restricted');

  const lock = await hub.inject({ method: 'PUT', url: '/api/admin/books/platform/access', headers: { cookie: root, ...csrf }, payload: { locked: true, access: { visibility: 'restricted', users: ['eve@acme.com'] } } });
  assert.equal(lock.statusCode, 200, lock.body);
  const bob = await login({ email: 'bob@acme.com', oid: 'oid-bob', name: 'Bob' });
  assert.equal((await get('/b/platform/latest/', bob)).statusCode, 404);
  assert.equal((await get('/b/platform/latest/', eve)).statusCode, 200);
  await publish('platform', { visibility: 'public' }, 'platform-2');
  assert.equal((await get('/b/platform/latest/', bob)).statusCode, 404, 'locked access ignores the new manifest');
  await hub.inject({ method: 'PUT', url: '/api/admin/books/platform/access', headers: { cookie: root, ...csrf }, payload: { locked: false } });
  assert.equal((await get('/b/platform/latest/')).statusCode, 200, 'unlocked: follows latest manifest (public)');
  const actions = hub.hub.catalog.listAudit({ bookId: 'platform' }).filter((e) => e.action === 'access.change');
  assert.ok(actions.length >= 2);

  const transfer = await hub.inject({ method: 'PUT', url: '/api/admin/books/platform/repo', headers: { cookie: root, ...csrf }, payload: { repo: 'github:acme/platform-docs' } });
  assert.equal(transfer.json().repo, 'github:acme/platform-docs');
  const del = await hub.inject({ method: 'DELETE', url: `/api/admin/books/platform/versions/${H.org}`, headers: { cookie: root, ...csrf } });
  assert.equal(del.statusCode, 204, del.body);
  const busy = await hub.inject({ method: 'DELETE', url: `/api/admin/books/platform/versions/${fakeHash('platform-2')}`, headers: { cookie: root, ...csrf } });
  assert.equal(busy.statusCode, 409);
});
