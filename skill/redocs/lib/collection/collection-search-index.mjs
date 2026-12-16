// Per-book search data for collections, and the Node entry to the cross-book search.
//
// A book's search data is derived from its BUILT site (the agent index the reader already ships
// for Ask AI, or the plain search index when chat is disabled), so a hub can compute it at ingest
// from an extracted bundle without the book's sources. Merging and ranking live in the classic
// script redocs-collection-search.js (shared with the static portal), which reuses the agent
// query engine's BM25 and tokenizer instead of forking them.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import '../../assets/theme/redocs-query.js';
import './redocs-collection-search.js';
import { RedocsError, toPosix } from '../shared-helpers.mjs';
import { entityAnchor, SITE } from '../site-paths-and-urls.mjs';

export const COLLECTION_SEARCH_VERSION = 1;
const { mergeForReader: merge, search, pagePath } = globalThis.RedocsCollectionSearch;

/**
 * @typedef {object} BookSearchData  serializable, one per book
 * @property {number} version
 * @property {{id: string, title: string}} book
 * (`anchors` is null when the book was built with chat disabled: headings are then unknown)
 * @property {string} milestone the milestone the data was taken from (the book's current one)
 * @property {Array<{id: string, title: string, kind: string, summary: string, exists: boolean,
 *   entities: string[], anchors: string[]|null, sections: Array<{anchor: string, title: string, level: number, text: string}>}>} pages
 * @property {Array<{id: string, type: string, name: string, summary?: string, owner?: string, tech?: string[], url: string}>} entities
 *   `url` is relative to the milestone folder, e.g. "catalog/service.html#svc-billing"
 */

/** Parse `window.<name>=<json>;` written by the book build. */
function readAssignedJson(file, name) {
  const text = readFileSync(file, 'utf8').trim();
  const prefix = `window.${name}=`;
  if (!text.startsWith(prefix)) throw new RedocsError(`${toPosix(file)} is not a ReDocs ${name} script`, { code: 'ERR_REDOCS_NO_DIST' });
  try {
    return JSON.parse(text.slice(prefix.length).replace(/;$/, ''));
  } catch (error) {
    throw new RedocsError(`${toPosix(file)} is not valid: ${error.message}`, { code: 'ERR_REDOCS_NO_DIST', hint: 'Rebuild the book.' });
  }
}

function fromAgentIndex(index) {
  return {
    pages: index.pages.map((p) => ({
      id: p.id, title: p.title, kind: p.kind, summary: p.summary || '', exists: Boolean(p.exists),
      entities: p.entities || [], anchors: p.anchors || [],
      sections: p.sections.map((s) => ({ anchor: s.anchor, title: s.title, level: s.level, text: s.text })),
    })),
    entities: index.entities.map((e) => {
      const out = { id: e.id, type: e.type, name: e.name };
      for (const key of ['summary', 'owner', 'tech']) if (e[key] !== undefined) out[key] = e[key];
      out.url = e.url;
      return out;
    }),
  };
}

/** Fallback for books built with chat disabled: the reader's plain search index. */
function fromSearchIndex(entries) {
  const pages = [];
  const entities = [];
  for (const d of entries) {
    if (d.u.startsWith('catalog/')) {
      entities.push({ id: d.h[0], type: d.k, name: d.t, ...(d.x ? { summary: d.x } : {}), url: d.u });
    } else {
      pages.push({
        id: d.u.replace(/\.html$/, ''), title: d.t, kind: d.k, summary: '', exists: true, entities: [], anchors: null,
        sections: [{ anchor: '', title: '', level: 1, text: [...(d.h || []), d.x].join('\n') }],
      });
    }
  }
  return { pages, entities };
}

/**
 * Build one book's search data from its built site folder (the server calls this at ingest).
 * @param {string} siteDir folder with index.html and `<milestone>/agent-index.js` or `search-index.js`
 * @param {{id: string, title: string, milestones: Array<{id: string, current: boolean}>}} manifest redocs-bundle.json
 * @returns {BookSearchData}
 * @throws {RedocsError} ERR_REDOCS_NO_DIST when the site has neither index for the current milestone
 */
export function buildBookSearchData(siteDir, manifest) {
  const milestone = (manifest.milestones.find((m) => m.current) || manifest.milestones[0]).id;
  const agentFile = path.join(siteDir, SITE.agentIndexOut(milestone));
  const searchFile = path.join(siteDir, SITE.searchOut(milestone));
  let parts;
  if (existsSync(agentFile)) parts = fromAgentIndex(readAssignedJson(agentFile, '__REDOCS_AGENT_INDEX'));
  else if (existsSync(searchFile)) parts = fromSearchIndex(readAssignedJson(searchFile, '__REDOCS_SEARCH'));
  else throw new RedocsError(`${toPosix(siteDir)} has no search index for milestone '${milestone}'`, { code: 'ERR_REDOCS_NO_DIST', hint: 'Rebuild the book with `redocs finalize`.' });
  return { version: COLLECTION_SEARCH_VERSION, book: { id: manifest.id, title: manifest.title }, milestone, ...parts };
}

/**
 * Merge the books a reader may see into one searchable index (BM25 statistics span all of them).
 * The result is cached by the query engine per object, so keep it while the reader set is the same.
 * @param {Record<string, BookSearchData>|Map<string, BookSearchData>} books bookId -> search data
 * @param {string[]} [bookIds] restrict to these ids (unknown ids are ignored); default: all
 */
export function mergeForReader(books, bookIds) {
  return merge(books instanceof Map ? Object.fromEntries(books) : books, bookIds);
}

/**
 * Search a merged index. Each result: {book, bookTitle, ref ("book:<id>/page:<pid>#a" or
 * "book:<id>/entity:<eid>"), kind, title, section, page?/anchor? | entity?, path, score, snippet};
 * `path` is relative to the book's site root.
 * @param {object} merged from mergeForReader
 * @param {string} query
 * @param {{k?: number, kind?: string}} [options] k defaults to 20, max 30
 */
export function searchCollection(merged, query, options) {
  return search(merged, query, options);
}

/** Book-site-relative path of an entity's catalog entry when the search data has no url for it. */
export function entityPath(milestone, entity) {
  return entity.url ? `${milestone}/${entity.url}` : `${milestone}/catalog/${entity.type}.html#${encodeURIComponent(entityAnchor(entity.id))}`;
}

export { pagePath };

/** The data file the static portal loads with <script src> (works over file://). */
export function collectionSearchScript(books, { title } = {}) {
  const sorted = Object.fromEntries(Object.keys(books).sort().map((id) => [id, books[id]]));
  return `window.__REDOCS_COLLECTION_SEARCH=${JSON.stringify({ version: COLLECTION_SEARCH_VERSION, title: title || '', books: sorted }).replace(/</g, '\\u003c')};\n`;
}
