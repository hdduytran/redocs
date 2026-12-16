// Shared LLM proxy and chat host defaults: /_hub/host.js per viewer, exactly one host script
// injected into book HTML (with a distinct ETag) only when the proxy is configured, the model
// allowlist, the hub key never reaching the browser, streaming passthrough, per-user and per-IP
// daily token quotas (429), and no proxy at all without an `llm` block or key.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { MAX_IN_FLIGHT_PER_SUBJECT } from '../lib/llm/routes-llm-proxy.mjs';
import { startFakeLlmUpstream } from './helpers/start-fake-llm-upstream.mjs';
import { startFakeOidcIssuer } from './helpers/start-fake-oidc-issuer.mjs';
import { publishBook, signIn } from './helpers/publish-and-sign-in.mjs';
import { startTestHub } from './helpers/start-test-hub.mjs';

const KEY = 'sk-hub-secret-for-tests';
const PAGE = '/b/handbook/latest/v1/vision/why.html';
let entra;
let ci;
let upstream;
let hub;
let carol;

const llmConfig = (overrides = {}) => ({ provider: 'anthropic', endpoint: upstream.url, models: ['m-small', 'm-large'], quota: { tokensPerUserPerDay: 300 }, ...overrides });
const ask = (body, headers = {}) => hub.inject({ method: 'POST', url: '/api/llm/v1/messages', headers: { cookie: carol, 'content-type': 'application/json', ...headers }, payload: body });

before(async () => {
  entra = await startFakeOidcIssuer();
  ci = await startFakeOidcIssuer();
  upstream = await startFakeLlmUpstream();
  hub = await startTestHub({
    env: { REDOCS_HUB_ENTRA_CLIENT_SECRET: entra.clientSecret, REDOCS_HUB_LLM_KEY: KEY },
    config: {
      auth: { mode: 'entra', entra: { tenantId: 't', clientId: entra.clientId, authority: entra.issuer } },
      ci: { trustedIssuers: [{ kind: 'github', issuer: ci.issuer }] },
      llm: llmConfig(),
    },
  });
  await publishBook(hub, ci, { id: 'handbook', access: { visibility: 'public' } });
  carol = await signIn(hub, entra, { email: 'carol@acme.com' });
});
after(async () => {
  await hub?.close();
  await upstream?.close();
  await entra?.close();
  await ci?.close();
});

test('host.js: organization chat for signed-in readers, nothing for anonymous readers or read tokens', async () => {
  const anonymous = await hub.inject({ url: '/_hub/host.js' });
  assert.equal(anonymous.body, 'window.REDOCS_HOST={};\n');
  assert.equal(anonymous.headers['cache-control'], 'private, no-store');
  const signedIn = await hub.inject({ url: '/_hub/host.js', headers: { cookie: carol } });
  assert.equal(signedIn.body, 'window.REDOCS_HOST={"chat":{"provider":"anthropic","endpoint":"/api/llm/v1","model":"m-small","auth":"cookie"}};\n');
  assert.doesNotMatch(signedIn.body, new RegExp(KEY));
  const created = await hub.inject({ method: 'POST', url: '/api/tokens', headers: { cookie: carol, 'x-redocs-hub': '1' }, payload: {} });
  const viaToken = await hub.inject({ url: '/_hub/host.js', headers: { authorization: `Bearer ${created.json().token}` } });
  assert.equal(viaToken.body, 'window.REDOCS_HOST={};\n');
});

test('book HTML: exactly one host script, before the chat scripts; ETag marks the transform; other files untouched', async () => {
  const page = await hub.inject({ url: PAGE });
  assert.equal(page.statusCode, 200);
  const tag = '<script src="/_hub/host.js"></script>';
  assert.equal(page.body.split(tag).length - 1, 1);
  assert.ok(page.body.indexOf(tag) < page.body.indexOf('id="rd-chat-config"'));
  assert.ok(page.body.indexOf(tag) < page.body.indexOf('redocs-chat-agent.js'));
  const stored = readFileSync(path.join(hub.hub.files.versionDir('handbook', hub.hub.catalog.resolveAlias('handbook', 'latest')), 'v1/vision/why.html'), 'utf8');
  assert.equal(page.body.replace(`${tag}\n`, ''), stored, 'nothing else in the page changes');
  assert.match(page.headers.etag, /^"[0-9a-f]{32}-host1"$/);
  assert.equal((await hub.inject({ url: PAGE, headers: { 'if-none-match': page.headers.etag } })).statusCode, 304);
  assert.equal((await hub.inject({ url: PAGE, headers: { 'if-none-match': page.headers.etag.replace('-host1', '') } })).statusCode, 200);
  const script = await hub.inject({ url: '/b/handbook/latest/_redocs/redocs-chat.js' });
  assert.match(script.headers.etag, /^"[0-9a-f]{32}"$/);
});

