// Assemble the hub: config holder, SQLite, file store, identity verifiers and Fastify routes.
// One process, one data dir. Everything a route needs travels on the `hub` context object, which
// later surfaces (portal, search, MCP, LLM proxy) receive the same way.

import fastifyCookie from '@fastify/cookie';
import Fastify from 'fastify';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { canRead } from '../access/decide-book-access.mjs';
import { createEntraLogin } from '../auth/entra-oidc-login.mjs';
import { ADMIN_TOKEN_ENV, resolveViewer } from '../auth/resolve-request-identity.mjs';
import { createCiTokenVerifier } from '../ci-identity/verify-ci-oidc-token.mjs';
import { loadHubConfig } from '../config/load-hub-config.mjs';
import { createConfigHolder } from '../config/watch-hub-config.mjs';
import { createBookCatalog } from '../db/book-catalog-repository.mjs';
import { openHubDatabase } from '../db/open-sqlite-database.mjs';
import { createSessionAndTokenStore } from '../db/session-and-token-store.mjs';
import { registerHostDefaults } from '../llm/host-defaults-script.mjs';
import { resolveLlmConfig } from '../llm/llm-proxy-config.mjs';
import { registerLlmProxyRoutes } from '../llm/routes-llm-proxy.mjs';
import { scheduleHubMaintenance } from '../maintenance/schedule-hub-maintenance.mjs';
import { registerMcpRoutes } from '../mcp/routes-mcp-streamable-http.mjs';
import { createBookVersionIndexCache } from '../portal/book-version-index-cache.mjs';
import { createCollectionReaderViews } from '../portal/collection-reader-view.mjs';
import { registerCollectionPortalRoutes } from '../portal/routes-collection-portal.mjs';
import { registerQueryAndSearchRoutes } from '../query/routes-query-and-search-api.mjs';
import { createBookFileStore } from '../storage/book-file-store.mjs';
import { HubHttpError } from './hub-http-error.mjs';
import { registerAdminRoutes } from './routes-admin-api.mjs';
import { registerAdminPageRoutes } from './routes-admin-page.mjs';
import { registerAuthRoutes } from './routes-auth-entra-login.mjs';
import { registerBookServingRoutes } from './routes-book-serving.mjs';
import { registerHomeAndTokenRoutes } from './routes-home-and-personal-tokens.mjs';
import { registerPublishRoutes } from './routes-publish-api.mjs';
import { setBaseSecurityHeaders } from './security-headers.mjs';

const SESSION_PURGE_MS = 60 * 60 * 1000;
/** Paths the books origin (booksHost) serves besides /b/*: sign-in, health, chat host defaults and the LLM proxy. */
const BOOKS_HOST_PATHS = ['/b/', '/auth/', '/api/llm/'];
const BOOKS_HOST_FILES = ['/healthz', '/_hub/host.js'];

/** Startup warnings an operator must see in the log. */
function startupWarnings(config, env) {
  const out = [];
  if (config.auth.mode === 'none') {
    out.push('auth.mode is "none": nobody signs in; every visitor can read public and org books, restricted books are not served');
    if (!env[ADMIN_TOKEN_ENV]) out.push(`${ADMIN_TOKEN_ENV} is not set: the admin API is disabled`);
  } else if (!env[config.auth.entra.clientSecretEnv]) {
    out.push(`${config.auth.entra.clientSecretEnv} is not set: sign-in will fail until it is`);
  }
  if (config.autoRegister) {
    for (const issuer of config.ci.trustedIssuers.filter((i) => !i.namespaces.length)) {
      out.push(`autoRegister is on and ${issuer.issuer} has no namespaces: any repository it signs for can register a new book id`);
    }
  }
  if (new URL(config.publicUrl).protocol === 'http:') out.push('publicUrl is http: session cookies are sent without the Secure flag');
  return out;
}

/**
 * @param {{configFile?: string, config?: import('../config/load-hub-config.mjs').HubConfig, dataDir?: string,
 *   logger?: boolean|object, env?: NodeJS.ProcessEnv, watchConfig?: boolean, resolveJwks?: Function,
 *   maintenance?: boolean}} options maintenance: run the retention/backup timers (default true)
 *   Pass `configFile` (production) or an already normalized `config` (tests).
 * @returns {Promise<{app: import('fastify').FastifyInstance, hub: object}>}
 */
