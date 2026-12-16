// GET /admin: a plain page over the admin JSON API (books, access locks, repo transfer, alias and
// version deletion, audit). The page itself carries no data; /_hub/admin.js fetches it with the
// same authentication the API demands. Entra: signed-in admins only (others get 404, anonymous
// visitors are sent to sign in). Auth mode none: the page asks for REDOCS_HUB_ADMIN_TOKEN.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAdmin } from '../access/decide-book-access.mjs';
import { sessionCookie } from '../auth/resolve-request-identity.mjs';
import { notFound } from './hub-http-error.mjs';
import { escapeHtml, renderHubPage } from './render-minimal-hub-page.mjs';

const ADMIN_JS = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'admin.js'));

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerAdminPageRoutes(app, hub) {
  app.get('/_hub/admin.js', async (_request, reply) => reply.type('text/javascript; charset=utf-8').header('cache-control', 'no-cache').send(ADMIN_JS));

  app.get('/admin', async (request, reply) => {
    const { mode } = hub.config.auth;
    let viewer = null;
    if (mode === 'entra') {
      viewer = hub.store.getSessionUser(sessionCookie(request));
      if (!viewer) return reply.redirect('/auth/login?next=%2Fadmin', 302);
      if (!isAdmin(viewer, hub.accessContext())) throw notFound();
    }
    reply.header('cache-control', 'no-store');
    const body = `<h2>Admin</h2><div id="admin" data-mode="${escapeHtml(mode)}"></div>`;
    return reply.type('text/html; charset=utf-8').send(renderHubPage({ title: 'Hub admin', viewer, mode, body, scripts: ['/_hub/admin.js'] }));
  });
}
