// Who is publishing? A GitHub Actions or GitLab CI OIDC token, verified against the issuer's
// JWKS with the hub's public URL as the required audience, names the repository. No long-lived
// secret is involved; the token is minted by the forge for one job.

import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';
import { HubHttpError } from '../http/hub-http-error.mjs';

const ALGORITHMS = ['RS256', 'RS384', 'RS512', 'ES256', 'ES384'];
const DISCOVERY_TIMEOUT_MS = 5000;

const forbidden = (message) => new HubHttpError(403, 'ERR_CI_IDENTITY', message);

/**
 * Repo key stored as the book owner: github:owner/name (github.com), github:<host>/owner/name
 * (GitHub Enterprise Server) or gitlab:<host>/group/name. Lowercased: forges compare paths
 * case-insensitively.
 */
export function repoKey(kind, host, repoPath) {
  const pathPart = repoPath.toLowerCase();
  if (kind === 'github') return host === 'github.com' ? `github:${pathPart}` : `github:${host}/${pathPart}`;
  return `gitlab:${host}/${pathPart}`;
}

/**
 * The token's ref as a full Git ref. GitHub already sends refs/heads/x, refs/tags/x or
 * refs/pull/n/merge; GitLab sends the short name plus ref_type (branch | tag).
 */
export function fullRef(kind, ref, refType) {
  if (!ref) return null;
  if (kind === 'github' || ref.startsWith('refs/')) return ref;
  if (refType === 'branch') return `refs/heads/${ref}`;
  if (refType === 'tag') return `refs/tags/${ref}`;
  return null;
}

/** Discover jwks_uri from <issuer>/.well-known/openid-configuration. */
async function discoverJwksUri(issuer) {
  const response = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`OIDC discovery for ${issuer} returned ${response.status}`);
  const document = await response.json();
  if (document.issuer !== issuer || typeof document.jwks_uri !== 'string') throw new Error(`OIDC discovery for ${issuer} has a different issuer or no jwks_uri`);
  return document.jwks_uri;
}

/**
 * @param {{getConfig: () => import('../config/load-hub-config.mjs').HubConfig,
 *   resolveJwks?: (entry: object) => Promise<Function>}} options
 *   resolveJwks lets tests inject a local key set; default is discovery + jose remote JWKS (cached).
 * @returns {(token: string) => Promise<CiIdentity>}
 */
export function createCiTokenVerifier({ getConfig, resolveJwks }) {
  const cache = new Map();
  const defaultResolve = (entry) => {
    if (!cache.has(entry.issuer)) {
      const pending = (entry.jwksUri ? Promise.resolve(entry.jwksUri) : discoverJwksUri(entry.issuer))
        .then((uri) => createRemoteJWKSet(new URL(uri)));
      pending.catch(() => cache.delete(entry.issuer));
      cache.set(entry.issuer, pending);
    }
    return cache.get(entry.issuer);
  };
  const resolve = resolveJwks || defaultResolve;

  return async function verifyCiToken(token) {
    const config = getConfig();
    let claims;
    try {
      claims = decodeJwt(token);
    } catch {
      throw new HubHttpError(401, 'ERR_UNAUTHENTICATED', 'Bearer token is neither a CI OIDC token nor a hub publish token');
    }
    const entry = config.ci.trustedIssuers.find((i) => i.issuer === claims.iss);
    if (!entry) throw forbidden(`Issuer ${JSON.stringify(claims.iss)} is not trusted by this hub`);
    let payload;
    try {
      const jwks = await resolve(entry);
      ({ payload } = await jwtVerify(token, jwks, { issuer: entry.issuer, audience: [config.publicUrl, `${config.publicUrl}/`], algorithms: ALGORITHMS, requiredClaims: ['exp'] }));
    } catch (error) {
      throw forbidden(`CI token rejected: ${error.code || 'ERR_JWT'} ${error.message}`);
    }
    const repoPath = entry.kind === 'github' ? payload.repository : payload.project_path;
    if (typeof repoPath !== 'string' || !repoPath.includes('/')) throw forbidden(`CI token has no ${entry.kind === 'github' ? 'repository' : 'project_path'} claim`);
    const lowered = repoPath.toLowerCase();
    if (entry.namespaces.length && !entry.namespaces.some((ns) => lowered === ns || lowered.startsWith(`${ns}/`))) {
      throw forbidden(`Repository ${repoPath} is outside the namespaces this hub accepts from ${entry.issuer}`);
    }
    const repo = repoKey(entry.kind, entry.host, repoPath);
    const ref = typeof payload.ref === 'string' ? payload.ref : null;
    return {
      via: 'oidc',
      kind: entry.kind,
      repo,
      ref,
      fullRef: fullRef(entry.kind, ref, payload.ref_type),
      event: entry.kind === 'github' ? payload.event_name ?? null : payload.ref_type ?? null,
      actor: `ci:${repo}${ref ? `@${ref}` : ''}`,
    };
  };
}

/**
 * @typedef {object} CiIdentity
 * @property {'oidc'|'token'} via
 * @property {'github'|'gitlab'} kind
 * @property {string} repo repo key (see repoKey)
 * @property {string|null} ref
 * @property {string|null} [fullRef] refs/heads/<b>, refs/tags/<t>, refs/pull/<n>/merge (OIDC only)
 * @property {string|null} event GitHub event_name or GitLab ref_type
 * @property {string} actor audit actor string
 */
