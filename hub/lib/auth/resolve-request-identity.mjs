// Who is making this request? Three separate answers, never mixed:
// - viewer (reader): session cookie, or a personal read token as Bearer; null = anonymous.
// - admin: session of an email in hub.yaml `admins` (entra), or REDOCS_HUB_ADMIN_TOKEN (mode none).
// - publisher (CI): GitHub/GitLab OIDC JWT, or a hub publish token bound to one repo.

import { createHash, timingSafeEqual } from 'node:crypto';
import { isAdmin } from '../access/decide-book-access.mjs';
import { hubTokenKind } from '../db/session-and-token-store.mjs';
import { HubHttpError } from '../http/hub-http-error.mjs';

export const SESSION_COOKIE = 'rdh_session';
export const CSRF_HEADER = 'x-redocs-hub';
export const ADMIN_TOKEN_ENV = 'REDOCS_HUB_ADMIN_TOKEN';

const unauthenticated = (message) => new HubHttpError(401, 'ERR_UNAUTHENTICATED', message);

/** The Bearer value of a request, or null. */
export function bearerToken(request) {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

/** Session cookie value, or null. */
export const sessionCookie = (request) => request.cookies?.[SESSION_COOKIE] || null;

/**
 * The reader behind a request; null for anonymous. In auth mode none everyone is anonymous.
 * @param {import('fastify').FastifyRequest} request
 * @param {{config: object, store: import('../db/session-and-token-store.mjs').SessionAndTokenStore}} hub
 * @returns {{email: string, name?: string|null, oid?: string|null, via: 'session'|'token'}|null}
 */
export function resolveViewer(request, hub) {
  if (hub.config.auth.mode === 'none') return null;
  const fromSession = hub.store.getSessionUser(sessionCookie(request));
  if (fromSession) return fromSession;
  const token = bearerToken(request);
  if (hubTokenKind(token) !== 'read') return null;
  const row = hub.store.verifyToken(token, 'read');
  return row?.user ? { email: row.user, via: 'token' } : null;
}

/**
 * Cookie-authenticated state changes must come from the hub's own pages: a custom header (which a
 * cross-site form cannot send without a CORS preflight the hub never grants) and, when the browser
 * reports it, Sec-Fetch-Site same-origin (rejects pages on booksHost and other sites).
 */
export function assertSameOriginRequest(request) {
  if (request.headers[CSRF_HEADER] !== '1') throw new HubHttpError(403, 'ERR_CSRF', `Missing ${CSRF_HEADER}: 1 header`);
  const site = request.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') throw new HubHttpError(403, 'ERR_CSRF', `Cross-origin request refused (Sec-Fetch-Site: ${site})`);
}

const digest = (value) => createHash('sha256').update(String(value)).digest();

/**
 * Authenticate an admin request; returns the audit actor.
 * @throws {HubHttpError} 401 without a valid login/token, 403 for a signed-in non-admin or failed CSRF check
 */
export function authenticateAdmin(request, hub, env = process.env) {
  if (hub.config.auth.mode === 'none') {
    const expected = env[ADMIN_TOKEN_ENV];
    const given = bearerToken(request);
    if (!expected) throw unauthenticated(`Admin API is disabled: set ${ADMIN_TOKEN_ENV} (auth.mode is none)`);
    if (!given || !timingSafeEqual(digest(given), digest(expected))) throw unauthenticated(`Admin API needs Authorization: Bearer <${ADMIN_TOKEN_ENV}>`);
    return 'admin-token';
  }
  const user = hub.store.getSessionUser(sessionCookie(request));
  if (!user) throw unauthenticated('Sign in as a hub admin');
  if (!isAdmin(user, hub.config)) throw new HubHttpError(403, 'ERR_FORBIDDEN', 'Hub admins only');
  assertSameOriginRequest(request);
  return `user:${user.email}`;
}

/**
 * The signed-in user of a cookie request about the user's own state (personal tokens).
 * @throws {HubHttpError} 401 when not signed in, 403 on a failed CSRF check
 */
export function authenticateSessionUser(request, hub, { mutating = true } = {}) {
  const user = hub.config.auth.mode === 'none' ? null : hub.store.getSessionUser(sessionCookie(request));
  if (!user) throw unauthenticated('Sign in first');
  if (mutating) assertSameOriginRequest(request);
  return user;
}

/**
 * Authenticate a CI publisher.
 * @param {import('fastify').FastifyRequest} request
 * @param {{store: object, verifyCiToken: (token: string) => Promise<object>}} hub
 * @returns {Promise<import('../ci-identity/verify-ci-oidc-token.mjs').CiIdentity>}
 */
export async function authenticatePublisher(request, hub) {
  const token = bearerToken(request);
  if (!token) throw unauthenticated('Publishing needs Authorization: Bearer <CI OIDC token | hub publish token>');
  const kind = hubTokenKind(token);
  if (kind === 'publish') {
    const row = hub.store.verifyToken(token, 'publish');
    if (!row) throw unauthenticated('Unknown or expired hub publish token');
    return { via: 'token', kind: row.repo.split(':')[0], repo: row.repo, ref: null, event: null, actor: `token#${row.id}:${row.repo}` };
  }
  if (kind) throw new HubHttpError(403, 'ERR_CI_IDENTITY', 'A personal read token cannot publish');
  return hub.verifyCiToken(token);
}
