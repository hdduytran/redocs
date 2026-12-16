// `redocs collection build <collection.json> --out <dir>`: a static (serverless) portal over many
// books. Fetches every source listed in collection.json, keeps only `public` and `org` books (a
// static site cannot enforce per-book access, so `restricted` books are skipped with a warning),
// copies each built site to <out>/b/<id>/latest/, and writes the portal plus a cross-book search
// index loaded with <script src>, so the result opens over file:// and deploys to any static host.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateCollectionFile } from './collection-bundle-manifest.mjs';
import {
  buildBookSearchData, buildCatalog, collectionSearchScript, PORTAL_SEARCH_DATA, renderCollectionPortal,
} from './collection/collection-core.mjs';
import { fetchCollectionSource } from './collection/fetch-collection-sources.mjs';
import { readJsonFile, RedocsError, toPosix } from './shared-helpers.mjs';

/** Marks a folder as written by this command, so a rebuild may replace it. */
export const COLLECTION_STAMP = '_redocs/collection.json';
const STATIC_VISIBILITIES = new Set(['public', 'org']);
const bookDir = (id) => `b/${id}/latest`;
const isInside = (parent, child) => child === parent || child.startsWith(parent + path.sep);

function readCollectionFile(file) {
  const read = readJsonFile(file);
  if (!read.ok) throw new RedocsError(`${toPosix(file)}: ${read.diagnostic.message}`, { code: 'ERR_REDOCS_ARGS', diagnostics: [read.diagnostic] });
  const problems = validateCollectionFile(read.value, path.basename(file));
  if (problems.length) {
    throw new RedocsError(`${toPosix(file)} is not a valid collection file`, { code: 'ERR_REDOCS_ARGS', diagnostics: problems, hint: 'See schemas/collection.schema.json.' });
  }
  return read.value;
}

/** Refuse to wipe anything this command did not write, or that holds its own inputs. */
function prepareOut(out, { file, config, baseDir }) {
  if (isInside(out, path.dirname(file)) || isInside(out, file)) {
    throw new RedocsError(`--out ${toPosix(out)} contains the collection file`, { code: 'ERR_REDOCS_PATH', hint: 'Write the portal to its own folder, e.g. --out public.' });
  }
  for (const entry of config.books) {
    if (entry.dir && isInside(out, path.resolve(baseDir, entry.dir))) {
      throw new RedocsError(`--out ${toPosix(out)} contains the source folder ${entry.dir}`, { code: 'ERR_REDOCS_PATH' });
    }
  }
  if (existsSync(out) && readdirSync(out).length && !existsSync(path.join(out, COLLECTION_STAMP))) {
    throw new RedocsError(`--out ${toPosix(out)} is not empty and was not written by \`redocs collection build\``, { code: 'ERR_REDOCS_PATH', hint: 'Use an empty folder, or delete it first.' });
  }
}

