// Fixture books for the collection suites: starter books with a `collection` block, a unique
// word per book (to prove search isolation) and a shared entity (to prove cross-book merging).
import { createWriteStream, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import yazl from 'yazl';
import { buildBundleManifest } from '../../lib/collection-bundle-manifest.mjs';
import { addEntity } from '../../lib/command-add-page-entity-variant.mjs';
import { buildBook } from '../../lib/command-build-book-site.mjs';
import { loadBook } from '../../lib/load-book-from-directory.mjs';
import { editJson, starterBook, writeText } from '../helpers/make-temp-book.mjs';

/**
 * A built starter book.
 * @param {string} name book id
 * @param {{collection?: object, word?: string, title?: string, publish?: boolean, redocsVersion?: string}} options
 */
export function collectionBook(name, { collection, word = `${name}word`, title, publish = false, redocsVersion } = {}) {
  const dir = starterBook(name);
  editJson(path.join(dir, 'book.json'), (c) => {
    if (collection) c.collection = collection;
    if (title) c.title = title;
    if (publish) c.publish = { dir: 'site' };
    if (redocsVersion) c.redocsVersion = redocsVersion;
  });
  writeText(path.join(dir, 'pages/vision/why/index.md'), `# Why\n\nIntro text.\n\n## Unique part\n\nThe ${word} subsystem lives only in the ${name} book.\n`);
  addEntity({ book: dir, id: 'svc:gateway', type: 'service', name: 'Gateway', summary: `Gateway as seen by ${name}` });
  addEntity({ book: dir, id: `svc:${name}-core`, type: 'service', name: `${name} core` });
  buildBook({ book: dir, out: publish ? path.join(dir, 'site') : undefined });
  return dir;
}

/** Built site folder of a fixture book. */
export const siteOf = (dir) => (statSync(path.join(dir, 'site'), { throwIfNoEntry: false }) ? path.join(dir, 'site') : path.join(dir, 'dist'));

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

/** A bundle zip: redocs-bundle.json at the root, the built site under `<id>-book/`. */
export async function writeBundleZip(bookDir, target) {
  const book = loadBook(bookDir);
  const manifest = buildBundleManifest(book, { source: { provider: 'local' } });
  const site = siteOf(bookDir);
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), 'redocs-bundle.json');
  for (const file of listFiles(site)) zip.addBuffer(readFileSync(file), `${manifest.id}-book/${path.relative(site, file).split(path.sep).join('/')}`);
  zip.end();
  await new Promise((resolve, reject) => {
    zip.outputStream.pipe(createWriteStream(target)).on('close', resolve).on('error', reject);
  });
  return manifest;
}

/** Every relative href/src in the HTML files under `root` that does not resolve to a file. */
export function brokenRelativeLinks(root) {
  const broken = [];
  for (const file of listFiles(root).filter((f) => f.endsWith('.html'))) {
    const html = readFileSync(file, 'utf8');
    for (const m of html.matchAll(/\s(?:href|src|action)="([^"]*)"/g)) {
      const url = m[1].replace(/&amp;/g, '&');
      if (!url || url.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(url)) continue;
      const target = path.resolve(path.dirname(file), decodeURI(url.split('#')[0].split('?')[0]));
      if (!statSync(target, { throwIfNoEntry: false })?.isFile()) broken.push(`${path.relative(root, file)} -> ${url}`);
    }
  }
  return broken;
}
