// Readers: /b/:id/:alias/* and /b/:id/sha256:<hex>/*. The gate runs before anything about the
// book is looked up, so "no access" and "does not exist" are the same 404. The one exception:
// an anonymous visitor in auth mode entra is sent to sign in (for any unreadable book id, real
// or not, so the redirect reveals nothing either).

import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { BOOK_ID_PATTERN, SOURCE_HASH_PATTERN } from '../storage/book-file-store.mjs';
import { notFound } from './hub-http-error.mjs';
import { ALIAS_PATTERN } from './routes-publish-api.mjs';
import { contentTypeFor, setBookSecurityHeaders } from './security-headers.mjs';

const HASH_CACHE = 'private, max-age=31536000, immutable';
const ALIAS_CACHE = 'private, no-cache';

/**
 * Access gate. Returns the readable book and viewer, or replies with a login redirect
 * (returns null), or throws 404.
 */
function gate(hub, request, reply, id) {
  const viewer = hub.viewer(request);
  const book = BOOK_ID_PATTERN.test(id) ? hub.catalog.getBook(id) : null;
  if (book && hub.canRead(viewer, book)) return { book, viewer };
  if (!viewer && hub.config.auth.mode === 'entra') {
    reply.header('cache-control', 'no-store');
    reply.redirect(`/auth/login?next=${encodeURIComponent(request.url)}`, 302);
    return null;
  }
  throw notFound();
}

/** Version hash for a ref segment (hash or alias), or null. */
function resolveRef(hub, id, ref) {
  if (SOURCE_HASH_PATTERN.test(ref)) return hub.catalog.getVersion(id, ref) ? { hash: ref, immutable: true } : null;
  if (!ALIAS_PATTERN.test(ref)) return null;
  const hash = hub.catalog.resolveAlias(id, ref);
  return hash ? { hash, immutable: false } : null;
}

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerBookServingRoutes(app, hub) {
  const toRoot = async (request, reply) => {
    if (!gate(hub, request, reply, request.params.id)) return reply;
    return reply.redirect(`/b/${request.params.id}/latest/`, 302);
  };
  app.get('/b/:id', toRoot);
  app.get('/b/:id/', toRoot);

  app.get('/b/:id/:ref', async (request, reply) => {
    if (!gate(hub, request, reply, request.params.id)) return reply;
    if (!resolveRef(hub, request.params.id, request.params.ref)) throw notFound();
    return reply.redirect(`/b/${request.params.id}/${encodeURIComponent(request.params.ref)}/`, 302);
  });

  app.get('/b/:id/:ref/*', async (request, reply) => {
    const { id, ref } = request.params;
    const allowed = gate(hub, request, reply, id);
    if (!allowed) return reply;
    const version = resolveRef(hub, id, ref);
    if (!version) throw notFound();
    const rel = request.params['*'] || '';
    const found = hub.files.resolveFile(id, version.hash, rel);
    if (!found) throw notFound();
    if (found.directory) return reply.redirect(`${request.url.split('?')[0]}/`, 301);

    setBookSecurityHeaders(reply);
    reply.header('content-type', contentTypeFor(found.file));
    reply.header('cache-control', version.immutable ? HASH_CACHE : ALIAS_CACHE);
    // Files are immutable per version, so the version hash identifies the bytes at this URL. HTML
    // that the hub transforms (host.js injection) is tagged with the transforms applied, so a
    // cached copy from before a transform was enabled or removed is never revalidated as current.
    const isHtml = reply.getHeader('content-type').startsWith('text/html');
    const transformed = isHtml && hub.htmlTransforms.length > 0;
    const variant = transformed ? `-${hub.htmlTransforms.map((t) => t.etagKey || 't').join('.')}` : '';
    const etag = `"${version.hash.slice(7, 39)}${variant}"`;
    reply.header('etag', etag);
    if (request.headers['if-none-match'] === etag) return reply.status(304).send();

    if (transformed) {
      let html = await readFile(found.file, 'utf8');
      for (const transform of hub.htmlTransforms) html = await transform(html, { request, book: allowed.book, viewer: allowed.viewer });
      return reply.send(html);
    }
    reply.header('content-length', found.size);
    return reply.send(createReadStream(found.file));
  });
}
