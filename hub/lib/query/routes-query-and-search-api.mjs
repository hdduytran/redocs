// Read APIs over the books the caller may read (session cookie, personal read token, or anonymous):
//   GET  /api/search?q=&book=&kind=&k=   cross-book search; results carry absolute URLs
//   GET  /api/query                      tool specs (name, description, input_schema)
//   POST /api/query/:tool                run one tool with a JSON body of arguments
// A book the caller cannot read answers 404, exactly like a book that does not exist.

import { bearerToken } from '../auth/resolve-request-identity.mjs';
import { HubHttpError, notFound } from '../http/hub-http-error.mjs';
import { callHubTool, collectionSearch, HUB_TOOL_SPECS } from './hub-query-tools.mjs';

/**
 * The viewer and their collection view. A Bearer token that does not resolve to a reader is a 401
 * (an agent should learn its token expired instead of silently seeing only public books).
 */
export function readerView(hub, request) {
  const viewer = hub.viewer(request);
  if (!viewer && hub.config.auth.mode === 'entra' && bearerToken(request)) {
    throw new HubHttpError(401, 'ERR_UNAUTHENTICATED', 'Unknown or expired token; create a personal read token at /me/tokens');
  }
  return { viewer, view: hub.views.viewFor(viewer) };
}

/** Drop the internal notFound marker from a tool answer. */
export function publicResult(result) {
  if (!result || !('notFound' in result)) return result;
  const { notFound: _hidden, ...rest } = result;
  return rest;
}

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerQueryAndSearchRoutes(app, hub) {
  app.get('/api/search', async (request, reply) => {
    const { view } = readerView(hub, request);
    const { q, book, kind, k } = request.query || {};
    reply.header('cache-control', 'private, no-cache');
    const result = collectionSearch(view, { query: q, book: book || undefined, kind, k });
    if (result.notFound) throw notFound();
    if (!result.ok) throw new HubHttpError(400, 'ERR_BAD_REQUEST', result.error);
    return result;
  });

  app.get('/api/query', async (request, reply) => {
    readerView(hub, request);
    reply.header('cache-control', 'private, max-age=300');
    return { tools: HUB_TOOL_SPECS };
  });

  app.post('/api/query/:tool', async (request, reply) => {
    const { view } = readerView(hub, request);
    const body = request.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body)) throw new HubHttpError(400, 'ERR_BAD_REQUEST', 'Body must be a JSON object of tool arguments');
    const result = callHubTool(view, request.params.tool, body);
    if (result === null || result.notFound) throw notFound();
    reply.header('cache-control', 'no-store');
    return result;
  });
}
