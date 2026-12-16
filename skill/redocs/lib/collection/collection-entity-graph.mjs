// Entities across books: the same entity id (e.g. "svc:billing") described by several books is
// one node, listing each book that describes it. Also parses and resolves cross-book refs
// `book:<id>`, `book:<id>/page:<pid>#<anchor>` and `book:<id>/entity:<eid>`.
// Pure functions over the in-memory collection; no I/O.

import { ID_PATTERNS } from '../shared-helpers.mjs';
import { entityPath, pagePath } from './collection-search-index.mjs';

const currentOf = (manifest) => (manifest.milestones.find((m) => m.current) || manifest.milestones[0]).id;

/**
 * @typedef {object} CollectionEntity
 * @property {string} id entity id
 * @property {string} type
 * @property {string} name display name (from the first book, by book id, that names it)
 * @property {string} page portal-relative page of this entity: "entities/<type>/<name>.html"
 * @property {Array<{book: string, bookTitle: string, name: string, summary?: string, owner?: string, path: string}>} books
 *   `path` is relative to that book's site root (its catalog entry)
 */

/** Portal page of an entity; type and name are both slugs, so this never collides. */
export function entityPortalPage(entityId) {
  const [type, name] = entityId.split(':');
  return `entities/${type}/${name}.html`;
}

/**
 * Merge entities of every book by id.
 * @param {Array<{manifest: object, searchData?: import('./collection-search-index.mjs').BookSearchData}>} entries
 * @returns {CollectionEntity[]} sorted by id; each entity's books sorted by book id
 */
export function buildEntityGraph(entries) {
  const byId = new Map();
  const sorted = [...entries].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  for (const { manifest, searchData } of sorted) {
    const milestone = currentOf(manifest);
    const rich = new Map((searchData?.entities || []).map((e) => [e.id, e]));
    for (const e of manifest.entities || []) {
      if (!ID_PATTERNS.entityId.test(e.id)) continue;
      const detail = rich.get(e.id) || {};
      if (!byId.has(e.id)) byId.set(e.id, { id: e.id, type: e.type, name: e.title, page: entityPortalPage(e.id), books: [] });
      const ref = { book: manifest.id, bookTitle: manifest.title, name: e.title };
      if (detail.summary) ref.summary = detail.summary;
      if (detail.owner) ref.owner = detail.owner;
      ref.path = entityPath(milestone, { ...e, url: detail.url });
      byId.get(e.id).books.push(ref);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Parse a cross-book ref.
 * @returns {{book: string, kind: 'book'|'page'|'entity', page?: string, anchor?: string, entity?: string}|null}
 *   null when the text is not a well-formed ref
 */
export function parseCollectionRef(ref) {
  const m = /^book:([a-z0-9][a-z0-9-]*)(?:\/(page|entity):([^#\s]+)(?:#([^\s]*))?)?$/.exec(String(ref || '').trim());
  if (!m) return null;
  const [, book, kind, target, anchor] = m;
  if (!kind) return { book, kind: 'book' };
  if (kind === 'entity') return ID_PATTERNS.entityId.test(target) && anchor === undefined ? { book, kind, entity: target } : null;
  if (!ID_PATTERNS.pageId.test(target)) return null;
  return { book, kind, page: target, anchor: anchor || '' };
}

/**
 * Resolve a cross-book ref against the catalog the reader can see. A book missing from the
 * catalog is "unknown", never "forbidden", so callers can answer 404 without leaking existence.
 * @param {string} ref
 * @param {{catalog: {books: Array<{id: string, currentMilestone: string}>},
 *   searchData?: Record<string, import('./collection-search-index.mjs').BookSearchData>}} context
 *   searchData (optional) also validates that the page / anchor / entity exists
 * @returns {{ok: true, book: string, kind: string, page?: string, anchor?: string, entity?: string, path: string}
 *   | {ok: false, error: string}} `path` is relative to the book's site root
 */
export function resolveCollectionRef(ref, { catalog, searchData } = {}) {
  const parsed = parseCollectionRef(ref);
  if (!parsed) return { ok: false, error: `Not a cross-book ref: '${ref}' (expected book:<id>/page:<page-id>#<anchor>)` };
  const book = catalog.books.find((b) => b.id === parsed.book);
  if (!book) return { ok: false, error: `Unknown book '${parsed.book}'` };
  const data = searchData?.[parsed.book];
  if (parsed.kind === 'book') return { ok: true, ...parsed, path: `${book.currentMilestone}/index.html` };
  if (parsed.kind === 'entity') {
    const entity = data?.entities.find((e) => e.id === parsed.entity);
    if (data && !entity) return { ok: false, error: `Unknown entity '${parsed.entity}' in book '${parsed.book}'` };
    const type = entity?.type || parsed.entity.split(':')[0];
    return { ok: true, ...parsed, path: entityPath(book.currentMilestone, { id: parsed.entity, type, url: entity?.url }) };
  }
  if (data) {
    const page = data.pages.find((p) => p.id === parsed.page);
    if (!page || !page.exists) return { ok: false, error: `Unknown page '${parsed.page}' in book '${parsed.book}'` };
    if (parsed.anchor && Array.isArray(page.anchors) && !page.anchors.includes(parsed.anchor) && !page.sections.some((s) => s.anchor === parsed.anchor)) {
      return { ok: false, error: `No anchor '#${parsed.anchor}' on page '${parsed.page}' in book '${parsed.book}'` };
    }
  }
  return { ok: true, ...parsed, path: pagePath(book.currentMilestone, parsed.page, parsed.anchor) };
}