test('proxy: allowlist, hub key inserted server-side, usage counted, anonymous and cross-site callers refused', async () => {
  assert.equal((await hub.inject({ method: 'POST', url: '/api/llm/v1/messages', payload: { messages: [] } })).statusCode, 403);
  const wrongModel = await ask({ model: 'gpt-9', messages: [] });
  assert.equal(wrongModel.statusCode, 400);
  assert.equal(wrongModel.json().code, 'ERR_LLM_MODEL');
  assert.equal((await ask({ messages: [] }, { 'sec-fetch-site': 'cross-site' })).statusCode, 403);
  assert.equal((await hub.inject({ method: 'POST', url: '/api/llm/v1/chat/completions', headers: { cookie: carol }, payload: {} })).statusCode, 404, 'only the configured provider route exists');

  const answer = await ask({ max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(answer.statusCode, 200, answer.body);
  assert.equal(answer.json().content[0].text, 'Hello from upstream');
  const forwarded = upstream.requests.at(-1);
  assert.equal(forwarded.path, '/v1/messages');
  assert.equal(forwarded.headers['x-api-key'], KEY);
  assert.equal(forwarded.headers['anthropic-version'], '2023-06-01');
  assert.equal(forwarded.headers.cookie, undefined, 'the reader\'s cookie never reaches the provider');
  assert.equal(forwarded.body.model, 'm-small', 'default model filled in');
  assert.equal(hub.hub.llmQuota.used('carol@acme.com'), 120);

  const models = await hub.inject({ url: '/api/llm/v1/models', headers: { cookie: carol } });
  assert.deepEqual(models.json().data.map((m) => m.id), ['m-small', 'm-large']);
  assert.equal((await hub.inject({ url: '/api/llm/v1/models' })).statusCode, 403);
});

test('proxy: streaming passes the provider events through and counts their usage; quota ends in 429', async () => {
  const streamed = await ask({ model: 'm-large', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(streamed.statusCode, 200);
  assert.match(streamed.headers['content-type'], /text\/event-stream/);
  assert.match(streamed.body, /event: message_start/);
  assert.match(streamed.body, /"text":"Hello "[\s\S]*"text":"stream"/);
  assert.equal(hub.hub.llmQuota.used('carol@acme.com'), 240);
  assert.equal((await ask({ messages: [] })).statusCode, 200, 'under the limit before this call');
  const blocked = await ask({ messages: [] });
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.json().code, 'ERR_LLM_QUOTA');
  assert.match(blocked.json().error, /Daily AI quota reached \(300 tokens\).*own key/);
  assert.ok(Number(blocked.headers['retry-after']) > 0);
  const rows = hub.hub.db.prepare('SELECT * FROM llm_usage').all();
  assert.deepEqual(Object.keys(rows[0]).sort(), ['day', 'tokens', 'user'], 'only counts are stored, no prompts');
});

test('proxy: an upstream that rejects the hub key is a 502, not a reader auth error', async () => {
  hub.hub.db.prepare('DELETE FROM llm_usage').run();
  upstream.state.status = 401;
  try {
    const failed = await ask({ messages: [] });
    assert.equal(failed.statusCode, 502);
    assert.equal(failed.json().code, 'ERR_LLM_UPSTREAM');
  } finally {
    upstream.state.status = 200;
  }
});

test('openai-compatible + anonymous enabled (mode none): host.js for everyone, usage included, quota per IP', async () => {
  const open = await startTestHub({
    env: { AZURE_KEY: KEY },
    config: {
      auth: { mode: 'none' },
      ci: { trustedIssuers: [{ kind: 'github', issuer: ci.issuer }] },
      llm: llmConfig({ provider: 'openai-compatible', endpoint: `${upstream.url}/chat/completions`, apiKeyEnv: 'AZURE_KEY', apiKeyHeader: 'api-key', defaultModel: 'm-large', anonymous: { enabled: true, tokensPerIpPerDay: 1000 } }),
    },
  });
  try {
    assert.match((await open.inject({ url: '/_hub/host.js' })).body, /"provider":"openai-compatible".*"model":"m-large".*"auth":"cookie"/);
    const streamed = await open.inject({ method: 'POST', url: '/api/llm/v1/chat/completions', payload: { stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(streamed.statusCode, 200);
    assert.match(streamed.body, /data: \[DONE\]/);
    const forwarded = upstream.requests.at(-1);
    assert.equal(forwarded.path, '/v1/chat/completions');
    assert.equal(forwarded.headers['api-key'], KEY);
    assert.equal(forwarded.headers.authorization, undefined);
    assert.deepEqual(forwarded.body.stream_options, { include_usage: true });
    assert.equal(open.hub.llmQuota.used('ip:127.0.0.1'), 120);
  } finally {
    await open.close();
  }
});

test('anonymous quota: X-Forwarded-For is ignored unless trustProxy names the proxy', async () => {
  const llm = llmConfig({ anonymous: { enabled: true, tokensPerIpPerDay: 1000 } });
  const spoofed = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' };
  const direct = await startTestHub({ env: { REDOCS_HUB_LLM_KEY: KEY }, config: { auth: { mode: 'none' }, llm } });
  try {
    const answer = await direct.inject({ method: 'POST', url: '/api/llm/v1/messages', headers: spoofed, payload: { messages: [] } });
    assert.equal(answer.statusCode, 200);
    assert.equal(direct.hub.llmQuota.used('ip:127.0.0.1'), 120, 'charged to the TCP peer');
    assert.equal(direct.hub.llmQuota.used('ip:203.0.113.9'), 0, 'a client cannot pick its own quota bucket');
  } finally {
    await direct.close();
  }
  const proxied = await startTestHub({ env: { REDOCS_HUB_LLM_KEY: KEY }, config: { auth: { mode: 'none' }, trustProxy: ['127.0.0.1'], llm } });
  try {
    await proxied.inject({ method: 'POST', url: '/api/llm/v1/messages', headers: spoofed, payload: { messages: [] } });
    assert.equal(proxied.hub.llmQuota.used('ip:203.0.113.9'), 120, 'behind a trusted proxy the forwarded client IP counts');
  } finally {
    await proxied.close();
  }
});

test('quota: parallel requests cannot all pass the check; at most a few are in flight per reader', async () => {
  const open = await startTestHub({ env: { REDOCS_HUB_LLM_KEY: KEY }, config: { auth: { mode: 'none' }, llm: llmConfig({ anonymous: { enabled: true, tokensPerIpPerDay: 5000 } }) } });
  try {
    for (let i = 0; i < MAX_IN_FLIGHT_PER_SUBJECT + 2; i += 1) {
      const streamed = await open.inject({ method: 'POST', url: '/api/llm/v1/messages', payload: { stream: true, messages: [] } });
      assert.equal(streamed.statusCode, 200, `sequential streamed request ${i} (slots are released when a stream ends)`);
    }
    upstream.state.delayMs = 150;
    const before = upstream.requests.length;
    const answers = await Promise.all(Array.from({ length: 8 }, () => open.inject({ method: 'POST', url: '/api/llm/v1/messages', payload: { messages: [] } })));
    const codes = answers.map((a) => a.statusCode);
    assert.equal(codes.filter((c) => c === 200).length, MAX_IN_FLIGHT_PER_SUBJECT, codes.join(','));
    assert.ok(answers.filter((a) => a.statusCode === 429).every((a) => a.json().code === 'ERR_LLM_BUSY'));
    assert.equal(upstream.requests.length - before, MAX_IN_FLIGHT_PER_SUBJECT, 'refused requests never reach the provider');
    upstream.state.delayMs = 0;
    const after = await open.inject({ method: 'POST', url: '/api/llm/v1/messages', payload: { messages: [] } });
    assert.equal(after.statusCode, 200, 'slots are released once the answers are sent');
  } finally {
    upstream.state.delayMs = 0;
    await open.close();
  }
});

test('no llm block, or no key in the environment: no proxy, and book pages are served exactly as stored', async () => {
  for (const setup of [{ config: {} }, { config: { llm: llmConfig() } }]) {
    const plain = await startTestHub({ config: { auth: { mode: 'none' }, ci: { trustedIssuers: [{ kind: 'github', issuer: ci.issuer }] }, ...setup.config } });
    try {
      await publishBook(plain, ci, { id: 'handbook', access: { visibility: 'public' } });
      const page = await plain.inject({ url: PAGE });
      const stored = readFileSync(path.join(plain.hub.files.versionDir('handbook', plain.hub.catalog.resolveAlias('handbook', 'latest')), 'v1/vision/why.html'), 'utf8');
      assert.equal(page.body, stored);
      assert.doesNotMatch(page.body, /_hub\/host\.js/);
      assert.match(page.headers.etag, /^"[0-9a-f]{32}"$/);
      assert.equal((await plain.inject({ url: '/_hub/host.js' })).body, 'window.REDOCS_HOST={};\n');
      assert.equal((await plain.inject({ url: '/api/llm/v1/models' })).statusCode, 404);
    } finally {
      await plain.close();
    }
  }
});

test('a malformed llm block stops the hub at startup', async () => {
  await assert.rejects(startTestHub({ config: { auth: { mode: 'none' }, llm: { provider: 'anthropic', endpoint: upstream.url, models: ['a'], defaultModel: 'b' } } }), /llm.defaultModel must be one of llm.models/);
  await assert.rejects(startTestHub({ config: { auth: { mode: 'none' }, llm: { provider: 'bedrock', endpoint: upstream.url, models: ['a'] } } }), /llm is invalid/);
});
