// What one reader sees of the collection: the books canRead() allows, at their `latest` alias, as
// collection-core entries, plus the catalog, the merged search index and the rendered portal.
// Everything downstream (portal, search API, query tools, MCP) starts from this view, so access
// is decided in exactly one place. Views are cached by the exact set of (book, version, access)
// they contain: readers with the same rights share one view, and any publish, alias move or
// access change produces a new key.

import { normalizeCollection } from '../../../skill/redocs/lib/collection-bundle-manifest.mjs';
import {
  buildCatalog, collectionSearchScript, mergeForReader, renderCollectionPortal,
} from '../../../skill/redocs/lib/collection/collection-core.mjs';
import { REDOCS_VERSION } from '../../../skill/redocs/lib/redocs-version.mjs';
import { createLruCache } from './bounded-lru-cache.mjs';

const VIEW_ENTRIES = 64;

/**
 * @param {object} hub context from createHubServer (catalog, files, canRead, config, indexes)
 */
export function createCollectionReaderViews(hub) {
  const views = createLruCache(VIEW_ENTRIES);

  /** Absolute root URL of a book alias; on booksHost when the hub splits origins. */
  const linkFor = (id, alias) => `${hub.config.booksHost || ''}/b/${id}/${alias}/`;

  /** Readable books with a `latest` alias, as collection entries (access from the hub, not the bundle). */
  function readableEntries(viewer) {
    const entries = [];
    for (const book of hub.catalog.listBooks()) {
      if (!hub.canRead(viewer, book)) continue;
      const latest = hub.catalog.listAliases(book.id).find((a) => a.name === 'latest');
      if (!latest) continue;
      const version = hub.catalog.getVersion(book.id, latest.sourceHash);
      if (!version) continue;
      const manifest = { ...version.manifest, collection: { ...normalizeCollection(version.manifest.collection), access: book.access } };
      entries.push({
        hash: latest.sourceHash,
        manifest,
        siteDir: hub.files.versionDir(book.id, latest.sourceHash),
        searchData: hub.indexes.searchData(book.id, latest.sourceHash, version.manifest) || undefined,
        updatedAt: latest.updatedAt.slice(0, 10),
      });
    }
    return entries;
  }

  /**
   * The view for a viewer (null = anonymous).
   * @returns {{entries: object[], catalog: object, title: string, linkFor: Function,
   *   searchBooks: Record<string, object>, merged(bookIds?: string[]): object,
   *   portal(): Map<string, string>, searchScript(): string, entry(id: string): object|undefined,
 *   agentIndex(id: string, hash: string, milestone: string): object}}
   */
  function viewFor(viewer) {
    const entries = readableEntries(viewer);
    const title = hub.config.title;
    const key = JSON.stringify([title, hub.config.booksHost, entries.map((e) => [e.manifest.id, e.hash, e.manifest.collection.access, e.updatedAt])]);
    return views.getOrCreate(key, () => {
      const catalog = buildCatalog(entries, { title, latestRedocsVersion: REDOCS_VERSION });
      const searchBooks = Object.fromEntries(entries.filter((e) => e.searchData).map((e) => [e.manifest.id, e.searchData]));
      const mergedById = new Map();
      let portal = null;
      let script = null;
      return {
        entries,
        catalog,
        title,
        linkFor,
        searchBooks,
        entry: (id) => entries.find((e) => e.manifest.id === id),
        agentIndex: hub.indexes.agentIndex,
        /** Merged index over all readable books, or over `bookIds` (unreadable ids are ignored). */
        merged(bookIds) {
          const cacheKey = bookIds ? [...bookIds].sort().join(',') : '*';
          if (!mergedById.has(cacheKey)) mergedById.set(cacheKey, mergeForReader(searchBooks, bookIds));
          return mergedById.get(cacheKey);
        },
        /** Portal pages: portal-relative path -> HTML. */
        portal() {
          if (!portal) portal = new Map(renderCollectionPortal({ catalog, linkFor }).files.map((f) => [f.path, f.content]));
          return portal;
        },
        searchScript() {
          if (script === null) script = collectionSearchScript(searchBooks, { title });
          return script;
        },
      };
    });
  }

  return { viewFor, linkFor };
}
