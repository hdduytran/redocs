// Admin JSON API. Auth: hub.yaml admins via session cookie + CSRF header (entra), or
// Authorization: Bearer $REDOCS_HUB_ADMIN_TOKEN (auth mode none).
//   GET    /api/admin/books                          every book, its versions/aliases and warnings
//   PUT    /api/admin/books/:id/access               { locked: true, access } | { locked: false }
//   PUT    /api/admin/books/:id/repo                 { repo }  transfer, or register a new id
//   DELETE /api/admin/books/:id/aliases/:name        204 | 404
//   DELETE /api/admin/books/:id/versions/:sourceHash 204 | 404 | 409 while an alias points at it
//   GET    /api/admin/audit?book=&limit=

import { normalizeCollection } from '../../../skill/redocs/lib/collection-bundle-manifest.mjs';
import { accessWarnings } from '../access/decide-book-access.mjs';
import { authenticateAdmin } from '../auth/resolve-request-identity.mjs';
import { HubHttpError, notFound } from './hub-http-error.mjs';
import { checkParams } from './routes-publish-api.mjs';

const TEAM = /^[a-z0-9][a-z0-9-]*$/;
const EMAIL = /^[^@\s]+@[^@\s]+$/;
/** github:owner/name, github:<host>/owner/name, gitlab:<host>/group[/sub]/name. */
export const REPO_KEY_PATTERN = /^(github:([^/\s]+\/)?[^/\s]+\/[^/\s]+|gitlab:[^/\s]+(\/[^/\s]+){2,})$/;

const badRequest = (message) => new HubHttpError(400, 'ERR_BAD_REQUEST', message);

/** Validate an admin-supplied access block and normalize it like a manifest's. */
export function parseAccess(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('access must be an object');
  const { visibility, teams = [], users = [] } = value;
  if (!['public', 'org', 'restricted'].includes(visibility)) throw badRequest('access.visibility must be public, org or restricted');
  if (!Array.isArray(teams) || !teams.every((t) => typeof t === 'string' && TEAM.test(t))) throw badRequest('access.teams must be team names (lowercase slugs)');
  if (!Array.isArray(users) || !users.every((u) => typeof u === 'string' && EMAIL.test(u))) throw badRequest('access.users must be emails');
  if (visibility === 'restricted' && !teams.length && !users.length) throw badRequest('A restricted book needs at least one team or user');
  return normalizeCollection({ access: { visibility, teams, users: users.map((u) => u.toLowerCase()) } }).access;
}

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerAdminRoutes(app, hub) {
  const admin = (request) => authenticateAdmin(request, hub, hub.env);
  const existingBook = (id) => {
    checkParams({ id });
    const book = hub.catalog.getBook(id);
    if (!book) throw notFound();
    return book;
  };

  app.get('/api/admin/books', async (request) => {
    admin(request);
    const ctx = hub.accessContext();
    const books = hub.catalog.listBooks().map((book) => {
      const aliases = hub.catalog.listAliases(book.id);
      return {
        ...book,
        aliases,
        versions: hub.catalog.listVersions(book.id).map((v) => ({
          sourceHash: v.sourceHash, createdAt: v.createdAt, publishedBy: v.publishedBy, bytes: v.bytes,
          aliases: aliases.filter((a) => a.sourceHash === v.sourceHash).map((a) => a.name),
        })),
        warnings: accessWarnings(book, ctx),
      };
    });
    const warnings = ctx.mode === 'none' ? ['auth.mode is none: restricted books are not served and nobody signs in'] : [];
    return { mode: ctx.mode, warnings, books };
  });

  app.put('/api/admin/books/:id/access', async (request) => {
    const actor = admin(request);
    const book = existingBook(request.params.id);
    const { locked, access } = request.body || {};
    if (typeof locked !== 'boolean') throw badRequest('Body must be { "locked": true, "access": {...} } or { "locked": false }');
    hub.catalog.setAccessLock({ id: book.id, locked, access: locked ? parseAccess(access) : null, actor });
    return hub.catalog.getBook(book.id);
  });

  app.put('/api/admin/books/:id/repo', async (request) => {
    const actor = admin(request);
    const { id } = request.params;
    checkParams({ id });
    const repo = typeof request.body?.repo === 'string' ? request.body.repo.trim().toLowerCase() : '';
    if (!REPO_KEY_PATTERN.test(repo)) throw badRequest('repo must look like github:owner/name or gitlab:<host>/group/name');
    if (hub.catalog.getBook(id)) hub.catalog.transferRepo({ id, repo, actor });
    else hub.catalog.registerBook({ id, repo, manifest: null, actor });
    return hub.catalog.getBook(id);
  });

  app.delete('/api/admin/books/:id/aliases/:name', async (request, reply) => {
    const actor = admin(request);
    const book = existingBook(request.params.id);
    checkParams({ name: request.params.name });
    if (!hub.catalog.deleteAlias({ id: book.id, name: request.params.name, actor })) throw notFound();
    return reply.status(204).send();
  });

  app.delete('/api/admin/books/:id/versions/:sourceHash', async (request, reply) => {
    const actor = admin(request);
    const book = existingBook(request.params.id);
    const { sourceHash } = request.params;
    checkParams({ sourceHash });
    if (!hub.catalog.getVersion(book.id, sourceHash)) throw notFound();
    const aliases = hub.catalog.aliasesForVersion(book.id, sourceHash);
    if (aliases.length) throw new HubHttpError(409, 'ERR_VERSION_ALIASED', `Move or delete these aliases first: ${aliases.join(', ')}`);
    hub.catalog.deleteVersion({ id: book.id, hash: sourceHash, actor });
    hub.files.removeVersion(book.id, sourceHash);
    hub.events.emit('version:removed', { id: book.id, sourceHash });
    return reply.status(204).send();
  });

  app.get('/api/admin/audit', async (request) => {
    admin(request);
    const { book = null, limit = '100' } = request.query || {};
    if (book !== null) checkParams({ id: book });
    const n = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 1000);
    return { entries: hub.catalog.listAudit({ bookId: book, limit: n }) };
  });
}
