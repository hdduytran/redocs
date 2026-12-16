// `/healthz` for probes, and personal read tokens (for MCP/CLI) for signed-in users
// (the collection portal at `/` lives in lib/portal/routes-collection-portal.mjs):
//   GET /me/tokens (page) · GET /api/tokens · POST /api/tokens { label?, days? } · DELETE /api/tokens/:id

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authenticateSessionUser } from '../auth/resolve-request-identity.mjs';
import { MAX_READ_TOKEN_DAYS } from '../db/session-and-token-store.mjs';
import { HubHttpError, notFound } from './hub-http-error.mjs';
import { escapeHtml, renderHubPage } from './render-minimal-hub-page.mjs';

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets');
const MY_TOKENS_JS = readFileSync(path.join(ASSETS, 'my-tokens.js'), 'utf8');
const DEFAULT_TOKEN_DAYS = 90;

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerHomeAndTokenRoutes(app, hub) {
  app.get('/healthz', async (_request, reply) => {
    try {
      hub.db.prepare('SELECT 1').get();
      return { ok: true, mode: hub.config.auth.mode };
    } catch (error) {
      hub.log.error({ err: error.message }, 'health check failed');
      return reply.status(503).send({ ok: false });
    }
  });

  app.get('/_hub/my-tokens.js', async (_request, reply) => reply.type('text/javascript; charset=utf-8').header('cache-control', 'no-cache').send(MY_TOKENS_JS));

  app.get('/me/tokens', async (request, reply) => {
    if (hub.config.auth.mode === 'none') throw notFound();
    const viewer = hub.viewer(request);
    if (!viewer || viewer.via !== 'session') return reply.redirect('/auth/login?next=%2Fme%2Ftokens', 302);
    const rows = hub.store.listReadTokens(viewer.email).map((t) => `<tr><td>${escapeHtml(t.label || '')}</td><td>${escapeHtml(t.createdAt.slice(0, 10))}</td><td>${escapeHtml(t.expiresAt ? t.expiresAt.slice(0, 10) : 'never')}</td><td>${escapeHtml(t.lastUsedAt ? t.lastUsedAt.slice(0, 10) : '—')}</td><td><button type="button" data-revoke="${t.id}">Revoke</button></td></tr>`);
    const body = `<h2>My tokens</h2>
<p>Personal read tokens let agents and tools (MCP, CLI) read the books you can read. Send them as <code>Authorization: Bearer &lt;token&gt;</code>. A token is shown once.</p>
<form id="new-token"><label>Label <input name="label" maxlength="80" required></label> <label>Days <input name="days" type="number" min="1" max="${MAX_READ_TOKEN_DAYS}" value="${DEFAULT_TOKEN_DAYS}"></label> <button>Create token</button></form>
<p id="token-output" role="status"></p>
<table><thead><tr><th>Label</th><th>Created</th><th>Expires</th><th>Last used</th><th></th></tr></thead><tbody>${rows.join('') || '<tr><td colspan="5" class="muted">No tokens.</td></tr>'}</tbody></table>`;
    reply.header('cache-control', 'no-store');
    return reply.type('text/html; charset=utf-8').send(renderHubPage({ title: 'My tokens', viewer, mode: hub.config.auth.mode, body, scripts: ['/_hub/my-tokens.js'] }));
  });

  app.get('/api/tokens', async (request, reply) => {
    const user = authenticateSessionUser(request, hub, { mutating: false });
    reply.header('cache-control', 'no-store');
    return { tokens: hub.store.listReadTokens(user.email) };
  });

  app.post('/api/tokens', async (request, reply) => {
    const user = authenticateSessionUser(request, hub);
    const { label = null, days = DEFAULT_TOKEN_DAYS } = request.body || {};
    if (label !== null && (typeof label !== 'string' || label.length > 80)) throw new HubHttpError(400, 'ERR_BAD_REQUEST', 'label must be a string of at most 80 characters');
    if (!Number.isInteger(days) || days < 1 || days > MAX_READ_TOKEN_DAYS) throw new HubHttpError(400, 'ERR_BAD_REQUEST', `days must be an integer from 1 to ${MAX_READ_TOKEN_DAYS}`);
    const created = hub.store.createToken({ kind: 'read', user: user.email, label, days });
    hub.catalog.audit(`user:${user.email}`, 'token.create', null, { id: created.id, kind: 'read', days });
    reply.header('cache-control', 'no-store');
    return reply.status(201).send(created);
  });

  app.delete('/api/tokens/:id', async (request, reply) => {
    const user = authenticateSessionUser(request, hub);
    const id = Number.parseInt(request.params.id, 10);
    if (!Number.isInteger(id) || !hub.store.deleteReadToken(user.email, id)) throw notFound();
    hub.catalog.audit(`user:${user.email}`, 'token.revoke', null, { id });
    return reply.status(204).send();
  });
}