function writeFile(out, rel, content) {
  const target = path.join(out, rel);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/**
 * Build a static collection portal.
 * @param {{file: string, out?: string, json?: boolean}} options `out` defaults to `public/` next to
 *   the collection file; `json` is accepted for CLI symmetry (the receipt is the same either way)
 * @returns {Promise<{ok: boolean, command: string, summary: string, out: string, portal: string, title: string,
 *   books: object[], skipped: object[], errors: object[], warnings: string[], files: number}>}
 * @throws {RedocsError} for an unreadable/invalid collection file or an unsafe --out folder
 */
export async function buildCollection({ file, out } = {}) {
  if (!file) throw new RedocsError('Missing <collection.json>', { code: 'ERR_REDOCS_USAGE' });
  const collectionFile = path.resolve(file);
  const config = readCollectionFile(collectionFile);
  const baseDir = path.dirname(collectionFile);
  const outDir = path.resolve(out || path.join(baseDir, 'public'));
  prepareOut(outDir, { file: collectionFile, config, baseDir });

  const scratch = mkdtempSync(path.join(process.env.KIROCREW_SCRATCH || tmpdir(), 'redocs-collection-'));
  const entries = [];
  const skipped = [];
  const errors = [];
  const warnings = [];
  try {
    for (const [index, entry] of config.books.entries()) {
      let loaded;
      try {
        loaded = await fetchCollectionSource(entry, { baseDir, scratchDir: scratch, index });
        // Restricted books are dropped before their text is read into any index.
        if (STATIC_VISIBILITIES.has(loaded.manifest.collection?.access?.visibility || 'org')) loaded.searchData = buildBookSearchData(loaded.siteDir, loaded.manifest);
      } catch (error) {
        if (!(error instanceof RedocsError)) throw error;
        errors.push({ entry: index, error: error.message, code: error.code, ...(error.hint ? { hint: error.hint } : {}) });
        continue;
      }
      const { id } = loaded.manifest;
      const visibility = loaded.manifest.collection?.access?.visibility || 'org';
      if (!STATIC_VISIBILITIES.has(visibility)) {
        skipped.push({ entry: index, id, origin: loaded.origin, reason: `visibility ${visibility}` });
        warnings.push(`skipped '${id}' (${loaded.origin}): visibility "${visibility}" needs a ReDocs hub; a static collection only serves public and org books`);
        continue;
      }
      if (entries.some((e) => e.manifest.id === id)) {
        errors.push({ entry: index, error: `books[${index}] (${loaded.origin}): book id '${id}' is already in the collection`, code: 'ERR_REDOCS_ARGS' });
        continue;
      }
      if (loaded.derivedManifest) warnings.push(`'${id}' (${loaded.origin}) has no redocs-bundle.json; it is listed as visibility "org"`);
      if (loaded.stale) warnings.push(`'${id}' (${loaded.origin}): the published site is stale (sources changed since it was built)`);
      entries.push(loaded);
    }

    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    for (const e of entries) cpSync(e.siteDir, path.join(outDir, bookDir(e.manifest.id)), { recursive: true });
    const catalog = buildCatalog(entries, { title: config.title });
    const portal = renderCollectionPortal({ catalog, linkFor: (id) => `${bookDir(id)}/` });
    for (const f of portal.files) writeFile(outDir, f.path, f.content);
    for (const a of portal.assets) writeFile(outDir, a.path, readFileSync(a.source));
    const searchData = Object.fromEntries(entries.map((e) => [e.manifest.id, e.searchData]));
    writeFile(outDir, PORTAL_SEARCH_DATA, collectionSearchScript(searchData, { title: config.title }));
    const stamp = { schema: 'redocs/collection-build', title: config.title, books: catalog.books.map((b) => ({ id: b.id, sourceHash: b.sourceHash, visibility: b.visibility })) };
    writeFile(outDir, COLLECTION_STAMP, `${JSON.stringify(stamp, null, 2)}\n`);

    const ok = errors.length === 0;
    const lines = [
      `${ok ? 'OK' : 'FAILED'} collection build: ${catalog.books.length} book(s), ${skipped.length} skipped, ${errors.length} error(s) -> ${outDir}`,
      `  open: ${path.join(outDir, 'index.html')}`,
      ...warnings.map((w) => `  WARN ${w}`),
      ...errors.map((e) => `  ERROR ${e.error}${e.hint ? `\n      hint: ${e.hint}` : ''}`),
    ];
    return {
      ok,
      command: 'collection build',
      summary: lines.join('\n'),
      out: outDir,
      portal: path.join(outDir, 'index.html'),
      title: config.title,
      books: catalog.books.map((b) => ({
        id: b.id, title: b.title, visibility: b.visibility, team: b.team, origin: entries.find((e) => e.manifest.id === b.id).origin,
        stale: b.stale, versionDrift: b.versionDrift, sourceHash: b.sourceHash,
      })),
      skipped,
      errors,
      warnings,
      files: portal.files.length + portal.assets.length + 2,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
