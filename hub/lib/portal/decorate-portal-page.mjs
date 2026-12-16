// The collection portal pages come from the skill's renderer unchanged; the hub adds what only a
// server knows: who is signed in (sign-in / tokens / admin links) and a cross-book Ask AI panel
// whose tools run through /api/query. Everything added is escaped or static markup, and the CSP
// allows exactly the inline scripts the renderer emitted (by sha256), nothing else inline.

import { createHash } from 'node:crypto';
import { isAdmin } from '../access/decide-book-access.mjs';
import { escapeHtml } from '../http/render-minimal-hub-page.mjs';

/** Scripts added to every portal page, after the portal's own. */
export const PORTAL_CHAT_SCRIPTS = ['/_hub/host.js', '/_redocs/redocs-chat-stream.js', '/_redocs/redocs-chat-agent.js', '/_redocs/markdown-it.min.js', '/_hub/portal-chat.js'];

const CHAT_PANEL = `<aside id="rd-chat" class="rd-chat" aria-labelledby="rd-chat-title" hidden>
  <div class="rd-chat__head">
    <h2 id="rd-chat-title" class="rd-chat__title">Ask all books</h2>
    <button type="button" class="rd-chat__new">New chat</button>
    <button type="button" class="rd-chat__close" aria-label="Close chat">×</button>
  </div>
  <details class="rd-chat__settings">
    <summary>Model settings</summary>
    <p class="rd-chat__org-note rd-muted"></p>
    <label class="rd-chat__check rd-chat__own"><input name="own-key" type="checkbox"> Use my own key instead</label>
    <div class="rd-chat__own-fields">
      <label>Provider <select name="provider"><option value="anthropic">Anthropic (your API key)</option><option value="openai-compatible">OpenAI-compatible (vLLM, Ollama, gateway)</option></select></label>
      <label>Endpoint <input name="endpoint" type="url" autocomplete="off" spellcheck="false"></label>
      <label>API key <input name="key" type="password" autocomplete="off" spellcheck="false"></label>
    </div>
    <label>Model <input name="model" type="text" autocomplete="off" spellcheck="false"></label>
  </details>
  <div class="rd-chat__log" role="log" aria-live="polite" aria-label="Conversation"></div>
  <div class="rd-chat__status" role="status" aria-live="polite" hidden><span class="rd-chat__status-text"></span></div>
  <form class="rd-chat__form">
    <label class="rd-visually-hidden" for="rd-chat-input">Your question</label>
    <textarea id="rd-chat-input" rows="3" placeholder="Ask across every book you can read… (Enter to send)"></textarea>
    <div class="rd-chat__actions"><button type="submit" class="rd-chat__send">Send</button><button type="button" class="rd-chat__stop" hidden>Stop</button></div>
  </form>
  <p class="rd-chat__privacy rd-muted"></p>
</aside>`;

/** Header links for the viewer: sign in, or email + tokens (+ admin) + sign out. */
function userNav(hub, viewer) {
  if (hub.config.auth.mode === 'none') return '<span class="rd-muted rd-hub-user">Open access</span>';
  if (!viewer) return '<a class="rd-hub-user" href="/auth/login?next=%2F">Sign in</a>';
  const admin = isAdmin(viewer, hub.accessContext()) ? ' · <a href="/admin">Admin</a>' : '';
  return `<span class="rd-hub-user">${escapeHtml(viewer.email)} · <a href="/me/tokens">My tokens</a>${admin} · <a href="/auth/logout">Sign out</a></span>`;
}

/** Content-Security-Policy for a portal page: its own inline scripts by hash, any LLM endpoint. */
export function portalCsp(html) {
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
  return [
    "default-src 'self'",
    `script-src 'self'${hashes.length ? ` ${[...new Set(hashes)].join(' ')}` : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    // The Ask AI panel may call the reader's own LLM endpoint (own key), which can be any host.
    'connect-src *',
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

/**
 * Add the viewer's navigation and the Ask AI panel to a rendered portal page.
 * @param {string} html page from renderCollectionPortal
 * @param {{hub: object, viewer: object|null, view: object}} context
 */
export function decoratePortalPage(html, { hub, viewer, view }) {
  const toggle = '<button class="rd-chat-toggle" type="button" aria-controls="rd-chat" aria-expanded="false" hidden>✦ Ask AI</button>';
  const books = Object.fromEntries(view.catalog.books.map((b) => [b.id, { title: b.title, url: view.linkFor(b.id, 'latest'), milestone: b.currentMilestone }]));
  const data = JSON.stringify({ title: view.title, books }).replace(/</g, '\\u003c');
  const tail = `${CHAT_PANEL}
<script type="application/json" id="rd-hub-portal">${data}</script>
${PORTAL_CHAT_SCRIPTS.map((src) => `<script src="${src}"></script>`).join('\n')}
</body>`;
  return html.replace('</header>', `  ${userNav(hub, viewer)}\n  ${toggle}\n</header>`).replace(/<\/body>\s*<\/html>\s*$/, `${tail}\n</html>\n`);
}
