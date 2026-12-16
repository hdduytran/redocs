// Shared LLM proxy for Ask AI, so readers need no key of their own:
//   POST /api/llm/v1/messages          (provider anthropic)
//   POST /api/llm/v1/chat/completions  (provider openai-compatible, incl. Azure OpenAI)
//   GET  /api/llm/v1/models            the allowlist, in the shape both chat clients read
// Auth: the reader's session cookie (personal read tokens are not accepted), or anonymous when
// llm.anonymous.enabled (quota per IP). The hub inserts its key, enforces the model allowlist and
// a daily token quota (429 when used up), and streams the provider's answer through unchanged.
// Prompts and answers are never logged or stored; only token counts are.

import { Readable, Transform } from 'node:stream';
import '../../../skill/redocs/assets/theme/redocs-chat-stream.js';
import { HubHttpError, notFound } from '../http/hub-http-error.mjs';
import { createLlmUsageQuota } from './llm-usage-quota.mjs';

const UPSTREAM_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * Requests one subject may have open at once. The quota is checked before a request and charged
 * after it, so without a cap N parallel requests all pass the check and spend N answers' worth
 * beyond the limit. Ask AI sends one request at a time; a few allow a second tab.
 */
export const MAX_IN_FLIGHT_PER_SUBJECT = 3;
const PATHS = { anthropic: '/messages', 'openai-compatible': '/chat/completions' };
const { createSseParser } = globalThis.RedocsChatStream;

/** Seconds until the quota resets (next UTC midnight). */
const secondsToUtcMidnight = () => {
  const now = new Date();
  return Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000);
};

/** Tokens reported in one parsed response object or SSE event (0 when none). */
function usageTokens(provider, json, state) {
  if (!json || typeof json !== 'object') return;
  if (provider === 'anthropic') {
    const start = json.type === 'message_start' ? json.message?.usage : null;
    const usage = start || json.usage;
    if (!usage) return;
    const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
    if (input) state.input = input;
    if (usage.output_tokens) state.output = usage.output_tokens; // cumulative in message_delta
    return;
  }
  if (json.usage) {
    state.input = json.usage.prompt_tokens || state.input;
    state.output = json.usage.completion_tokens || state.output;
  }
}

/** Reported tokens, or a rough estimate (4 bytes per token) when the provider sent no usage. */
const countTokens = (state, requestBytes, responseBytes) => (state.input || state.output ? state.input + state.output : Math.ceil((requestBytes + responseBytes) / 4));

/**
 * Who pays for this request: {subject, limit}, or throws.
 * @throws {HubHttpError} 403 when the caller may not use the proxy
 */
export function llmSubject(hub, request) {
  const llm = hub.llm;
  const viewer = hub.viewer(request);
  if (viewer?.via === 'session') return { subject: viewer.email, limit: llm.tokensPerUserPerDay };
  if (!viewer && llm.anonymous.enabled) return { subject: `ip:${request.ip}`, limit: llm.anonymous.tokensPerIpPerDay };
  throw new HubHttpError(403, 'ERR_LLM_FORBIDDEN', hub.config.auth.mode === 'entra' ? 'Sign in to use your organization\'s model, or use your own key' : 'This hub offers no shared model to anonymous readers; use your own key');
}

/** True when the proxy is available to the request's viewer (drives /_hub/host.js). */
export function llmAvailableTo(hub, viewer) {
  if (!hub.llm) return false;
  return viewer ? viewer.via === 'session' : hub.llm.anonymous.enabled;
}

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {object} hub context from createHubServer (hub.llm = resolved LlmConfig or null)
 */