export async function createHubServer({ configFile, config: given, dataDir, logger = true, env = process.env, watchConfig = true, resolveJwks, maintenance = true } = {}) {
  const overrides = dataDir ? { dataDir } : {};
  const initial = given || loadHubConfig(configFile, overrides);
  const llm = resolveLlmConfig(initial.llm, env);
  const app = Fastify({ logger, trustProxy: initial.trustProxy ?? false, bodyLimit: 1024 * 1024, routerOptions: { maxParamLength: 300 }, return503OnClosing: true });
  const holder = createConfigHolder(initial, { log: app.log, watchFile: watchConfig && Boolean(initial.file), overrides });
  const { db, applied, backup } = openHubDatabase(initial.dataDir);
  if (applied.length) app.log.info({ applied, backup }, 'database migrated');
  const files = createBookFileStore(initial.dataDir);
  files.clearStaging();

  const hub = {
    get config() { return holder.current; },
    configHolder: holder,
    db,
    catalog: createBookCatalog(db),
    store: createSessionAndTokenStore(db),
    files,
    env,
    log: app.log,
    events: new EventEmitter(),
    /** Functions (html, {request, book, viewer}) => html applied to served book HTML, e.g. host.js injection. */
    htmlTransforms: [],
    entra: initial.auth.mode === 'entra' ? createEntraLogin({ entra: initial.auth.entra, env }) : null,
    /** Shared LLM proxy settings (lib/llm/llm-proxy-config.mjs), or null when the proxy is off. */
    llm: llm.config,
    verifyCiToken: createCiTokenVerifier({ getConfig: () => holder.current, resolveJwks }),
    accessContext() {
      const { auth, admins, teams } = holder.current;
      return { mode: auth.mode, admins, teams };
    },
    viewer: (request) => resolveViewer(request, hub),
    canRead: (viewer, book) => canRead(viewer, book, hub.accessContext()),
    /** Origin the browser is on: booksHost when the Host header names it, else publicUrl. */
    originFor(request) {
      const { booksHost, publicUrl } = holder.current;
      return booksHost && request.host === new URL(booksHost).host ? booksHost : publicUrl;
    },
    isBooksHostRequest(request) {
      return hub.originFor(request) !== holder.current.publicUrl;
    },
  };

  hub.indexes = createBookVersionIndexCache(hub);
  hub.views = createCollectionReaderViews(hub);

  for (const warning of [...startupWarnings(initial, env), ...(llm.warning ? [llm.warning] : [])]) app.log.warn(warning);

  await app.register(fastifyCookie, { secret: env.REDOCS_HUB_COOKIE_SECRET || randomBytes(32).toString('hex') });
  // Bundle uploads are streamed by the route itself (size-limited), never buffered by Fastify.
  app.addContentTypeParser(['application/zip', 'application/octet-stream'], (_request, payload, done) => done(null, payload));

  app.addHook('onRequest', async (request, reply) => {
    setBaseSecurityHeaders(reply);
    const { booksHost } = holder.current;
    if (!booksHost) return;
    const path = request.url.split('?')[0];
    if (hub.isBooksHostRequest(request)) {
      // The books origin serves books (and its own sign-in) only; nothing that changes hub state.
      if (!BOOKS_HOST_PATHS.some((p) => path.startsWith(p)) && !BOOKS_HOST_FILES.includes(path)) throw new HubHttpError(404, 'ERR_NOT_FOUND', 'Not found');
    } else if (path.startsWith('/b/')) {
      return reply.redirect(`${booksHost}${request.url}`, 302);
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HubHttpError) return reply.status(error.status).send({ error: error.message, code: error.code });
    if (error.statusCode && error.statusCode < 500) return reply.status(error.statusCode).send({ error: error.message, code: error.code || 'ERR_BAD_REQUEST' });
    request.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send({ error: 'Internal error', code: 'ERR_INTERNAL' });
  });
  app.setNotFoundHandler((_request, reply) => reply.status(404).send({ error: 'Not found', code: 'ERR_NOT_FOUND' }));

  registerPublishRoutes(app, hub);
  registerAdminRoutes(app, hub);
  registerAuthRoutes(app, hub);
  registerBookServingRoutes(app, hub);
  registerHomeAndTokenRoutes(app, hub);
  registerCollectionPortalRoutes(app, hub);
  registerQueryAndSearchRoutes(app, hub);
  registerMcpRoutes(app, hub);
  registerAdminPageRoutes(app, hub);
  registerLlmProxyRoutes(app, hub);
  registerHostDefaults(app, hub);

  const purge = setInterval(() => hub.store.purgeExpiredSessions(), SESSION_PURGE_MS);
  purge.unref();
  const stopMaintenance = maintenance ? scheduleHubMaintenance(hub) : () => {};
  app.addHook('onClose', async () => {
    clearInterval(purge);
    stopMaintenance();
    holder.close();
    db.close();
  });
  return { app, hub };
}
