// Chrome of every collection portal page (header with cross-book search, sidebar, main) and the
// URL helpers the portal pages share. Portal-internal links are relative to the page, so the
// portal opens over file://; links to books come from the caller's linkFor(bookId, alias), which
// may be portal-relative ("b/payments/latest/") or absolute ("/b/payments/latest/").

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml } from '../shared-helpers.mjs';
import { relativeHref } from '../site-paths-and-urls.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const theme = path.join(here, '..', '..', 'assets', 'theme');

/** Static files every portal needs: portal-relative path -> absolute source file to copy/serve. */
export const PORTAL_ASSETS = [
  { path: '_redocs/redocs.css', source: path.join(theme, 'redocs.css') },
  { path: '_redocs/redocs.js', source: path.join(theme, 'redocs.js') },
  { path: '_redocs/redocs-query.js', source: path.join(theme, 'redocs-query.js') },
  { path: '_redocs/redocs-collection-search.js', source: path.join(here, 'redocs-collection-search.js') },
  { path: '_redocs/redocs-collection-portal.js', source: path.join(here, 'redocs-collection-portal.js') },
  { path: '_redocs/redocs-collection-portal.css', source: path.join(here, 'redocs-collection-portal.css') },
];

/** Portal-relative path of the cross-book search data (`window.__REDOCS_COLLECTION_SEARCH`). */
export const PORTAL_SEARCH_DATA = 'collection-search-index.js';

/** Portal-relative path of a team page. Team names are slugs (schema), so they are file-safe. */
export const teamPage = (team) => `teams/${team}.html`;

const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:|\/)/i;

/**
 * Href from a portal page to `rest` inside a book's site.
 * @param {string} outFile portal-relative path of the page being written
 * @param {string} base linkFor(bookId, alias): portal-relative or absolute book root
 * @param {string} [rest] book-site-relative path, may carry an already-encoded "#anchor"; default index.html
 */
export function bookHref(outFile, base, rest = '') {
  const hashAt = rest.indexOf('#');
  // Over file:// a folder URL shows a directory listing, so the book root means its index.html.
  const file = (hashAt >= 0 ? rest.slice(0, hashAt) : rest) || 'index.html';
  const hash = hashAt >= 0 ? rest.slice(hashAt) : '';
  const root = base.endsWith('/') ? base : `${base}/`;
  if (ABSOLUTE.test(root)) return `${root}${encodeURI(file)}${hash}`;
  const rel = path.posix.relative(path.posix.dirname(outFile), path.posix.join(root, file));
  return `${encodeURI(rel)}${hash}`;
}

/** Href between two portal pages. */
export const portalHref = (outFile, target, hash) => relativeHref(outFile, target, hash);

/** JSON safe to place inside a <script> element. */
export const scriptJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

function sidebar(outFile, catalog, active) {
  const link = (target, label) => `<li><a href="${portalHref(outFile, target)}"${target === active ? ' aria-current="page" class="is-active"' : ''}>${escapeHtml(label)}</a></li>`;
  const teams = catalog.teams.map((t) => link(teamPage(t.name), `${t.name} (${t.books.length})`)).join('');
  return `<nav class="rd-nav" id="rd-nav" aria-label="Portal">
<ul>
<li class="rd-nav__chapter"><span class="rd-nav__chapter-title">Collection</span><ul>${link('index.html', `All books (${catalog.books.length})`)}${link('entities/index.html', `Entities (${catalog.entities.length})`)}${link('search.html', 'Search')}</ul></li>
${teams ? `<li class="rd-nav__chapter"><span class="rd-nav__chapter-title">Teams</span><ul>${link('teams/index.html', 'All teams')}${teams}</ul></li>` : ''}
</ul>
</nav>`;
}

/**
 * One portal page.
 * @param {{outFile: string, title: string, catalog: import('./collection-catalog-model.mjs').Catalog,
 *   bodyHtml: string, scripts?: string[], query?: string}} o scripts are portal-relative paths loaded
 *   after the theme (before the portal client)
 */
export function portalShell(o) {
  const { outFile, catalog } = o;
  const asset = (p) => portalHref(outFile, p);
  const scripts = [...(o.scripts || []), '_redocs/redocs.js', '_redocs/redocs-collection-portal.js'];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="ReDocs">
<title>${escapeHtml(o.title)} · ${escapeHtml(catalog.title)}</title>
<script>try{var t=localStorage.getItem('redocs-theme');if(t)document.documentElement.dataset.theme=t;}catch(e){}</script>
<link rel="stylesheet" href="${asset('_redocs/redocs.css')}">
<link rel="stylesheet" href="${asset('_redocs/redocs-collection-portal.css')}">
</head>
<body class="rd-portal">
<a class="rd-skip" href="#rd-main">Skip to content</a>
<header class="rd-header">
  <button class="rd-menu" type="button" aria-controls="rd-nav" aria-expanded="false" aria-label="Toggle navigation">☰</button>
  <a class="rd-brand" href="${asset('index.html')}">${escapeHtml(catalog.title)}</a>
  <form class="rd-search rd-portal-search" role="search" action="${asset('search.html')}" method="get">
    <label class="rd-visually-hidden" for="rd-portal-q">Search all books</label>
    <input id="rd-portal-q" name="q" type="search" placeholder="Search all books…" autocomplete="off" value="${escapeHtml(o.query || '')}">
  </form>
  <button class="rd-theme" type="button" aria-label="Toggle dark mode">◐</button>
</header>
<div class="rd-layout rd-layout--wide">
${sidebar(outFile, catalog, outFile)}
<main id="rd-main" class="rd-main" tabindex="-1">
<article class="rd-article">
${o.bodyHtml}
</article>
</main>
</div>
${scripts.map((s) => `<script src="${asset(s)}"></script>`).join('\n')}
</body>
</html>
`;
}
