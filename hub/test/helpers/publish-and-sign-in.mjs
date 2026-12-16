// Shared steps for hub tests that need published books and signed-in readers: publish a fixture
// bundle from a fake GitHub OIDC issuer, and sign in through the fake Entra (code + PKCE).
import assert from 'node:assert/strict';
import { fakeHash, makeBundleZip } from './make-book-bundle-zip.mjs';
import { cookieFrom, PUBLIC_URL } from './start-test-hub.mjs';

/**
 * Publish `id` and point `alias` at it.
 * @param {object} hub test hub handle
 * @param {object} ci fake OIDC issuer (GitHub kind in hub.yaml)
 * @param {{id: string, access?: object, label?: string, alias?: string, ref?: string, event?: string, title?: string, owners?: string[]}} book
 * @returns {Promise<{sourceHash: string, token: string}>}
 */
export async function publishBook(hub, ci, { id, access = { visibility: 'org' }, label = id, alias = 'latest', ref = 'refs/heads/main', event = 'push', title, owners = [] }) {
  const token = await ci.sign({ repository: `acme/${id}`, ref, event_name: event }, { audience: PUBLIC_URL });
  const { zip, sourceHash } = await makeBundleZip({ id, title, sourceHash: fakeHash(label), collection: { access, owners } });
  const auth = { authorization: `Bearer ${token}` };
  const put = await hub.inject({ method: 'PUT', url: `/api/books/${id}/versions/${sourceHash}`, headers: { ...auth, 'content-type': 'application/zip' }, payload: zip });
  assert.ok([200, 201].includes(put.statusCode), put.body);
  if (alias) {
    const set = await hub.inject({ method: 'PUT', url: `/api/books/${id}/aliases/${alias}`, headers: auth, payload: { sourceHash } });
    assert.equal(set.statusCode, 200, set.body);
  }
  return { sourceHash, token };
}

/**
 * Sign in through the fake Entra issuer; returns the `rdh_session=...` cookie.
 * @param {object} hub test hub handle
 * @param {object} entra fake Entra issuer
 * @param {{email: string, oid?: string, name?: string}} user
 */
export async function signIn(hub, entra, user) {
  entra.state.nextUser = { oid: `oid-${user.email}`, name: user.email, ...user };
  const start = await hub.inject({ url: '/auth/login?next=%2F' });
  assert.equal(start.statusCode, 302);
  const authorize = await fetch(start.headers.location, { redirect: 'manual' });
  const callback = new URL(authorize.headers.get('location'));
  const done = await hub.inject({ url: callback.pathname + callback.search, headers: { cookie: cookieFrom(start, 'rdh_login') } });
  assert.equal(done.statusCode, 302, done.body);
  return cookieFrom(done, 'rdh_session');
}
