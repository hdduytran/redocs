// Portal, cross-book search, query API and HTTP MCP behind the access gate: anonymous readers see
// only public books, signed-in readers see org books, restricted books only for their team, and
// every surface answers an unreadable book exactly like a missing one. Also the admin page gate
// and auth mode none (public + org, never restricted).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startFakeOidcIssuer } from './helpers/start-fake-oidc-issuer.mjs';
import { publishBook, signIn } from './helpers/publish-and-sign-in.mjs';
import { startTestHub } from './helpers/start-test-hub.mjs';

let entra;
let ci;
let hub;
const S = {};

const get = (url, cookie, headers = {}) => hub.inject({ url, headers: { ...(cookie ? { cookie } : {}), ...headers } });
const query = (tool, body, headers = {}) => hub.inject({ method: 'POST', url: `/api/query/${tool}`, headers, payload: body });
const mcp = (payload, headers = {}) => hub.inject({ method: 'POST', url: '/mcp', headers: { accept: 'application/json, text/event-stream', ...headers }, payload });
const ids = (books) => books.map((b) => b.id).sort();

before(async () => {
  entra = await startFakeOidcIssuer();
  ci = await startFakeOidcIssuer();
  hub = await startTestHub({
    env: { REDOCS_HUB_ENTRA_CLIENT_SECRET: entra.clientSecret },
    config: {
      title: 'Acme docs',
      auth: { mode: 'entra', entra: { tenantId: 't', clientId: entra.clientId, authority: entra.issuer } },
      admins: ['root@acme.com'],
      teams: { payments: ['bob@acme.com'] },
      ci: { trustedIssuers: [{ kind: 'github', issuer: ci.issuer }] },
    },
  });
  await publishBook(hub, ci, { id: 'handbook', title: 'Handbook', access: { visibility: 'public' } });
  await publishBook(hub, ci, { id: 'platform', title: 'Platform', access: { visibility: 'org' } });
  await publishBook(hub, ci, { id: 'ledger', title: 'Ledger Secret', access: { visibility: 'restricted', teams: ['payments'] } });
  S.carol = await signIn(hub, entra, { email: 'carol@acme.com' });
  S.bob = await signIn(hub, entra, { email: 'bob@acme.com' });
  S.root = await signIn(hub, entra, { email: 'root@acme.com' });
});
after(async () => {
  await hub?.close();
  await entra?.close();
  await ci?.close();
});

test('portal: anonymous sees public books only, with a sign-in link and a hash-pinned CSP', async () => {
  const home = await get('/');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /Handbook/);
  assert.doesNotMatch(home.body, /Platform|Ledger|ledger/);
  assert.match(home.body, /href="\/auth\/login\?next=%2F"/);
  assert.match(home.body, /href="\/b\/handbook\/latest\/v1\/index.html"/);
  assert.match(home.body, /<script src="\/_hub\/portal-chat.js"><\/script>/);
  const csp = home.headers['content-security-policy'];
  assert.match(csp, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  assert.equal(home.headers['cache-control'], 'private, no-cache');

  const data = await get('/collection-search-index.js');
  assert.match(data.body, /"handbook"/);
  assert.doesNotMatch(data.body, /"platform"|"ledger"/);
  for (const url of ['/teams/index.html', '/entities/index.html', '/search.html', '/_redocs/redocs.css', '/_redocs/redocs-chat-agent.js', '/_redocs/markdown-it.min.js', '/_hub/portal-chat.js']) {
    assert.equal((await get(url)).statusCode, 200, url);
  }
  assert.equal((await get('/teams/../hub.db')).statusCode, 404);
  assert.equal((await get('/_redocs/nope.js')).statusCode, 404);
});

test('portal and search: a signed-in reader sees org books but not another team\'s restricted book', async () => {
  const home = await get('/', S.carol);
  assert.match(home.body, /Platform/);
  assert.match(home.body, /carol@acme.com/);
  assert.doesNotMatch(home.body, /Ledger/);
  const search = await get('/api/search?q=system', S.carol);
  assert.equal(search.statusCode, 200);
  const books = new Set(search.json().results.map((r) => r.book));
  assert.ok(books.has('platform') && books.has('handbook'));
  assert.ok(!books.has('ledger'));
  assert.ok(search.json().results.every((r) => r.url.startsWith(`/b/${r.book}/latest/`)));
  assert.equal((await get('/api/search?q=system&book=ledger', S.carol)).statusCode, 404);
  assert.equal((await get('/api/search?q=system&book=nope', S.carol)).statusCode, 404);
  assert.equal((await get('/api/search?q=', S.carol)).statusCode, 400);

  const bobHome = await get('/', S.bob);
  assert.match(bobHome.body, /Ledger Secret/);
  const bobSearch = await get('/api/search?q=system&book=ledger', S.bob);
  assert.ok(bobSearch.json().results.length > 0);
  assert.ok(bobSearch.json().results.every((r) => r.book === 'ledger'));
});

