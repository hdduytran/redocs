// Turn a folder into a collection entry `{ manifest, siteDir, stale }`. The folder is either a book
// (book.json: its committed publish folder or dist/ is the site, and staleness is known) or an
// already-built site, such as an extracted bundle or `redocs pack` zip.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  BUNDLE_MANIFEST, buildBundleManifest, builtSiteDir, normalizeCollection, readBuildStamp, validateBundleManifest,
} from '../collection-bundle-manifest.mjs';
import { loadBook } from '../load-book-from-directory.mjs';
import { BUILD_STAMP, hashSources, publishDir } from '../publish-site.mjs';
import { BASELINE_VERSION } from '../redocs-version.mjs';
import { RedocsError, toPosix } from '../shared-helpers.mjs';
import { SITE } from '../site-paths-and-urls.mjs';

const isSite = (dir) => existsSync(path.join(dir, 'index.html')) && existsSync(path.join(dir, BUILD_STAMP));

/** The built site inside an extracted archive: its root, or its only top-level folder (`<id>-book/`). */
export function findSiteRoot(dir) {
  if (isSite(dir)) return dir;
  const folders = readdirSync(dir).filter((n) => !n.startsWith('.') && statSync(path.join(dir, n)).isDirectory());
  if (folders.length === 1 && isSite(path.join(dir, folders[0]))) return path.join(dir, folders[0]);
  return null;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new RedocsError(`${toPosix(file)} is not valid JSON: ${error.message}`, { code: 'ERR_REDOCS_ARGS' });
  }
}

function checkedManifest(manifest, where) {
  const problems = validateBundleManifest(manifest);
  if (problems.length) {
    throw new RedocsError(`${where}: ${BUNDLE_MANIFEST} is invalid: ${problems.map((d) => `${d.pointer} ${d.message}`).join('; ')}`, { code: 'ERR_REDOCS_ARGS', diagnostics: problems });
  }
  return manifest;
}

/** The current milestone a built site redirects to from its index.html. */
function redirectMilestone(siteDir) {
  const m = /url=([a-z0-9][a-z0-9-]*)\/index\.html/.exec(readFileSync(path.join(siteDir, 'index.html'), 'utf8'));
  return m ? m[1] : null;
}

/**
 * Manifest of a plain `redocs pack` zip (no redocs-bundle.json), from the agent index the site
 * ships. Such a zip carries no access block, so the book gets the default visibility (org).
 */
function manifestFromSite(siteDir, where) {
  const stamp = readBuildStamp(siteDir);
  const current = redirectMilestone(siteDir);
  const file = current && path.join(siteDir, SITE.agentIndexOut(current));
  if (!file || !existsSync(file)) {
    throw new RedocsError(`${where}: no ${BUNDLE_MANIFEST} and no agent index to read the book from`, { code: 'ERR_REDOCS_ARGS', hint: 'Make the zip with `redocs pack --bundle`, or build the book with chat enabled.' });
  }
  const index = JSON.parse(readFileSync(file, 'utf8').trim().replace(/^window\.__REDOCS_AGENT_INDEX=/, '').replace(/;$/, ''));
  return checkedManifest({
    schema: 'redocs/bundle',
    id: index.book.id,
    title: index.book.title,
    redocsVersion: stamp.redocsVersion || BASELINE_VERSION,
    sourceHash: stamp.sourceHash,
    milestones: index.milestones.map((m) => ({ id: m.id, current: m.status === 'current' })),
    collection: normalizeCollection(undefined),
    entities: index.entities.map((e) => ({ id: e.id, type: e.type, title: e.name })),
  }, where);
}

/**
 * Load an already-built site (extracted bundle or pack zip).
 * @param {string} dir extracted folder
 * @param {string} where label for messages
 * @returns {{manifest: object, siteDir: string, stale: boolean, derivedManifest: boolean}}
 */
export function loadBuiltSite(dir, where) {
  const siteDir = findSiteRoot(dir);
  if (!siteDir) throw new RedocsError(`${where}: no built ReDocs site (index.html + ${BUILD_STAMP}) found`, { code: 'ERR_REDOCS_ARGS', hint: 'Pass a zip made by `redocs pack --bundle` or `redocs pack`.' });
  const file = [path.join(dir, BUNDLE_MANIFEST), path.join(siteDir, BUNDLE_MANIFEST)].find((f) => existsSync(f));
  if (file) return { manifest: checkedManifest(readJson(file), where), siteDir, stale: false, derivedManifest: false };
  return { manifest: manifestFromSite(siteDir, where), siteDir, stale: false, derivedManifest: true };
}

/**
 * Load a book folder. `requirePublished` (git sources) insists on the committed publish folder,
 * because a fresh clone has no dist/.
 * @param {string} root folder with book.json
 * @param {{source?: object, requirePublished?: boolean, where: string}} options
 * @returns {{manifest: object, siteDir: string, stale: boolean, derivedManifest: boolean}}
 */
export function loadBookFolder(root, { source, requirePublished = false, where }) {
  const book = loadBook(root);
  if (!book.config) throw new RedocsError(`${where}: book.json is unreadable`, { code: 'ERR_REDOCS_BOOK_JSON', diagnostics: book.diagnostics, hint: 'Run `redocs check` on the book.' });
  const siteDir = builtSiteDir(book);
  if (requirePublished && (!publishDir(book.config) || !isSite(siteDir))) {
    throw new RedocsError(`${where}: the repository has no committed published site`, { code: 'ERR_REDOCS_NO_DIST', hint: 'Set "publish": {"dir": "site"} in book.json, run `redocs finalize`, and commit the folder.' });
  }
  if (!isSite(siteDir)) throw new RedocsError(`${where}: the book is not built`, { code: 'ERR_REDOCS_NO_DIST', hint: 'Run `redocs finalize <book>`.' });
  const stamp = readBuildStamp(siteDir);
  const manifest = buildBundleManifest(book, { source, stamp, siteDir });
  return { manifest, siteDir, stale: hashSources(book.root, book.config) !== stamp.sourceHash, derivedManifest: false };
}

/** A folder named by a {dir} entry: a book when it has book.json, else a built site. */
export function loadFolder(dir, where) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new RedocsError(`${where}: folder not found: ${toPosix(dir)}`, { code: 'ERR_REDOCS_ARGS' });
  return existsSync(path.join(dir, 'book.json')) ? loadBookFolder(dir, { source: { provider: 'local' }, where }) : loadBuiltSite(dir, where);
}
