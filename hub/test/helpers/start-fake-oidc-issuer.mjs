// A local OIDC issuer over HTTP for tests: discovery, JWKS, and (for Entra) authorize + token
// endpoints with PKCE. It signs CI tokens (GitHub/GitLab claims) and ID tokens with a key
// generated per run, so tests exercise the real discovery + JWKS + code-exchange paths.

import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const b64url = (buffer) => Buffer.from(buffer).toString('base64url');

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (c) => chunks.push(c));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/**
 * @param {{clientId?: string, clientSecret?: string, host?: string, port?: number, issuer?: string}} [options]
 *   clientId/clientSecret: the Entra app registration to accept. host/port: where to listen
 *   (default 127.0.0.1, random port). issuer: public URL when it differs from the listen address
 *   (docker-compose dev setup).
 */
export async function startFakeOidcIssuer({ clientId = 'hub-client', clientSecret = 'hub-secret', host = '127.0.0.1', port = 0, issuer: publicIssuer } = {}) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  const state = { nextUser: { email: 'alice@acme.com', oid: 'oid-alice', name: 'Alice' }, tokenRequests: 0 };
  let issuer = '';

  const sign = (claims, { iss = issuer, audience, expiresIn = '5m', key = privateKey } = {}) => new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(iss)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);

  const json = (response, status, value) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, issuer);
    try {
      if (url.pathname === '/.well-known/openid-configuration') {
        return json(response, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        });
      }
      if (url.pathname === '/jwks') return json(response, 200, { keys: [jwk] });
      if (url.pathname === '/authorize') {
        const p = url.searchParams;
        if (p.get('client_id') !== clientId || p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge')) return json(response, 400, { error: 'invalid_request' });
        const code = b64url(randomBytes(16));
        codes.set(code, { nonce: p.get('nonce'), challenge: p.get('code_challenge'), redirectUri: p.get('redirect_uri'), user: { ...state.nextUser } });
        const back = new URL(p.get('redirect_uri'));
        back.searchParams.set('code', code);
        back.searchParams.set('state', p.get('state'));
        response.writeHead(302, { location: back.href });
        return response.end();
      }
      if (url.pathname === '/token' && request.method === 'POST') {
        state.tokenRequests += 1;
        const form = new URLSearchParams(await readBody(request));
        const basic = /^Basic (.+)$/.exec(request.headers.authorization || '')?.[1];
        const [id, secret] = basic ? Buffer.from(basic, 'base64').toString().split(':').map(decodeURIComponent) : [form.get('client_id'), form.get('client_secret')];
        if (id !== clientId || secret !== clientSecret) return json(response, 401, { error: 'invalid_client' });
        const grant = codes.get(form.get('code'));
        codes.delete(form.get('code'));
        if (!grant || grant.redirectUri !== form.get('redirect_uri')) return json(response, 400, { error: 'invalid_grant' });
        const verifier = form.get('code_verifier') || '';
        if (b64url(createHash('sha256').update(verifier).digest()) !== grant.challenge) return json(response, 400, { error: 'invalid_grant', error_description: 'PKCE mismatch' });
        const { email, oid, name, upnOnly } = grant.user;
        const claims = { sub: oid, oid, name, nonce: grant.nonce, preferred_username: email, ...(upnOnly ? {} : { email }) };
        return json(response, 200, { access_token: b64url(randomBytes(16)), token_type: 'Bearer', expires_in: 3600, id_token: await sign(claims, { audience: clientId }) });
      }
      return json(response, 404, { error: 'not_found' });
    } catch (error) {
      return json(response, 500, { error: error.message });
    }
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  issuer = publicIssuer || `http://127.0.0.1:${server.address().port}`;

  return {
    get issuer() { return issuer; },
    clientId,
    clientSecret,
    state,
    sign,
    /** A key the issuer never published, for "wrong signature" cases. */
    async foreignKey() { return (await generateKeyPair('RS256')).privateKey; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
