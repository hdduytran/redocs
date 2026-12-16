// Public API of the collection core, shared by the static `collection build` and the ReDocs hub.
// Everything here is a pure function over an in-memory list of `{ manifest, siteDir, ... }`
// except buildBookSearchData, which reads one built site (call it once per book version).

export { buildCatalog } from './collection-catalog-model.mjs';
export { buildEntityGraph, entityPortalPage, parseCollectionRef, resolveCollectionRef } from './collection-entity-graph.mjs';
export {
  buildBookSearchData, collectionSearchScript, COLLECTION_SEARCH_VERSION, entityPath, mergeForReader, pagePath, searchCollection,
} from './collection-search-index.mjs';
export { DEFAULT_ALIAS, PORTAL_ASSETS, PORTAL_SEARCH_DATA, renderCollectionPortal } from './render-collection-portal.mjs';
export { extractZip, listZipEntries } from './read-zip-archive-entries.mjs';
export { findSiteRoot, loadBuiltSite } from './load-collection-book-site.mjs';
