// The collection portal at the hub root, rendered per reader from the books they may read:
//   GET /  /index.html  /teams/...  /entities/...  /search.html   portal pages
//   GET /collection-search-index.js                               that reader's search data
//   GET /_redocs/<asset>                                          portal + chat assets
//   GET /_hub/portal-chat.js                                      the portal's Ask AI client
// Pages for an anonymous visitor list only what anonymous readers may read.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORTAL_ASSETS, PORTAL_SEARCH_DATA } from '../../../skill/redocs/lib/collection/collection-core.mjs';
import { notFound } from '../http/hub-http-error.mjs';
import { decoratePortalPage, portalCsp } from './decorate-portal-page.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.join(here, '..', '..', '..', 'skill', 'redocs');
const themeDir = path.join(skillDir, 'assets', 'theme');
const markdownIt = () => path.join(path.dirname(createRequire(path.join(skillDir, 'package.json')).resolve('markdown-it')), 'browser', 'markdown-it.umd.min.js');

/** Asset name under /_redocs/ -> file. Read once at startup. */
const ASSETS = new Map([
  ...PORTAL_ASSETS.map((a) => [a.path.slice('_redocs/'.length), a.source]),
  ['redocs-chat-stream.js', path.join(themeDir, 'redocs-chat-stream.js')],
  ['redocs-chat-agent.js', path.join(themeDir, 'redocs-chat-agent.js')],
  ['markdown-it.min.js', markdownIt()],
].map(([name, file]) => [name, readFileSync(file)]));
const PORTAL_CHAT_JS = readFileSync(path.join(here, '..', '..', 'assets', 'portal-chat.js'));

const typeOf = (name) => (name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
const PAGE = /^(index\.html|search\.html|teams\/[a-z0-9-]+\.html|teams\/index\.html|entities\/index\.html|entities\/[a-z0-9-]+\/[a-z0-9._-]+\.html)$/;

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerCollectionPortalRoutes(app, hub) {
  const page = (rel) => async (request, reply) => {
    if (!PAGE.test(rel)) throw notFound();
    const viewer = hub.viewer(request);
    const view = hub.views.viewFor(viewer);
    const html = view.portal().get(rel);
    if (!html) throw notFound();
    const out = decoratePortalPage(html, { hub, viewer, view });
    reply.header('content-security-policy', portalCsp(out));
    reply.header('cache-control', 'private, no-cache');
    return reply.type('text/html; charset=utf-8').send(out);
  };

  app.get('/', (request, reply) => page('index.html')(request, reply));
  app.get('/index.html', (request, reply) => page('index.html')(request, reply));
  app.get('/search.html', (request, reply) => page('search.html')(request, reply));
  app.get('/teams/*', (request, reply) => page(`teams/${request.params['*']}`)(request, reply));
  app.get('/entities/*', (request, reply) => page(`entities/${request.params['*']}`)(request, reply));

  app.get(`/${PORTAL_SEARCH_DATA}`, async (request, reply) => {
    const view = hub.views.viewFor(hub.viewer(request));
    reply.header('cache-control', 'private, no-cache');
    return reply.type('text/javascript; charset=utf-8').send(view.searchScript());
  });

  app.get('/_redocs/:name', async (request, reply) => {
    const body = ASSETS.get(request.params.name);
    if (!body) throw notFound();
    reply.header('cache-control', 'public, max-age=300');
    return reply.type(typeOf(request.params.name)).send(body);
  });

  app.get('/_hub/portal-chat.js', async (_request, reply) => reply.type('text/javascript; charset=utf-8').header('cache-control', 'no-cache').send(PORTAL_CHAT_JS));
}
