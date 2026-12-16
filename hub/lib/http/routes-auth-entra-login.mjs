// Sign-in routes (auth mode entra only; in mode none they are 404 except /auth/me):
//   GET /auth/login?next=/path    redirect to Entra (code + PKCE)
//   GET /auth/callback            code exchange -> session cookie (8h) -> redirect to next
//   GET|POST /auth/logout         end the session
//   GET /auth/me                  { mode, user } for pages and scripts
// Pending login state rides in a short-lived signed cookie, so no server memory is involved.

import { isAdmin, teamsOf } from '../access/decide-book-access.mjs';
import { safeNextPath } from '../auth/entra-oidc-login.mjs';
import { SESSION_COOKIE, sessionCookie } from '../auth/resolve-request-identity.mjs';
import { SESSION_TTL_MS } from '../db/session-and-token-store.mjs';
import { HubHttpError, notFound } from './hub-http-error.mjs';

const LOGIN_COOKIE = 'rdh_login';
const LOGIN_TTL_S = 10 * 60;

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerAuthRoutes(app, hub) {
  const secure = new URL(hub.config.publicUrl).protocol === 'https:';
  const cookieBase = { httpOnly: true, secure, sameSite: 'lax', path: '/' };
  const requireEntra = () => {
    if (!hub.entra) throw notFound();
    return hub.entra;
  };

  app.get('/auth/login', async (request, reply) => {
    const entra = requireEntra();
    const { url, pending } = await entra.start(hub.originFor(request), request.query?.next);
    reply.setCookie(LOGIN_COOKIE, JSON.stringify(pending), { ...cookieBase, path: '/auth', maxAge: LOGIN_TTL_S, signed: true });
    reply.header('cache-control', 'no-store');
    return reply.redirect(url, 302);
  });

  app.get('/auth/callback', async (request, reply) => {
    const entra = requireEntra();
    const raw = request.cookies[LOGIN_COOKIE];
    const unsigned = raw ? request.unsignCookie(raw) : { valid: false };
    let pending = null;
    try {
      pending = unsigned.valid ? JSON.parse(unsigned.value) : null;
    } catch {
      pending = null;
    }
    reply.clearCookie(LOGIN_COOKIE, { ...cookieBase, path: '/auth' });
    const origin = hub.originFor(request);
    if (!pending || pending.origin !== origin) throw new HubHttpError(400, 'ERR_SSO_STATE', 'Sign-in expired or started elsewhere; open the page again');
    const user = await entra.finish(new URL(request.url, origin), pending);
    const { cookieValue } = hub.store.createSession(user);
    hub.catalog.audit(`user:${user.email}`, 'auth.login', null, { oid: user.oid });
    reply.setCookie(SESSION_COOKIE, cookieValue, { ...cookieBase, maxAge: SESSION_TTL_MS / 1000 });
    reply.header('cache-control', 'no-store');
    return reply.redirect(safeNextPath(pending.next), 302);
  });

  const logout = async (request, reply) => {
    requireEntra();
    hub.store.deleteSession(sessionCookie(request));
    reply.clearCookie(SESSION_COOKIE, cookieBase);
    return reply.redirect('/', 302);
  };
  app.get('/auth/logout', logout);
  app.post('/auth/logout', logout);

  app.get('/auth/me', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const viewer = hub.viewer(request);
    const ctx = hub.accessContext();
    if (!viewer) return { mode: ctx.mode, user: null };
    return { mode: ctx.mode, user: { email: viewer.email, name: viewer.name ?? null, admin: isAdmin(viewer, ctx), teams: teamsOf(viewer, ctx) } };
  });
}
