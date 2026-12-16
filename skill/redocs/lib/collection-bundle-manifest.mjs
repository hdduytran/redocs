// Contracts shared by every collection surface (static portal, hub, `pack --bundle`): the
// book.json `collection` block, the bundle manifest (redocs-bundle.json in the site root of a bundle
// zip) and the static-mode collection.json. The access rule (RD016) lives here too so the check
// and the manifest agree on what a well-formed `collection.access` is.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BUILD_STAMP, publishDir } from './publish-site.mjs';
import { bookVersion } from './redocs-version.mjs';
import { diagnostic, RedocsError, toPosix } from './shared-helpers.mjs';
import { validateAgainstSchema } from './validate-book-schemas.mjs';

/** File name of the bundle manifest in the site root of a bundle zip (<id>-book/redocs-bundle.json). */
export const BUNDLE_MANIFEST = 'redocs-bundle.json';

/** Visibility when book.json has no `collection.access.visibility`. */
export const DEFAULT_VISIBILITY = 'org';

const SOURCE_KEYS = ['provider', 'host', 'repo', 'ref', 'commit', 'pr'];

/**
 * The book's collection block with the access defaults filled in, so consumers never re-derive
 * them: visibility defaults to org, and teams/users are kept only for restricted books.
 * @param {object} [block] book.json `collection`
 */
export function normalizeCollection(block) {
  const source = block && typeof block === 'object' ? block : {};
  const access = source.access && typeof source.access === 'object' ? source.access : {};
  const visibility = access.visibility || DEFAULT_VISIBILITY;
  const out = {};
  if (source.team) out.team = source.team;
  if (Array.isArray(source.tags) && source.tags.length) out.tags = [...source.tags];
  if (Array.isArray(source.owners) && source.owners.length) out.owners = [...source.owners];
  out.access = { visibility };
  if (visibility === 'restricted') {
    out.access.teams = [...(access.teams || [])];
    out.access.users = [...(access.users || [])];
  }
  return out;
}

/** Read `_redocs/build.json` from a built site folder; throws when it is missing or unusable. */
export function readBuildStamp(siteDir) {
  const file = path.join(siteDir, BUILD_STAMP);
  if (!existsSync(file)) {
    throw new RedocsError(`${toPosix(file)} is missing; build the book first`, { code: 'ERR_REDOCS_NO_DIST', hint: 'Run `redocs finalize <book>` (or `redocs build`).' });
  }
  let stamp;
  try {
    stamp = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new RedocsError(`${toPosix(file)} is not valid JSON: ${error.message}`, { code: 'ERR_REDOCS_NO_DIST', hint: 'Rebuild the book.' });
  }
  if (typeof stamp?.sourceHash !== 'string') {
    throw new RedocsError(`${toPosix(file)} has no sourceHash`, { code: 'ERR_REDOCS_NO_DIST', hint: 'Rebuild the book with this version of ReDocs.' });
  }
  return stamp;
}

/** The built site a bundle is made from: the committed publish folder when built, else dist/. */
export function builtSiteDir(book) {
  const rel = publishDir(book.config);
  if (rel && existsSync(path.join(book.root, rel, 'index.html'))) return path.join(book.root, rel);
  return path.join(book.root, 'dist');
}

/**
 * Derive redocs-bundle.json from a loaded book and the stamp of its built site.
 * Deterministic: no timestamps, entities sorted by id, undefined source fields dropped.
 * @param {{root: string, config: object, milestones: object[], entities: Map<string, object>}} book from loadBook()
 * @param {{source?: {provider: 'github'|'gitlab'|'local', host?: string, repo?: string, ref?: string, commit?: string, pr?: number},
 *   stamp?: {sourceHash: string, redocsVersion?: string|null}, siteDir?: string}} [options]
 *   `stamp` wins over reading `<siteDir>/_redocs/build.json`; siteDir defaults to builtSiteDir(book).
 * @returns {object} a manifest valid against schemas/bundle.schema.json
 * @throws {RedocsError} when the book is unreadable, the site is not built, or the result is invalid
 */
export function buildBundleManifest(book, { source, stamp, siteDir } = {}) {
  if (!book?.config) throw new RedocsError('book.json is unreadable; run `redocs check` for details', { code: 'ERR_REDOCS_BOOK_JSON' });
  const built = stamp || readBuildStamp(siteDir || builtSiteDir(book));
  const { config } = book;
  const manifest = {
    schema: 'redocs/bundle',
    id: config.id,
    title: config.title,
  };
  const summary = config.description || config.subtitle;
  if (summary) manifest.summary = summary;
  manifest.redocsVersion = built.redocsVersion || bookVersion(config);
  manifest.sourceHash = built.sourceHash;
  manifest.milestones = book.milestones.map((m) => ({ id: m.id, current: m.status === 'current' }));
  manifest.collection = normalizeCollection(config.collection);
  if (source) {
    manifest.source = {};
    for (const key of SOURCE_KEYS) if (source[key] !== undefined && source[key] !== null && source[key] !== '') manifest.source[key] = source[key];
  }
  manifest.entities = [...book.entities.values()]
    .map((e) => ({ id: e.id, type: e.type, title: e.name }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const problems = validateBundleManifest(manifest);
  if (problems.length) {
    throw new RedocsError(`Bundle manifest is invalid: ${problems.map((d) => `${d.pointer} ${d.message}`).join('; ')}`, { code: 'ERR_REDOCS_ARGS', diagnostics: problems, hint: 'Fix book.json or the --source values; see schemas/bundle.schema.json.' });
  }
  return manifest;
}

/**
 * Validate a parsed redocs-bundle.json. Empty array = valid.
 * @returns {import('./shared-helpers.mjs').Diagnostic[]} RD001 diagnostics with JSON pointers
 */
export function validateBundleManifest(value) {
  return validateAgainstSchema('bundle', value, BUNDLE_MANIFEST);
}

/**
 * Validate a parsed static-mode collection.json. Empty array = valid.
 * @returns {import('./shared-helpers.mjs').Diagnostic[]} RD001 diagnostics with JSON pointers
 */
export function validateCollectionFile(value, file = 'collection.json') {
  return validateAgainstSchema('collection', value, file);
}

/**
 * RD016: `collection.access` must say who can read a restricted book, and teams/users on a
 * non-restricted book are ignored by a hub (warning). Shape errors are left to the schema (RD001).
 * @returns {import('./shared-helpers.mjs').Diagnostic[]}
 */
export function checkCollectionAccess(config) {
  const access = config?.collection?.access;
  if (!access || typeof access !== 'object' || Array.isArray(access)) return [];
  const out = [];
  const visibility = access.visibility || DEFAULT_VISIBILITY;
  const teams = Array.isArray(access.teams) ? access.teams : [];
  const users = Array.isArray(access.users) ? access.users : [];
  if (visibility === 'restricted' && teams.length === 0 && users.length === 0) {
    out.push(diagnostic('RD016', 'error', 'collection.access is "restricted" but lists no teams and no users, so nobody could read the book', {
      file: 'book.json', pointer: '/collection/access', hint: 'Add hub team names to "teams" or emails to "users", or use visibility "org".',
    }));
  } else if (visibility !== 'restricted' && (teams.length || users.length)) {
    out.push(diagnostic('RD016', 'warning', `collection.access lists teams/users but visibility is "${visibility}", so they are ignored`, {
      file: 'book.json', pointer: '/collection/access', hint: 'Set "visibility": "restricted" to limit readers, or remove "teams"/"users".',
    }));
  }
  return out;
}
