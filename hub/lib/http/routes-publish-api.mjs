// CI-facing API (the `redocs publish` client implements the other side):
//   PUT    /api/books/:id/versions/:sourceHash   body = bundle zip         201 created | 200 exists
//   PUT    /api/books/:id/aliases/:name          { sourceHash }            200 (latest: only from ci.latestRefs)
//   DELETE /api/books/:id/aliases/:name                                    204 | 404 (owning repo: pr-* only)
//   GET    /api/books                            books the viewer can read
// Errors are `{ error, code }`.

import { authenticatePublisher } from '../auth/resolve-request-identity.mjs';
import { decideLatestRef } from '../ci-identity/latest-alias-ref-policy.mjs';
import { checkPublishOwnership, ingestBookBundle } from '../ingest/ingest-book-bundle.mjs';
import { BOOK_ID_PATTERN, SOURCE_HASH_PATTERN } from '../storage/book-file-store.mjs';
import { HubHttpError, notFound } from './hub-http-error.mjs';

/** latest | v<tag> | pr-<n>. */
export const ALIAS_PATTERN = /^(latest|v[0-9A-Za-z][0-9A-Za-z._-]{0,63}|pr-[1-9][0-9]{0,9})$/;

const badRequest = (message) => new HubHttpError(400, 'ERR_BAD_REQUEST', message);

/** Validate :id / :sourceHash / :name params; throws 400. */
export function checkParams({ id, sourceHash, name }) {
  if (id !== undefined && !BOOK_ID_PATTERN.test(id)) throw badRequest(`Invalid book id "${id}"`);
  if (sourceHash !== undefined && !SOURCE_HASH_PATTERN.test(sourceHash)) throw badRequest('sourceHash must be sha256:<64 lowercase hex>');
  if (name !== undefined && !ALIAS_PATTERN.test(name)) throw badRequest(`Invalid alias "${name}": use latest, v<tag> or pr-<number>`);
}

/** A book the identity owns; 404 when unknown, 403 when owned by another repo. */
function ownedBook(hub, id, identity) {
  const book = hub.catalog.getBook(id);
  if (!book) throw new HubHttpError(404, 'ERR_BOOK_NOT_FOUND', `Book "${id}" has no published version`);
  checkPublishOwnership(hub.catalog, hub.config, id, identity);
  return book;
}

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerPublishRoutes(app, hub) {
  app.put('/api/books/:id/versions/:sourceHash', async (request, reply) => {
    const { id, sourceHash } = request.params;
    try {
      checkParams({ id, sourceHash });
      const declared = Number(request.headers['content-length']);
      if (declared > hub.config.limits.maxUploadBytes) throw new HubHttpError(413, 'ERR_BUNDLE_TOO_LARGE', `Upload is larger than ${hub.config.limits.maxUploadBytes} bytes`);
      const identity = await authenticatePublisher(request, hub);
      if (!request.body || typeof request.body.pipe !== 'function') throw new HubHttpError(415, 'ERR_UNSUPPORTED_MEDIA_TYPE', 'Send the bundle as Content-Type: application/zip');
      const deps = { catalog: hub.catalog, files: hub.files, config: hub.config, log: request.log, events: hub.events };
      const result = await ingestBookBundle({ id, sourceHash, body: request.body, identity }, deps);
      return reply.status(result.status).send(result.body);
    } catch (error) {
      // A rejected upload may still be streaming in; close instead of reading the rest of it.
      reply.header('connection', 'close');
      throw error;
    }
  });

  app.put('/api/books/:id/aliases/:name', async (request) => {
    const { id, name } = request.params;
    checkParams({ id, name });
    const identity = await authenticatePublisher(request, hub);
    const sourceHash = request.body?.sourceHash;
    if (typeof sourceHash !== 'string') throw badRequest('Body must be JSON { "sourceHash": "sha256:..." }');
    checkParams({ sourceHash });
    const book = ownedBook(hub, id, identity);
    if (!hub.catalog.getVersion(id, sourceHash)) throw new HubHttpError(404, 'ERR_VERSION_NOT_FOUND', `Version ${sourceHash} of "${id}" was never published`);
    let learn = null;
    if (name === 'latest' && identity.via === 'oidc') {
      const decision = decideLatestRef(hub.config.ci.latestRefs, book, identity.fullRef);
      if (!decision.ok) {
        const known = book.latestRef ? ` (this book's default branch is ${book.latestRef})` : '';
        throw new HubHttpError(403, 'ERR_REF_NOT_ALLOWED', `CI ref ${identity.fullRef || '(none)'} may not move latest; allowed: ${hub.config.ci.latestRefs.join(', ')}${known}`);
      }
      learn = decision.learn || null;
    }
    hub.catalog.setAlias({ id, name, hash: sourceHash, actor: identity.actor });
    if (learn) hub.catalog.setLatestRef({ id, ref: learn, actor: identity.actor });
    return { id, name, sourceHash, url: `/b/${id}/${name}/` };
  });

  app.delete('/api/books/:id/aliases/:name', async (request, reply) => {
    const { id, name } = request.params;
    checkParams({ id, name });
    const identity = await authenticatePublisher(request, hub);
    if (!name.startsWith('pr-')) throw new HubHttpError(403, 'ERR_ALIAS_PROTECTED', 'CI may delete pr-<n> preview aliases only; ask an admin for others');
    ownedBook(hub, id, identity);
    if (!hub.catalog.deleteAlias({ id, name, actor: identity.actor })) throw notFound();
    return reply.status(204).send();
  });

  app.get('/api/books', async (request) => {
    const viewer = hub.viewer(request);
    const books = hub.catalog.listBooks().filter((book) => hub.canRead(viewer, book));
    return {
      books: books.map((book) => ({
        id: book.id,
        title: book.title,
        team: book.team,
        visibility: book.access.visibility,
        aliases: hub.catalog.listAliases(book.id).map((a) => a.name),
      })),
    };
  });
}
