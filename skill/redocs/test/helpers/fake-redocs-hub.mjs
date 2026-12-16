// A tiny in-process ReDocs hub for publish tests (node:http). It implements the ingest contract
// the CLI targets: PUT versions (201 new, 200 known hash), PUT/DELETE aliases, plus a fake GitHub
// Actions OIDC endpoint at /oidc. Every request is recorded with its raw path, headers and body.
import { createServer } from 'node:http';

/**
 * @param {{failFirst?: number, rejectWith?: {status: number, body: object}}} [options]
 *   failFirst: answer the first N /api/ requests with 503; rejectWith: answer every version PUT with it.
 */
export async function startFakeHub({ failFirst = 0, rejectWith } = {}) {
  const requests = [];
  const versions = new Set();
  const aliases = new Map();
  let failures = failFirst;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, path: req.url, headers: req.headers, body });
      const send = (status, payload) => {
        res.writeHead(status, payload === undefined ? {} : { 'Content-Type': 'application/json' });
        res.end(payload === undefined ? undefined : JSON.stringify(payload));
      };
      if (failures > 0 && req.url.startsWith('/api/')) {
        failures -= 1;
        return send(503, { error: 'warming up', code: 'unavailable' });
      }
      const url = new URL(req.url, 'http://hub');
      if (url.pathname === '/oidc') return send(200, { value: `oidc-for:${url.searchParams.get('audience')}` });
      const version = /^\/api\/books\/([^/]+)\/versions\/([^/]+)$/.exec(url.pathname);
      if (version && req.method === 'PUT') {
        if (rejectWith) return send(rejectWith.status, rejectWith.body);
        const key = `${version[1]}@${decodeURIComponent(version[2])}`;
        if (versions.has(key)) return send(200, { ok: true });
        versions.add(key);
        return send(201, { ok: true });
      }
      const alias = /^\/api\/books\/([^/]+)\/aliases\/([^/]+)$/.exec(url.pathname);
      if (alias && req.method === 'PUT') {
        aliases.set(`${alias[1]}/${alias[2]}`, JSON.parse(body.toString('utf8')).sourceHash);
        return send(200, { ok: true });
      }
      if (alias && req.method === 'DELETE') return send(aliases.delete(`${alias[1]}/${alias[2]}`) ? 204 : 404);
      return send(404, { error: 'not found', code: 'not_found' });
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    requests,
    versions,
    aliases,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}
