// Sign-in with Entra ID (Azure AD), single tenant: authorization code + PKCE via openid-client.
// Entra only tells the hub who the reader is (email/UPN, oid, name); access is decided by the hub.
// Discovery is lazy so the hub starts even while Entra is unreachable.

import * as oidc from 'openid-client';
import { HubHttpError } from '../http/hub-http-error.mjs';

export const LOGIN_SCOPE = 'openid profile email';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Only same-site relative paths are accepted as the post-login target (no open redirect).
 * @param {unknown} next
 */
export function safeNextPath(next) {
  if (typeof next !== 'string' || next.length > 2000) return '/';
  // Browsers drop tabs and newlines anywhere in a URL, so "/\t/evil.com" becomes "//evil.com":
  // refuse every control character, not only CR/LF.
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\') || /[\x00-\x1f\x7f]/.test(next)) return '/';
  return next;
}

/**
 * @param {{entra: {tenantId: string, clientId: string, clientSecretEnv: string, authority: string}, env?: NodeJS.ProcessEnv}} options
 */
export function createEntraLogin({ entra, env = process.env }) {
  let discovered = null;

  function configuration() {
    if (!discovered) {
      const secret = env[entra.clientSecretEnv];
      if (!secret) return Promise.reject(new HubHttpError(503, 'ERR_SSO_CONFIG', `Sign-in is not configured: ${entra.clientSecretEnv} is empty`));
      const issuer = new URL(entra.authority);
      // Plain http is accepted only for a local test issuer; Entra itself is always https.
      const execute = issuer.protocol === 'http:' && LOCAL_HOSTS.has(issuer.hostname) ? [oidc.allowInsecureRequests] : [];
      discovered = oidc.discovery(issuer, entra.clientId, secret, undefined, { execute, timeout: 10 });
      discovered.catch(() => { discovered = null; });
    }
    return discovered;
  }

  return {
    /**
     * Build the authorization redirect and the state to keep until the callback.
     * @param {string} origin hub origin the browser is on (publicUrl or booksHost)
     * @param {string} next path to return to
     * @returns {Promise<{url: string, pending: {verifier: string, state: string, nonce: string, next: string, origin: string}}>}
     */
    async start(origin, next) {
      const config = await configuration().catch(wrapDiscoveryError);
      const verifier = oidc.randomPKCECodeVerifier();
      const pending = { verifier, state: oidc.randomState(), nonce: oidc.randomNonce(), next: safeNextPath(next), origin };
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: `${origin}/auth/callback`,
        scope: LOGIN_SCOPE,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state: pending.state,
        nonce: pending.nonce,
      });
      return { url: url.href, pending };
    },

    /**
     * Exchange the code and return the signed-in identity.
     * @param {URL} callbackUrl the full callback URL as the browser requested it
     * @param {{verifier: string, state: string, nonce: string}} pending
     * @returns {Promise<{email: string, oid: string|null, name: string|null}>}
     */
    async finish(callbackUrl, pending) {
      const config = await configuration().catch(wrapDiscoveryError);
      let tokens;
      try {
        tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
          pkceCodeVerifier: pending.verifier,
          expectedState: pending.state,
          expectedNonce: pending.nonce,
          idTokenExpected: true,
        });
      } catch (error) {
        throw new HubHttpError(401, 'ERR_SSO', `Sign-in failed: ${error.error_description || error.code || error.message}`);
      }
      const claims = tokens.claims() || {};
      const email = [claims.email, claims.preferred_username, claims.upn].find((v) => typeof v === 'string' && v.includes('@'));
      if (!email) throw new HubHttpError(401, 'ERR_SSO', 'Sign-in succeeded but the token carries no email or UPN');
      return { email: email.toLowerCase(), oid: typeof claims.oid === 'string' ? claims.oid : (claims.sub ?? null), name: typeof claims.name === 'string' ? claims.name : null };
    },
  };
}

function wrapDiscoveryError(error) {
  if (error instanceof HubHttpError) throw error;
  throw new HubHttpError(503, 'ERR_SSO_UNAVAILABLE', `Sign-in provider is unreachable: ${error.message}`);
}
