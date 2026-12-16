// Chat host defaults for books served by the hub:
//   GET /_hub/host.js -> window.REDOCS_HOST = { chat: { provider, endpoint: "/api/llm/v1", model, auth: "cookie" } }
//   when the shared proxy is available to this viewer, else window.REDOCS_HOST = {}.
// When the proxy is configured, book HTML gets exactly one <script src="/_hub/host.js"> before the
// chat scripts (nothing else in the page changes). With no `llm` block nothing is injected, so
// book pages are served byte for byte as built.

import { llmAvailableTo } from './routes-llm-proxy.mjs';

export const HOST_SCRIPT_PATH = '/_hub/host.js';
const HOST_TAG = `<script src="${HOST_SCRIPT_PATH}"></script>`;
const CHAT_CONFIG = '<script type="application/json" id="rd-chat-config">';

/** The script body for a viewer. */
export function hostScript(hub, viewer) {
  if (!llmAvailableTo(hub, viewer)) return 'window.REDOCS_HOST={};\n';
  const { provider, defaultModel } = hub.llm;
  return `window.REDOCS_HOST=${JSON.stringify({ chat: { provider, endpoint: '/api/llm/v1', model: defaultModel, auth: 'cookie' } })};\n`;
}

/**
 * Insert the host script before the chat configuration (which precedes every chat script).
 * Pages without the chat panel, or that already reference it, are returned unchanged.
 */
export function injectHostScript(html) {
  if (html.includes(HOST_TAG)) return html;
  const at = html.indexOf(CHAT_CONFIG);
  return at < 0 ? html : `${html.slice(0, at)}${HOST_TAG}\n${html.slice(at)}`;
}

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer
 */
export function registerHostDefaults(app, hub) {
  app.get(HOST_SCRIPT_PATH, async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    return reply.type('text/javascript; charset=utf-8').send(hostScript(hub, hub.viewer(request)));
  });
  if (!hub.llm) return;
  const transform = (html) => injectHostScript(html);
  // Served HTML differs from the stored file, so the ETag must too (see routes-book-serving).
  transform.etagKey = 'host1';
  hub.htmlTransforms.push(transform);
}
