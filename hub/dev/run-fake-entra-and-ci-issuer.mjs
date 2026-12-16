#!/usr/bin/env node
// Development stand-in for Entra ID and a CI OIDC issuer (used by docker-compose.yml). NEVER
// expose it: it signs a token for anyone who asks.
//   :9400  OIDC issuer (discovery, JWKS, authorize + token with PKCE) — the hub's Entra authority
//          and its trusted "github" CI issuer
//   :9401  GET /next-user?email=bob@acme.com   who the next sign-in is
//          GET /ci-token?repository=acme/handbook&ref=refs/heads/main&aud=http://localhost:8080
// Environment: FAKE_ISSUER (public issuer URL, default http://localhost:9400), FAKE_CLIENT_ID,
// FAKE_CLIENT_SECRET (must match the hub's Entra config and REDOCS_HUB_ENTRA_CLIENT_SECRET).
import http from 'node:http';
import { startFakeOidcIssuer } from '../test/helpers/start-fake-oidc-issuer.mjs';

const env = process.env;
const issuer = await startFakeOidcIssuer({
  host: '0.0.0.0',
  port: 9400,
  issuer: env.FAKE_ISSUER || 'http://localhost:9400',
  clientId: env.FAKE_CLIENT_ID || 'hub-client',
  clientSecret: env.FAKE_CLIENT_SECRET || 'hub-secret',
});

const helper = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const reply = (status, text) => {
    response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`${text}\n`);
  };
  try {
    if (url.pathname === '/next-user') {
      const email = url.searchParams.get('email') || 'alice@acme.com';
      issuer.state.nextUser = { email, oid: `oid-${email}`, name: email.split('@')[0] };
      return reply(200, `next sign-in: ${email}`);
    }
    if (url.pathname === '/ci-token') {
      const p = url.searchParams;
      const token = await issuer.sign({ repository: p.get('repository') || 'acme/handbook', ref: p.get('ref') || 'refs/heads/main', event_name: p.get('event') || 'push' }, { audience: p.get('aud') || 'http://localhost:8080', expiresIn: '10m' });
      return reply(200, token);
    }
    return reply(404, 'try /next-user?email=... or /ci-token?repository=...&ref=...');
  } catch (error) {
    return reply(500, error.message);
  }
});
helper.listen(9401, '0.0.0.0');
console.log(`fake issuer ${issuer.issuer} (listening on :9400), helper on :9401`);
