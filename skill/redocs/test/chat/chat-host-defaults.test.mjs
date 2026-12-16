// Chat host defaults (window.REDOCS_HOST.chat, set by a ReDocs hub's /_hub/host.js): settings
// precedence reader > host > book.json > defaults, cookie auth to a same-origin proxy with no key,
// a switch back to the reader's own key (which never goes through the host), remote tools for a
// hub portal, and no change at all when no host is present.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import '../../assets/theme/redocs-chat-stream.js';
import '../../assets/theme/redocs-chat-agent.js';
import { checkFilePages, findChrome } from '../../lib/chrome-cdp-file-protocol-check.mjs';
import { buildBook } from '../../lib/command-build-book-site.mjs';
import { agentIndexFor } from '../../lib/query-book-index.mjs';
import { editJson, richBook } from '../helpers/make-temp-book.mjs';

const Agent = globalThis.RedocsChatAgent;
const HOST = { provider: 'openai-compatible', endpoint: '/api/llm/v1', model: 'org-model', auth: 'cookie' };

function recordingFetch(replies) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    return { ok: true, status: 200, statusText: 'OK', headers: { get: () => 'application/json' }, text: async () => JSON.stringify(reply) };
  };
  return { calls, fetchImpl };
}

test('settings with a host: host proxy unless the reader picks their own key; no host = unchanged', () => {
  const book = { provider: 'anthropic', model: 'book-model', maxToolRounds: 3 };
  const fromHost = Agent.resolveSettings(book, {}, HOST);
  assert.deepEqual(fromHost, { provider: 'openai-compatible', endpoint: '/api/llm/v1/chat/completions', model: 'org-model', maxToolRounds: 3, maxTokens: 2048, stream: true, auth: 'cookie' });
  assert.equal(Agent.resolveSettings(book, { model: 'reader-pick', stream: false }, HOST).model, 'reader-pick');
  assert.equal(Agent.resolveSettings(book, { stream: false }, HOST).stream, false);
  const own = Agent.resolveSettings(book, { ownKey: true }, HOST);
  assert.deepEqual(own, Agent.resolveSettings(book, {}), 'own key: the host is ignored entirely');
  assert.equal('auth' in own, false);
  assert.deepEqual(Agent.resolveSettings(book, {}, undefined), Agent.resolveSettings(book, {}));
  assert.deepEqual(Agent.resolveSettings(book, {}, { provider: 'nope', endpoint: '/x' }), Agent.resolveSettings(book, {}), 'an unusable host is ignored');
});

test('cookie auth: same-origin credentials and no key header; reader key mode sends no credentials', async () => {
  const dir = await richBook();
  const index = agentIndexFor(dir, 'v2');
  const answer = { choices: [{ message: { role: 'assistant', content: 'OK' } }] };
  const org = recordingFetch([answer]);
  await Agent.runTurn({ index, settings: Agent.resolveSettings({}, {}, HOST), apiKey: 'sk-should-not-leak', question: 'Q?', fetchImpl: org.fetchImpl });
  assert.equal(org.calls[0].url, '/api/llm/v1/chat/completions');
  assert.equal(org.calls[0].init.credentials, 'same-origin');
  assert.equal(org.calls[0].init.headers.authorization, undefined);
  assert.equal(org.calls[0].body.model, 'org-model');

  const own = recordingFetch([answer]);
  await Agent.runTurn({ index, settings: Agent.resolveSettings({ provider: 'openai-compatible' }, { ownKey: true, endpoint: 'http://gpu:8000' }, HOST), apiKey: 'sk-own', question: 'Q?', fetchImpl: own.fetchImpl });
  assert.equal(own.calls[0].url, 'http://gpu:8000/v1/chat/completions');
  assert.equal(own.calls[0].init.headers.authorization, 'Bearer sk-own');
  assert.equal('credentials' in own.calls[0].init, false, 'requests without a host are built exactly as before');

  const models = recordingFetch([{ data: [{ id: 'org-model' }] }]);
  assert.deepEqual(await Agent.listModels({ settings: Agent.resolveSettings({}, {}, HOST), fetchImpl: models.fetchImpl }), [{ id: 'org-model', label: 'org-model' }]);
  assert.equal(models.calls[0].url, '/api/llm/v1/models');
  assert.equal(models.calls[0].init.credentials, 'same-origin');
});