test('query API: collection and book tools follow access; unreadable and missing books are the same 404', async () => {
  const cookie = { cookie: S.carol };
  const map = await query('collection_map', {}, cookie);
  assert.deepEqual(ids(map.json().books), ['handbook', 'platform']);
  assert.equal(map.json().title, 'Acme docs');
  const bookMap = await query('book_map', { book: 'platform' }, cookie);
  assert.equal(bookMap.statusCode, 200);
  assert.equal(bookMap.json().ok, true);
  assert.equal(bookMap.json().url, '/b/platform/latest/');
  const read = await query('book_read', { book: 'platform', ref: 'page:vision/why' }, cookie);
  assert.equal(read.json().ok, true);
  const target = await query('book_map', { book: 'platform', milestone: 'target' }, cookie);
  assert.equal(target.json().ok, true);
  const badMilestone = await query('book_map', { book: 'platform', milestone: 'v9' }, cookie);
  assert.equal(badMilestone.json().ok, false);

  const hidden = await query('book_map', { book: 'ledger' }, cookie);
  const missing = await query('book_map', { book: 'nope' }, cookie);
  assert.equal(hidden.statusCode, 404);
  assert.deepEqual(hidden.json(), missing.json());
  assert.equal((await query('no_such_tool', {}, cookie)).statusCode, 404);
  assert.equal((await query('collection_entity', { id: 'svc:none' }, cookie)).json().ok, false);
  assert.ok((await get('/api/query', S.carol)).json().tools.some((t) => t.name === 'collection_search'));

  const anonymous = await query('collection_map', {});
  assert.deepEqual(ids(anonymous.json().books), ['handbook']);
  const bob = await query('collection_map', {}, { cookie: S.bob });
  assert.deepEqual(ids(bob.json().books), ['handbook', 'ledger', 'platform']);
});

test('MCP over HTTP: anonymous = public, read token = that user, unknown token 401; protocol basics', async () => {
  const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.statusCode, 200);
  assert.equal(init.json().result.serverInfo.name, 'redocs-hub');
  assert.equal((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode, 202);
  const list = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const bookRead = list.json().result.tools.find((t) => t.name === 'book_read');
  assert.ok(bookRead.inputSchema.required.includes('book'));
  const anonMap = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'collection_map', arguments: {} } });
  assert.deepEqual(ids(anonMap.json().result.structuredContent.books), ['handbook']);

  const created = await hub.inject({ method: 'POST', url: '/api/tokens', headers: { cookie: S.carol, 'x-redocs-hub': '1' }, payload: { label: 'mcp' } });
  assert.equal(created.statusCode, 201);
  const bearer = { authorization: `Bearer ${created.json().token}` };
  const batch = await mcp([
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'collection_map', arguments: {} } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'book_search', arguments: { book: 'platform', query: 'system' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'book_map', arguments: { book: 'ledger' } } },
    { jsonrpc: '2.0', method: 'notifications/cancelled' },
  ], bearer);
  const [mapped, searched, hidden] = batch.json();
  assert.deepEqual(ids(mapped.result.structuredContent.books), ['handbook', 'platform']);
  assert.equal(searched.result.isError, false);
  assert.equal(hidden.result.isError, true);
  assert.match(hidden.result.structuredContent.error, /Unknown book 'ledger'/);
  assert.equal('notFound' in hidden.result.structuredContent, false);

  assert.equal((await mcp({ jsonrpc: '2.0', id: 7, method: 'ping' }, { authorization: 'Bearer rdh_read_bogus' })).statusCode, 401);
  assert.equal((await hub.inject({ url: '/mcp' })).statusCode, 405);
  assert.equal((await mcp([])).statusCode, 400);
});

test('admin page: sign-in redirect for anonymous, 404 for non-admins, page for admins', async () => {
  const anonymous = await get('/admin');
  assert.equal(anonymous.statusCode, 302);
  assert.match(anonymous.headers.location, /^\/auth\/login\?next=%2Fadmin/);
  assert.equal((await get('/admin', S.carol)).statusCode, 404);
  const page = await get('/admin', S.root);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<script src="\/_hub\/admin.js"><\/script>/);
  assert.match(page.body, /data-mode="entra"/);
  assert.equal((await get('/_hub/admin.js')).statusCode, 200);
  assert.match((await get('/', S.root)).body, /href="\/admin"/);
});

test('auth mode none: everyone sees public and org books; restricted never appears', async () => {
  const none = await startTestHub({ config: { auth: { mode: 'none' }, teams: { payments: ['bob@acme.com'] }, ci: { trustedIssuers: [{ kind: 'github', issuer: ci.issuer }] } } });
  try {
    await publishBook(none, ci, { id: 'handbook', title: 'Handbook', access: { visibility: 'public' } });
    await publishBook(none, ci, { id: 'platform', title: 'Platform', access: { visibility: 'org' } });
    await publishBook(none, ci, { id: 'ledger', title: 'Ledger Secret', access: { visibility: 'restricted', teams: ['payments'] } });
    const home = await none.inject({ url: '/' });
    assert.match(home.body, /Platform/);
    assert.match(home.body, /Open access/);
    assert.doesNotMatch(home.body, /Ledger/);
    const map = await none.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'collection_map', arguments: {} } } });
    assert.deepEqual(ids(map.json().result.structuredContent.books), ['handbook', 'platform']);
    const search = await none.inject({ url: '/api/search?q=system' });
    assert.ok(!search.json().results.some((r) => r.book === 'ledger'));
    assert.equal((await none.inject({ url: '/admin' })).statusCode, 200, 'mode none: the page asks for the admin token');
  } finally {
    await none.close();
  }
});
