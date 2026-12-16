// Catalog model: the list of books a portal shows, grouped by team, tag and owner, with the
// signals a reader needs to judge a book (stale published site, ReDocs version drift).
// Pure function over the in-memory collection; access filtering is the caller's job (the static
// build drops restricted books, a hub passes only the books the reader may read).

import { compareVersions } from '../redocs-version.mjs';
import { normalizeCollection } from '../collection-bundle-manifest.mjs';
import { buildEntityGraph } from './collection-entity-graph.mjs';

/**
 * @typedef {object} CollectionEntry  one book of the collection, as both modes hold it in memory
 * @property {object} manifest redocs-bundle.json (validated)
 * @property {string} [siteDir] extracted built site (not read here)
 * @property {import('./collection-search-index.mjs').BookSearchData} [searchData] enriches entities
 * @property {boolean} [stale] the published site was built from older sources than the book's repo
 * @property {string} [updatedAt] ISO date shown as-is (a hub knows when it received the version)
 *
 * @typedef {object} CatalogBook
 * @property {string} id
 * @property {string} title
 * @property {string} summary
 * @property {string|null} team
 * @property {string[]} tags
 * @property {string[]} owners
 * @property {'public'|'org'|'restricted'} visibility
 * @property {string} redocsVersion
 * @property {boolean} versionDrift built with an older ReDocs than the newest in the catalog
 * @property {boolean} stale
 * @property {string|null} updatedAt
 * @property {string} currentMilestone
 * @property {Array<{id: string, current: boolean}>} milestones
 * @property {string} sourceHash
 * @property {object|null} source manifest.source (repo, ref, commit, pr)
 * @property {number} entityCount
 *
 * @typedef {object} Catalog
 * @property {string} title
 * @property {string|null} latestRedocsVersion
 * @property {CatalogBook[]} books sorted by title, then id
 * @property {Array<{name: string, books: string[]}>} teams sorted by name
 * @property {Array<{name: string, books: string[]}>} tags sorted by name
 * @property {Array<{name: string, books: string[]}>} owners sorted by name
 * @property {import('./collection-entity-graph.mjs').CollectionEntity[]} entities
 */

function groupBy(books, pick) {
  const groups = new Map();
  for (const book of books) {
    for (const name of pick(book)) {
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(book.id);
    }
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, ids]) => ({ name, books: ids }));
}

/**
 * Build the catalog of a collection.
 * @param {CollectionEntry[]} entries
 * @param {{title?: string, latestRedocsVersion?: string}} [options] latestRedocsVersion defaults
 *   to the newest version among the books (a hub may pass the skill version it runs)
 * @returns {Catalog}
 */
export function buildCatalog(entries, { title = 'Documentation', latestRedocsVersion } = {}) {
  const versions = entries.map((e) => e.manifest.redocsVersion).filter(Boolean);
  const latest = latestRedocsVersion || versions.reduce((max, v) => (!max || compareVersions(v, max) > 0 ? v : max), null);
  const books = entries.map(({ manifest, stale, updatedAt }) => {
    const collection = normalizeCollection(manifest.collection);
    const current = manifest.milestones.find((m) => m.current) || manifest.milestones[0];
    return {
      id: manifest.id,
      title: manifest.title,
      summary: manifest.summary || '',
      team: collection.team || null,
      tags: [...(collection.tags || [])].sort(),
      owners: [...(collection.owners || [])].sort(),
      visibility: collection.access.visibility,
      redocsVersion: manifest.redocsVersion,
      versionDrift: Boolean(latest && manifest.redocsVersion && compareVersions(manifest.redocsVersion, latest) < 0),
      stale: Boolean(stale),
      updatedAt: updatedAt || null,
      currentMilestone: current.id,
      milestones: manifest.milestones.map((m) => ({ id: m.id, current: Boolean(m.current) })),
      sourceHash: manifest.sourceHash,
      source: manifest.source || null,
      entityCount: (manifest.entities || []).length,
    };
  }).sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  return {
    title,
    latestRedocsVersion: latest,
    books,
    teams: groupBy(books, (b) => (b.team ? [b.team] : [])),
    tags: groupBy(books, (b) => b.tags),
    owners: groupBy(books, (b) => b.owners),
    entities: buildEntityGraph(entries),
  };
}