test('remote tools: a hub portal runs the loop with its own tools and system prompt, no book index', async () => {
  const llm = recordingFetch([
    { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'collection_search', arguments: '{"query":"billing"}' } }] } }] },
    { choices: [{ message: { role: 'assistant', content: 'See book:pay/page:vision/why#goals.' } }] },
  ]);
  const seen = [];
  const tools = {
    specs: [{ name: 'collection_search', description: 'search', input_schema: { type: 'object', properties: { query: { type: 'string' } } } }],
    call: async (name, input) => { seen.push([name, input]); return { ok: true, results: [] }; },
    system: 'Hub system prompt',
  };
  const result = await Agent.runTurn({ settings: Agent.resolveSettings({}, {}, HOST), question: 'Billing?', fetchImpl: llm.fetchImpl, tools });
  assert.deepEqual(seen, [['collection_search', { query: 'billing' }]]);
  assert.equal(llm.calls[0].body.messages[0].content, 'Hub system prompt');
  assert.deepEqual(llm.calls[0].body.tools.map((t) => t.function.name), ['collection_search']);
  assert.match(result.answer, /book:pay/);
  assert.equal(result.citations.invalid, 0);
});

const chrome = findChrome();

test('reader over file:// with a host: no key asked, org proxy used; switching to own key goes to the reader endpoint', { skip: !chrome && 'Chrome not installed' }, async () => {
  const dir = await richBook();
  editJson(path.join(dir, 'book.json'), (c) => { c.chat = { enabled: true }; });
  buildBook({ book: dir });
  const page = path.join(dir, 'dist/v1/services/overview.html');
  const html = readFileSync(page, 'utf8');
  // What a hub's /_hub/host.js does, inlined because the page is opened from disk here.
  writeFileSync(page, html.replace('<script type="application/json" id="rd-chat-config">', `<script>window.REDOCS_HOST={chat:${JSON.stringify(HOST)}};</script>\n<script type="application/json" id="rd-chat-config">`));
  const evaluate = `(async () => {
    const calls = [];
    window.fetch = async (url, init) => {
      calls.push({ url: String(url), credentials: init.credentials || null, auth: (init.headers || {}).authorization || null, model: init.body ? JSON.parse(init.body).model : null });
      const body = /models/.test(url) ? { data: [{ id: 'm-own' }] } : { choices: [{ message: { role: 'assistant', content: 'OK (page:services/overview#retry-policy)' } }] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const $ = (s) => document.querySelector(s);
    const wait = async (fn) => { for (let i = 0; i < 80 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 25)); return fn(); };
    $('.rd-chat-toggle').click();
    const org = { settingsOpen: $('.rd-chat__settings').open, note: $('.rd-chat__org-note').textContent, keyHidden: $('[name="key"]').closest('label').style.display === 'none', privacy: $('.rd-chat__privacy').textContent };
    $('#rd-chat-input').value = 'Retry?';
    $('.rd-chat__form').requestSubmit();
    await wait(() => $('.rd-chat__msg--assistant'));
    const own = $('[name="own-key"]');
    own.checked = true;
    own.dispatchEvent(new Event('change'));
    const ownVisible = $('[name="key"]').closest('label').style.display !== 'none';
    $('[name="provider"]').value = 'openai-compatible';
    $('[name="provider"]').dispatchEvent(new Event('change'));
    $('[name="endpoint"]').value = 'http://gpu:8000';
    $('[name="endpoint"]').dispatchEvent(new Event('change'));
    $('[name="key"]').value = 'sk-own';
    $('[name="key"]').dispatchEvent(new Event('change'));
    await wait(() => calls.some((c) => /gpu:8000\\/v1\\/models/.test(c.url)));
    $('#rd-chat-input').value = 'Again?';
    $('.rd-chat__form').requestSubmit();
    await wait(() => document.querySelectorAll('.rd-chat__msg--assistant').length === 2);
    return { org, ownVisible, calls, saved: JSON.parse(localStorage.getItem('redocs-chat-settings')).ownKey };
  })()`;
  const report = await checkFilePages([page], { evaluate, settleMs: 100 });
  const [r] = report.pages;
  assert.deepEqual(r.consoleErrors, []);
  assert.equal(r.error, undefined);
  const v = r.value;
  assert.equal(v.org.settingsOpen, false, 'no key needed, so settings stay closed');
  assert.match(v.org.note, /organization's key/);
  assert.equal(v.org.keyHidden, true);
  assert.match(v.org.privacy, /through this hub/);
  assert.deepEqual(v.calls[0], { url: '/api/llm/v1/chat/completions', credentials: 'same-origin', auth: null, model: 'org-model' });
  assert.equal(v.ownVisible, true);
  const last = v.calls.at(-1);
  assert.deepEqual(last, { url: 'http://gpu:8000/v1/chat/completions', credentials: null, auth: 'Bearer sk-own', model: last.model });
  assert.ok(v.calls.filter((c) => /gpu:8000/.test(c.url)).every((c) => c.credentials === null), 'own key never carries hub credentials');
  assert.equal(v.saved, true);
});
