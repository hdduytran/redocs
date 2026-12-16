// `redocs publish <book> --hub <url> [--channel latest|<tag>|pr-<n>] [--token <t>]`: upload the
// built book to a ReDocs hub and point a channel (alias) at it.
//
//   1. pack a bundle (`pack --bundle`) into a scratch folder;
//   2. PUT {hub}/api/books/{id}/versions/{sourceHash}  body = zip   -> 201 created, 200 already there;
//   3. PUT {hub}/api/books/{id}/aliases/{channel}      {sourceHash} -> 200.
// Network errors and 5xx are retried with exponential backoff; 4xx fail at once with the hub's
// `{ error, code }`. The token (see ci-oidc-token-sources.mjs) is never printed.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalizeHubUrl, resolveHubToken } from './ci-oidc-token-sources.mjs';
import { detectBundleSource, packBook } from './command-pack-book-zip.mjs';
import { loadBook } from './load-book-from-directory.mjs';
import { RedocsError } from './shared-helpers.mjs';

/** latest, pr-<n>, or a tag such as v1.2.0. Mirrors what a hub accepts as an alias name. */
const CHANNEL = /^(?:latest|pr-[1-9][0-9]*|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const DEFAULT_RETRY_DELAYS_MS = [500, 1000, 2000, 4000];

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Send one request, retrying network failures and 5xx responses.
 * @returns {Promise<{status: number, body: any}>} the first non-5xx response
 */
async function requestWithRetry(fetchImpl, url, init, delays) {
  let lastError = '';
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      lastError = error.cause?.code || error.message;
      continue;
    }
    const text = await response.text();
    if (response.status >= 500) {
      lastError = `HTTP ${response.status}`;
      continue;
    }
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { error: text.slice(0, 300) };
    }
    return { status: response.status, body };
  }
  throw new RedocsError(`${init.method} ${url} failed after ${delays.length + 1} attempts: ${lastError}`, { code: 'ERR_REDOCS_HUB', hint: 'Check that the hub is up (GET /healthz) and retry.' });
}

function hubFailure(step, { status, body }) {
  const detail = body?.error ? `: ${body.error}` : '';
  const hint = status === 401 || status === 403
    ? 'The hub refused the token: check the OIDC audience equals the hub origin, that this repo owns the book id, or use a valid REDOCS_HUB_TOKEN.'
    : 'See the hub error above; fix the book or the request and publish again.';
  return new RedocsError(`Hub rejected ${step} (HTTP ${status}${body?.code ? ` ${body.code}` : ''})${detail}`, { code: 'ERR_REDOCS_HUB', hint });
}

/**
 * @param {{book: string, hub: string, channel?: string, token?: string, env?: NodeJS.ProcessEnv,
 *   fetchImpl?: typeof fetch, retryDelaysMs?: number[]}} options
 *   `env`, `fetchImpl` and `retryDelaysMs` exist for tests; the CLI uses the defaults.
 */
export async function publishBook({ book, hub, channel = 'latest', token, env = process.env, fetchImpl = globalThis.fetch, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS }) {
  if (!hub) throw new RedocsError('Missing --hub <url>', { code: 'ERR_REDOCS_USAGE' });
  const { base } = normalizeHubUrl(hub);
  if (typeof channel !== 'string' || !CHANNEL.test(channel)) {
    throw new RedocsError(`--channel must be latest, a tag like v1.2.0, or pr-<n> (got '${channel}')`, { code: 'ERR_REDOCS_ARGS' });
  }
  if (typeof fetchImpl !== 'function') throw new RedocsError('This Node.js has no fetch(); use Node 18 or newer', { code: 'ERR_REDOCS_VERSION' });
  const auth = await resolveHubToken({ hub, token, env, fetchImpl });
  const scratch = mkdtempSync(path.join(tmpdir(), 'redocs-publish-'));
  try {
    const prNumber = /^pr-(\d+)$/.exec(channel)?.[1];
    // Mark previews as such even when the channel was chosen by hand outside a PR pipeline.
    const source = detectBundleSource(loadBook(book).root, env);
    if (prNumber) source.pr = Number(prNumber);
    const packed = await packBook({ book, out: path.join(scratch, 'bundle.zip'), bundle: true, source, env });
    const { id, sourceHash } = packed;
    const bookUrl = `${base}/api/books/${encodeURIComponent(id)}`;
    const headers = { Authorization: `Bearer ${auth.token}` };

    const version = await requestWithRetry(fetchImpl, `${bookUrl}/versions/${encodeURIComponent(sourceHash)}`, {
      method: 'PUT', headers: { ...headers, 'Content-Type': 'application/zip' }, body: readFileSync(packed.zip),
    }, retryDelaysMs);
    if (version.status !== 200 && version.status !== 201) throw hubFailure('the bundle upload', version);

    const alias = await requestWithRetry(fetchImpl, `${bookUrl}/aliases/${encodeURIComponent(channel)}`, {
      method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceHash }),
    }, retryDelaysMs);
    if (alias.status < 200 || alias.status >= 300) throw hubFailure(`the alias ${channel}`, alias);

    const url = `${base}/b/${encodeURIComponent(id)}/${encodeURIComponent(channel)}/`;
    const created = version.status === 201;
    return {
      ok: true,
      command: 'publish',
      summary: `OK publish: ${id} ${sourceHash.slice(0, 19)}… ${created ? 'uploaded' : 'already on the hub'}; ${channel} -> ${url}`,
      hub: base,
      id,
      sourceHash,
      channel,
      created,
      url,
      tokenSource: auth.source,
      source: packed.source,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
