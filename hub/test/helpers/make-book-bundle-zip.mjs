// Bundle fixtures built with the real skill: a starter book is built once per test process, then
// zipped (with yazl, like `redocs pack`) under any id, sourceHash and collection block a test needs.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import yazl from 'yazl';
import { buildBundleManifest } from '../../../skill/redocs/lib/collection-bundle-manifest.mjs';
import { buildBook } from '../../../skill/redocs/lib/command-build-book-site.mjs';
import { loadBook } from '../../../skill/redocs/lib/load-book-from-directory.mjs';
import { starterBook, tempDir } from '../../../skill/redocs/test/helpers/make-temp-book.mjs';

let built = null;

/** Build the starter book once: { siteDir, manifest }. */
export function fixtureSite() {
  if (built) return built;
  const bookDir = starterBook('demo');
  const siteDir = path.join(tempDir('redocs-hub-site-'), 'site');
  buildBook({ book: bookDir, out: siteDir });
  built = { siteDir, manifest: buildBundleManifest(loadBook(bookDir), { siteDir, source: { provider: 'github', repo: 'acme/payments' } }) };
  return built;
}

/** Deterministic fake version id: sha256:<hex of label>. */
export const fakeHash = (label) => `sha256:${createHash('sha256').update(String(label)).digest('hex')}`;

function listFiles(dir) {
  const out = [];
  (function walk(current) {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full);
    }
  })(dir);
  return out;
}

function zipToBuffer(zip) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    zip.outputStream.on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
    zip.end();
  });
}

/**
 * Zip the fixture site as a bundle.
 * @param {{id?: string, sourceHash?: string, collection?: object, title?: string, manifest?: false|object,
 *   topFolder?: boolean, extra?: {name: string, data?: string, mode?: number}[]}} [options]
 *   manifest: false omits redocs-bundle.json; an object replaces it verbatim.
 * @returns {Promise<{zip: Buffer, sourceHash: string, manifest: object|null}>}
 */
export async function makeBundleZip({ id = 'payments', sourceHash, collection, title, manifest: manifestOverride, topFolder = true, extra = [] } = {}) {
  const { siteDir, manifest: base } = fixtureSite();
  const hash = sourceHash || base.sourceHash;
  const manifest = manifestOverride === false ? null : (manifestOverride || {
    ...base, id, sourceHash: hash, ...(title ? { title } : {}), collection: collection || base.collection,
  });
  const prefix = topFolder ? `${id}-book/` : '';
  const zip = new yazl.ZipFile();
  for (const file of listFiles(siteDir)) {
    const rel = path.relative(siteDir, file).split(path.sep).join('/');
    let data = readFileSync(file);
    if (rel === '_redocs/build.json') data = Buffer.from(JSON.stringify({ ...JSON.parse(data), sourceHash: hash }));
    zip.addBuffer(data, `${prefix}${rel}`);
  }
  if (manifest) zip.addBuffer(Buffer.from(JSON.stringify(manifest)), `${prefix}redocs-bundle.json`);
  for (const entry of extra) zip.addBuffer(Buffer.from(entry.data ?? 'x'), entry.name, entry.mode ? { mode: entry.mode } : {});
  return { zip: await zipToBuffer(zip), sourceHash: hash, manifest };
}

/**
 * yazl refuses `..` names, so write a same-length placeholder and patch the bytes: the name sits
 * verbatim in both the local header and the central directory, and the CRC covers data only.
 */
export async function makeTraversalZip(evilName = '../evil.txt') {
  const placeholder = evilName.replace(/\.\./g, 'zz');
  const { zip } = await makeBundleZip({ extra: [{ name: placeholder, data: 'pwned' }] });
  const from = Buffer.from(placeholder);
  const to = Buffer.from(evilName);
  let index = zip.indexOf(from);
  let patched = 0;
  while (index !== -1) {
    to.copy(zip, index);
    patched += 1;
    index = zip.indexOf(from, index + 1);
  }
  if (patched < 2) throw new Error('placeholder not found twice in zip');
  return zip;
}
