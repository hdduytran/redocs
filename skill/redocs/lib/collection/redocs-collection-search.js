/* ReDocs cross-book search: merges per-book search data (built by
 * lib/collection/collection-search-index.mjs) into ONE index the agent query engine
 * (assets/theme/redocs-query.js, RedocsQuery.search) can rank with BM25, then maps the hits back
 * to `book:<id>/page:<pid>#anchor` refs and book-site-relative paths.
 *
 * Each book is a "chapter" of the merged index and its page/entity ids are prefixed with
 * "<bookId>/". Book ids are slugs, so the first "/" always splits book from page.
 *
 * A classic script on purpose (same reason as redocs-query.js): the static portal loads it with
 * <script src> over file://, Node imports it for its side effect (globalThis.RedocsCollectionSearch).
 * Pure functions: no network, no DOM, no clock. */
(function (root) {
  'use strict';

  var DEFAULT_K = 20;

  function sortedIds(books) {
    return Object.keys(books || {}).sort();
  }

  /**
   * Merge the search data of the books a reader may see into one agent-index-shaped object.
   * `books` maps bookId -> book search data; `bookIds` (optional) limits the merge, and unknown
   * ids are ignored, so a server can pass the reader's allowed ids as they are.
   */
  function mergeForReader(books, bookIds) {
    var wanted = bookIds ? bookIds.slice().sort() : sortedIds(books);
    var merged = {
      version: 1,
      collection: true,
      book: { id: 'collection', title: 'Collection' },
      milestone: { id: 'latest', label: 'latest', status: 'current' },
      milestones: [],
      books: [],
      chapters: [],
      pages: [],
      entities: [],
      changes: [],
    };
    var seen = {};
    wanted.forEach(function (id) {
      var data = books && Object.prototype.hasOwnProperty.call(books, id) ? books[id] : null;
      if (!data || seen[id]) return;
      seen[id] = true;
      merged.books.push({ id: id, title: data.book.title, milestone: data.milestone });
      var chapter = { id: id, title: data.book.title, pages: [] };
      data.pages.forEach(function (p) {
        var page = {};
        for (var key in p) if (Object.prototype.hasOwnProperty.call(p, key)) page[key] = p[key];
        page.id = id + '/' + p.id;
        chapter.pages.push(page.id);
        merged.pages.push(page);
      });
      merged.chapters.push(chapter);
      data.entities.forEach(function (e) {
        var entity = {};
        for (var key in e) if (Object.prototype.hasOwnProperty.call(e, key)) entity[key] = e[key];
        entity.id = id + '/' + e.id;
        entity.pages = [];
        merged.entities.push(entity);
      });
    });
    return merged;
  }

  function splitId(prefixed) {
    var at = prefixed.indexOf('/');
    return { book: prefixed.slice(0, at), rest: prefixed.slice(at + 1) };
  }

  function bookInfo(merged, id) {
    for (var i = 0; i < merged.books.length; i += 1) if (merged.books[i].id === id) return merged.books[i];
    return { id: id, title: id, milestone: '' };
  }

  function findEntity(merged, prefixed) {
    for (var i = 0; i < merged.entities.length; i += 1) if (merged.entities[i].id === prefixed) return merged.entities[i];
    return null;
  }

  /** Path of a page (or section) inside a book's built site, relative to the book root. */
  function pagePath(milestone, pageId, anchor) {
    return milestone + '/' + pageId + '.html' + (anchor ? '#' + encodeURIComponent(anchor) : '');
  }

  /**
   * BM25 search over a merged index. Results carry the book, a cross-book ref and `path`, the
   * target relative to the book's site root (prefix it with the book's URL to link to it).
   * @returns {{ok: boolean, query: string, total: number, results: object[], hint?: string, error?: string}}
   */
  function search(merged, query, options) {
    var engine = root.RedocsQuery;
    if (!engine) return { ok: false, error: 'RedocsQuery is not loaded (load redocs-query.js first)' };
    var o = options || {};
    if (!merged.books.length) return { ok: true, query: String(query), total: 0, results: [], hint: 'No books to search.' };
    var raw = engine.search(merged, query, { k: o.k || DEFAULT_K, kind: o.kind });
    if (!raw.ok) return raw;
    var results = raw.results.map(function (r) {
      if (r.page) {
        var p = splitId(r.page);
        var book = bookInfo(merged, p.book);
        return {
          book: p.book, bookTitle: book.title, kind: r.kind, title: r.title, section: r.section,
          ref: 'book:' + p.book + '/page:' + p.rest + (r.anchor ? '#' + r.anchor : ''),
          page: p.rest, anchor: r.anchor, path: pagePath(book.milestone, p.rest, r.anchor),
          score: r.score, snippet: r.snippet,
        };
      }
      var e = splitId(r.entity);
      var info = bookInfo(merged, e.book);
      var entity = findEntity(merged, r.entity);
      return {
        book: e.book, bookTitle: info.title, kind: r.kind, title: r.title, section: null,
        ref: 'book:' + e.book + '/entity:' + e.rest, entity: e.rest,
        path: entity && entity.url ? info.milestone + '/' + entity.url : info.milestone + '/index.html',
        score: r.score, snippet: r.snippet.split(e.book + '/').join(''), // ids are prefixed only inside the merge
      };
    });
    var out = { ok: true, query: String(query), total: raw.total, results: results };
    if (raw.hint) out.hint = raw.hint;
    return out;
  }

  root.RedocsCollectionSearch = { version: 1, mergeForReader: mergeForReader, search: search, pagePath: pagePath };
}(typeof globalThis !== 'undefined' ? globalThis : this));
