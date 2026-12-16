// Where `redocs publish` gets the bearer token it sends to a ReDocs hub, and how a hub URL is
// normalized. No long-lived secret is needed in CI: GitHub Actions and GitLab CI both mint a
// short-lived OIDC JWT whose audience is the hub's origin, and the hub verifies it against the
// provider's JWKS. A hub-issued publish token is the fallback for runners the hub cannot verify
// (for example a self-managed GitLab the hub cannot reach).
//
// Precedence, first match wins:
//   1. --token                     explicit on the command line
//   2. REDOCS_HUB_TOKEN            hub-issued publish token; setting it is an explicit opt-in, so it
//                                  beats the OIDC token a generated GitLab job always declares
//   3. REDOCS_HUB_ID_TOKEN         GitLab `id_tokens:` entry with `aud: <hub origin>`
//   4. ACTIONS_ID_TOKEN_REQUEST_*  GitHub Actions OIDC (job needs `permissions: id-token: write`)

import { RedocsError } from './shared-helpers.mjs';

/**
 * Validate a hub URL and return its base (no trailing slash) and origin (the OIDC audience).
 * A hub may live under a path prefix; query strings and fragments are rejected.
 * @param {string} hub
 * @returns {{base: string, origin: string}}
 * @throws {RedocsError} ERR_REDOCS_ARGS when the URL is missing or not http(s)
 */
export function normalizeHubUrl(hub) {
  let url;
  try {
    url = new URL(String(hub || ''));
  } catch {
    throw new RedocsError(`--hub must be an absolute http(s) URL (got '${hub ?? ''}')`, { code: 'ERR_REDOCS_ARGS', hint: 'e.g. --hub https://docs.acme.dev' });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash || url.username || url.password) {
    throw new RedocsError(`--hub must be a plain http(s) URL without credentials, query or fragment (got '${hub}')`, { code: 'ERR_REDOCS_ARGS', hint: 'e.g. --hub https://docs.acme.dev' });
  }
  return { base: `${url.origin}${url.pathname.replace(/\/+$/, '')}`, origin: url.origin };
}

/** Request a GitHub Actions OIDC token for `audience`; throws with an actionable hint on failure. */
async function githubActionsIdToken(env, audience, fetchImpl) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', audience);
  let response;
  try {
    response = await fetchImpl(url, { headers: { Authorization: `bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`, Accept: 'application/json' } });
  } catch (error) {
    throw new RedocsError(`Could not reach the GitHub OIDC endpoint: ${error.message}`, { code: 'ERR_REDOCS_HUB_AUTH' });
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body?.value !== 'string' || !body.value) {
    throw new RedocsError(`GitHub did not issue an OIDC token (HTTP ${response.status})`, { code: 'ERR_REDOCS_HUB_AUTH', hint: 'Give the job `permissions: id-token: write`.' });
  }
  return body.value;
}

/**
 * Pick the bearer token for a hub, following the precedence in the header comment.
 * @param {{hub: string, token?: string, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch}} options
 * @returns {Promise<{token: string, source: 'flag'|'REDOCS_HUB_TOKEN'|'gitlab-id-token'|'github-oidc'}>}
 *   `source` names where it came from (safe to print); the token itself must never be logged.
 * @throws {RedocsError} ERR_REDOCS_HUB_AUTH when no source is available or GitHub refuses
 */
export async function resolveHubToken({ hub, token, env = process.env, fetchImpl = globalThis.fetch }) {
  if (token) return { token, source: 'flag' };
  if (env.REDOCS_HUB_TOKEN) return { token: env.REDOCS_HUB_TOKEN, source: 'REDOCS_HUB_TOKEN' };
  if (env.REDOCS_HUB_ID_TOKEN) return { token: env.REDOCS_HUB_ID_TOKEN, source: 'gitlab-id-token' };
  if (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    const { origin } = normalizeHubUrl(hub);
    return { token: await githubActionsIdToken(env, origin, fetchImpl), source: 'github-oidc' };
  }
  throw new RedocsError('No token to publish to the hub', {
    code: 'ERR_REDOCS_HUB_AUTH',
    hint: 'In GitHub Actions grant `permissions: id-token: write`; in GitLab CI declare `id_tokens: REDOCS_HUB_ID_TOKEN: { aud: <hub> }`; elsewhere pass --token or set REDOCS_HUB_TOKEN (from `redocs-hub token create --publish`).',
  });
}