export function registerLlmProxyRoutes(app, hub) {
  const quota = createLlmUsageQuota(hub.db);
  hub.llmQuota = quota;
  const inFlight = new Map();
  /** Count one open request for `subject`; returns its idempotent release. */
  const acquire = (subject) => {
    const open = inFlight.get(subject) || 0;
    if (open >= MAX_IN_FLIGHT_PER_SUBJECT) throw new HubHttpError(429, 'ERR_LLM_BUSY', `At most ${MAX_IN_FLIGHT_PER_SUBJECT} AI requests at a time; wait for one to finish`);
    inFlight.set(subject, open + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (inFlight.get(subject) || 1) - 1;
      if (left > 0) inFlight.set(subject, left);
      else inFlight.delete(subject);
    };
  };

  app.get('/api/llm/v1/models', async (request, reply) => {
    if (!hub.llm) throw notFound();
    llmSubject(hub, request);
    reply.header('cache-control', 'private, no-cache');
    return { object: 'list', data: hub.llm.models.map((id) => ({ id, type: 'model', object: 'model', display_name: id })) };
  });

  const proxy = (provider) => async (request, reply) => {
    const llm = hub.llm;
    if (!llm || llm.provider !== provider) throw notFound();
    const site = request.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') throw new HubHttpError(403, 'ERR_CSRF', `Cross-origin request refused (Sec-Fetch-Site: ${site})`);
    const { subject, limit } = llmSubject(hub, request);
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HubHttpError(400, 'ERR_BAD_REQUEST', 'Body must be a JSON object');
    const model = body.model ?? llm.defaultModel;
    if (!llm.models.includes(model)) throw new HubHttpError(400, 'ERR_LLM_MODEL', `Model "${model}" is not offered here; choose one of: ${llm.models.join(', ')}`);
    const used = quota.used(subject);
    if (used >= limit) {
      reply.header('retry-after', String(secondsToUtcMidnight()));
      throw new HubHttpError(429, 'ERR_LLM_QUOTA', `Daily AI quota reached (${limit} tokens). It resets at 00:00 UTC; until then use your own key in Model settings.`);
    }

    // Held until the response is over, whichever way it ends: answered, streamed to the end,
    // failed, or the reader disconnected.
    const release = acquire(subject);
    reply.raw.once('finish', release);
    reply.raw.once('close', release);

    const upstreamBody = { ...body, model };
    if (provider === 'openai-compatible' && body.stream) upstreamBody.stream_options = { ...(body.stream_options || {}), include_usage: true };
    const payload = JSON.stringify(upstreamBody);
    const key = hub.env[llm.apiKeyEnv];
    const headers = { 'content-type': 'application/json', accept: body.stream ? 'text/event-stream' : 'application/json' };
    headers[llm.apiKeyHeader] = llm.apiKeyHeader === 'authorization' ? `Bearer ${key}` : key;
    if (provider === 'anthropic') headers['anthropic-version'] = typeof request.headers['anthropic-version'] === 'string' ? request.headers['anthropic-version'] : '2023-06-01';

    const abort = new AbortController();
    reply.raw.on('close', () => { if (!reply.raw.writableFinished) abort.abort(); });
    let upstream;
    try {
      upstream = await fetch(`${llm.endpoint}${PATHS[provider]}`, { method: 'POST', headers, body: payload, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]) });
    } catch (error) {
      request.log.warn({ err: error.name }, 'llm upstream unreachable');
      throw new HubHttpError(502, 'ERR_LLM_UPSTREAM', 'The organization\'s model could not be reached');
    }
    const state = { input: 0, output: 0 };
    const record = (responseBytes) => {
      const tokens = countTokens(state, payload.length, responseBytes);
      quota.add(subject, tokens);
      request.log.info({ model, tokens, anonymous: subject.startsWith('ip:') }, 'llm proxy usage');
    };

    if (!upstream.ok) {
      const text = await upstream.text();
      record(0);
      if (upstream.status === 401 || upstream.status === 403) {
        request.log.error({ status: upstream.status }, 'llm upstream rejected the hub key');
        throw new HubHttpError(502, 'ERR_LLM_UPSTREAM', 'The organization\'s model rejected the hub\'s key; tell a hub admin');
      }
      reply.header('cache-control', 'no-store');
      return reply.status(upstream.status).type(upstream.headers.get('content-type') || 'application/json').send(text);
    }

    const type = upstream.headers.get('content-type') || 'application/json';
    reply.header('cache-control', 'no-store');
    if (!/event-stream/i.test(type) || !upstream.body) {
      const text = await upstream.text();
      try { usageTokens(provider, JSON.parse(text), state); } catch { /* not JSON: estimate */ }
      record(text.length);
      return reply.type(type).send(text);
    }

    // Stream the provider's events through unchanged, reading usage events on the way.
    const parser = createSseParser();
    const decoder = new TextDecoder();
    let bytes = 0;
    const read = (events) => events.forEach((e) => { try { usageTokens(provider, JSON.parse(e.data), state); } catch { /* [DONE] or non-JSON */ } });
    const tap = new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        read(parser.feed(decoder.decode(chunk, { stream: true })));
        done(null, chunk);
      },
      flush(done) {
        read(parser.feed(decoder.decode()));
        read(parser.flush());
        done();
      },
    });
    let recorded = false;
    const once = () => { if (!recorded) { recorded = true; record(bytes); } };
    tap.on('end', once);
    tap.on('close', once);
    reply.header('x-accel-buffering', 'no');
    return reply.type(type).send(Readable.fromWeb(upstream.body).on('error', () => tap.destroy()).pipe(tap));
  };

  app.post('/api/llm/v1/messages', { bodyLimit: 8 * 1024 * 1024 }, proxy('anthropic'));
  app.post('/api/llm/v1/chat/completions', { bodyLimit: 8 * 1024 * 1024 }, proxy('openai-compatible'));
}
