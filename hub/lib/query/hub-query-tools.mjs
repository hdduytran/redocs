// The query tools a hub offers over the books one reader may read: the per-book tools of the
// agent query engine (book_map, book_search, ... with a required `book` argument) and three
// cross-book tools (collection_map, collection_search, collection_entity). The same functions
// back POST /api/query/:tool, the HTTP MCP endpoint and the portal's Ask AI panel.
//
// Every call runs against a reader view (collection-reader-view.mjs). A book outside the view is
// reported exactly like a book that does not exist, so no tool reveals a book the reader cannot read.

import '../../../skill/redocs/assets/theme/redocs-query.js';
import { searchCollection } from '../../../skill/redocs/lib/collection/collection-core.mjs';
import { MissingAgentIndexError } from '../portal/book-version-index-cache.mjs';

const { TOOL_SPECS: BOOK_TOOL_SPECS, dispatch } = globalThis.RedocsQuery;
const BOOK_ID = { type: 'string', description: 'Book id, from collection_map or collection_search.' };

const COLLECTION_TOOL_SPECS = [
  {
    name: 'collection_map',
    description: 'Every book you can read on this hub: id, title, summary, team, tags, visibility, milestones and URL. Start here, then use collection_search or the book_* tools with a book id.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'collection_search',
    description: 'Keyword search (BM25, accent-insensitive) across all readable books. Returns book:<id>/page:<page>#<anchor> refs with snippets and URLs. Pass book to search one book.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to search for.' },
        book: BOOK_ID,
        kind: { type: 'string', description: 'Only pages of this kind (or "entity").' },
        k: { type: 'integer', minimum: 1, maximum: 30, description: 'Number of results (default 10).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'collection_entity',
    description: 'A component (service, datastore, ...) across books: every readable book that describes it, with summary, owner and URL.',
    input_schema: { type: 'object', properties: { id: { type: 'string', description: 'Entity id, e.g. "svc:billing".' } }, required: ['id'], additionalProperties: false },
  },
];

/** Book tool specs with `book` (required) and `milestone` added. */
const BOOK_TOOLS = BOOK_TOOL_SPECS.map((t) => ({
  name: t.name,
  description: `${t.description} Pass the book id.`,
  input_schema: {
    ...t.input_schema,
    properties: { book: BOOK_ID, ...t.input_schema.properties, milestone: { type: 'string', description: 'Milestone to read (default: the book\'s current one).' } },
    required: ['book', ...(t.input_schema.required || [])],
  },
}));

/** Every tool, in the shape model APIs take ({name, description, input_schema}). */
export const HUB_TOOL_SPECS = [...COLLECTION_TOOL_SPECS, ...BOOK_TOOLS];
const TOOL_NAMES = new Set(HUB_TOOL_SPECS.map((t) => t.name));

export const HUB_MCP_INSTRUCTIONS = `Read-only tools over the ReDocs system design books you may read on this hub.
1. Call collection_map first, then collection_search to find which book and page answer the question.
2. Use the book_* tools with a book id: book_map, book_outline, then book_read only the sections you need; book_entity for a component, book_changes between milestones.
3. Milestones are architecture states (v1, v2, target), not document versions; say which one you used.
4. Cite facts as book:<id>/page:<page>#<anchor> (or the URL returned). If no book says it, say so; do not guess.`;

export const isHubTool = (name) => TOOL_NAMES.has(name);

const unknownBook = (id) => ({ ok: false, error: `Unknown book '${id}'`, hint: 'Call collection_map for the books you can read.', notFound: true });

function bookSummary(view, b) {
  return {
    id: b.id, title: b.title, summary: b.summary, team: b.team, tags: b.tags, visibility: b.visibility,
    currentMilestone: b.currentMilestone, milestones: b.milestones.map((m) => m.id), entityCount: b.entityCount,
    updatedAt: b.updatedAt, url: view.linkFor(b.id, 'latest'),
  };
}

/** Search results with absolute URLs (book root + site-relative path). */
export function collectionSearch(view, { query, book, kind, k = 10 }) {
  if (typeof query !== 'string' || !query.trim()) return { ok: false, error: 'query is required' };
  if (book !== undefined && (typeof book !== 'string' || !view.entry(book))) return unknownBook(book);
  const n = Math.min(Math.max(Number.parseInt(k, 10) || 10, 1), 30);
  const result = searchCollection(view.merged(book ? [book] : undefined), query, { k: n, kind: typeof kind === 'string' ? kind : undefined });
  if (!result.ok) return result;
  return { ...result, results: result.results.map((r) => ({ ...r, url: view.linkFor(r.book, 'latest') + r.path })) };
}

function bookTool(view, name, args) {
  const { book, milestone, ...input } = args;
  const entry = typeof book === 'string' ? view.entry(book) : null;
  if (!entry) return unknownBook(book);
  const current = (entry.manifest.milestones.find((m) => m.current) || entry.manifest.milestones[0]).id;
  let index;
  try {
    index = view.agentIndex(book, entry.hash, milestone || current);
  } catch (error) {
    if (!(error instanceof MissingAgentIndexError)) throw error;
    return { ok: false, error: error.message, hint: `Milestones: ${entry.manifest.milestones.map((m) => m.id).join(', ')}` };
  }
  return { ...dispatch(index, name, input), book, url: view.linkFor(book, 'latest') };
}

/**
 * Run one tool for a reader view. Returns the tool's JSON answer; `{ok: false, notFound: true}`
 * when the book is not readable (callers answer 404), `null` for an unknown tool name.
 * @param {object} view from collection-reader-view (plus agentIndex(id, hash, milestone))
 * @param {string} name
 * @param {object} args
 */
export function callHubTool(view, name, args = {}) {
  if (!isHubTool(name)) return null;
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (name === 'collection_map') {
    return { ok: true, title: view.title, books: view.catalog.books.map((b) => bookSummary(view, b)) };
  }
  if (name === 'collection_search') return collectionSearch(view, a);
  if (name === 'collection_entity') {
    const entity = view.catalog.entities.find((e) => e.id === a.id);
    if (!entity) return { ok: false, error: `No readable book describes entity '${a.id}'` };
    return { ok: true, id: entity.id, type: entity.type, name: entity.name, books: entity.books.map((b) => ({ ...b, url: view.linkFor(b.book, 'latest') + b.path })) };
  }
  return bookTool(view, name, a);
}
