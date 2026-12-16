// Collection portal pages: home catalog (team/tag/owner filters, stale and version-drift
// badges), team pages, entity pages and the cross-book search page. Pure: returns file contents;
// the static build writes them, a hub serves them. Both decide where books live via linkFor.

import { escapeHtml } from '../shared-helpers.mjs';
import {
  bookHref, PORTAL_ASSETS, PORTAL_SEARCH_DATA, portalHref, portalShell, scriptJson, teamPage,
} from './render-collection-portal-layout.mjs';

export { PORTAL_ASSETS, PORTAL_SEARCH_DATA } from './render-collection-portal-layout.mjs';

/** The alias a portal links to. A hub may also serve tags or `pr-<n>` aliases. */
export const DEFAULT_ALIAS = 'latest';

function badges(book, outFile) {
  const out = [`<span class="rd-badge rd-portal-badge--${escapeHtml(book.visibility)}" title="Who can read it">${escapeHtml(book.visibility)}</span>`];
  if (book.team) out.push(`<a class="rd-badge rd-portal-badge--team" href="${portalHref(outFile, teamPage(book.team))}">team: ${escapeHtml(book.team)}</a>`);
  for (const tag of book.tags) out.push(`<span class="rd-badge">#${escapeHtml(tag)}</span>`);
  if (book.stale) out.push('<span class="rd-badge rd-portal-badge--stale" title="The published site was built from older sources than the repository">stale</span>');
  if (book.versionDrift) out.push(`<span class="rd-badge rd-portal-badge--drift" title="Built with an older ReDocs than other books here">ReDocs ${escapeHtml(book.redocsVersion)}</span>`);
  return out.join(' ');
}

function bookCard(book, outFile, base) {
  const data = `data-team="${escapeHtml(book.team || '')}" data-tags="${escapeHtml(JSON.stringify(book.tags))}" data-owners="${escapeHtml(JSON.stringify(book.owners))}"`;
  const facts = [`milestone ${escapeHtml(book.currentMilestone)}`, `${book.entityCount} entities`];
  if (book.owners.length) facts.push(`owners: ${book.owners.map(escapeHtml).join(', ')}`);
  if (book.updatedAt) facts.push(`updated ${escapeHtml(book.updatedAt)}`);
  if (book.source?.repo) facts.push(`source: ${escapeHtml(book.source.repo)}${book.source.ref ? `@${escapeHtml(book.source.ref)}` : ''}`);
  return `<li class="rd-portal-book" id="book-${escapeHtml(book.id)}" ${data}>
<h3><a href="${bookHref(outFile, base, `${book.currentMilestone}/index.html`)}">${escapeHtml(book.title)}</a> <code>${escapeHtml(book.id)}</code></h3>
${book.summary ? `<p>${escapeHtml(book.summary)}</p>` : ''}
<p class="rd-portal-book__badges">${badges(book, outFile)}</p>
<p class="rd-portal-book__facts rd-muted">${facts.join(' · ')}</p>
</li>`;
}

function bookList(books, outFile, linkFor) {
  if (!books.length) return '<p class="rd-muted">No books.</p>';
  return `<ul class="rd-portal-books">${books.map((b) => bookCard(b, outFile, linkFor(b.id, DEFAULT_ALIAS))).join('\n')}</ul>`;
}

function filterSelect(name, label, groups) {
  if (!groups.length) return '';
  const options = groups.map((g) => `<option value="${escapeHtml(g.name)}">${escapeHtml(g.name)} (${g.books.length})</option>`).join('');
  return `<label>${escapeHtml(label)} <select data-rd-filter="${name}"><option value="">All</option>${options}</select></label>`;
}

function homePage(catalog, linkFor) {
  const outFile = 'index.html';
  const filters = [filterSelect('team', 'Team', catalog.teams), filterSelect('tag', 'Tag', catalog.tags), filterSelect('owner', 'Owner', catalog.owners)].join('\n');
  const body = `<h1>${escapeHtml(catalog.title)}</h1>
<p class="rd-lead">${catalog.books.length} book(s) from ${catalog.teams.length} team(s). Search every book from the box at the top.</p>
${filters.trim() ? `<div class="rd-portal-filters" data-rd-portal-filters hidden>${filters}<span class="rd-portal-filters__count rd-muted" role="status" aria-live="polite"></span></div>` : ''}
${bookList(catalog.books, outFile, linkFor)}
<p class="rd-muted" data-rd-portal-empty hidden>No book matches these filters.</p>`;
  return { path: outFile, content: portalShell({ outFile, title: 'Books', catalog, bodyHtml: body }) };
}

function teamPages(catalog, linkFor) {
  const indexFile = 'teams/index.html';
  const items = catalog.teams.map((t) => `<li><a href="${portalHref(indexFile, teamPage(t.name))}">${escapeHtml(t.name)}</a> <span class="rd-muted">${t.books.length} book(s)</span></li>`).join('');
  const noTeam = catalog.books.filter((b) => !b.team).length;
  const pages = [{
    path: indexFile,
    content: portalShell({ outFile: indexFile, title: 'Teams', catalog, bodyHtml: `<h1>Teams</h1>${items ? `<ul>${items}</ul>` : '<p class="rd-muted">No book names a team yet.</p>'}${noTeam ? `<p class="rd-muted">${noTeam} book(s) have no team.</p>` : ''}` }),
  }];
  for (const team of catalog.teams) {
    const outFile = teamPage(team.name);
    const books = catalog.books.filter((b) => b.team === team.name);
    pages.push({ path: outFile, content: portalShell({ outFile, title: `Team ${team.name}`, catalog, bodyHtml: `<h1>Team ${escapeHtml(team.name)}</h1>\n${bookList(books, outFile, linkFor)}` }) });
  }
  return pages;
}

function entityPages(catalog, linkFor) {
  const indexFile = 'entities/index.html';
  const types = [...new Set(catalog.entities.map((e) => e.type))].sort();
  const sections = types.map((type) => `<h2 id="${escapeHtml(type)}">${escapeHtml(type)}</h2><ul>${catalog.entities.filter((e) => e.type === type)
    .map((e) => `<li><a href="${portalHref(indexFile, e.page)}">${escapeHtml(e.name)}</a> <code>${escapeHtml(e.id)}</code> <span class="rd-muted">${e.books.length} book(s)</span></li>`).join('')}</ul>`).join('\n');
  const pages = [{
    path: indexFile,
    content: portalShell({ outFile: indexFile, title: 'Entities', catalog, bodyHtml: `<h1>Entities</h1>\n<p class="rd-lead">Components described across books, by type.</p>\n${sections || '<p class="rd-muted">No entities.</p>'}` }),
  }];
  for (const entity of catalog.entities) {
    const outFile = entity.page;
    const cards = entity.books.map((ref) => `<section class="rd-entity-card">
<h2><a href="${bookHref(outFile, linkFor(ref.book, DEFAULT_ALIAS), ref.path)}">${escapeHtml(ref.name)}</a> <span class="rd-muted">in ${escapeHtml(ref.bookTitle)}</span></h2>
${ref.summary ? `<p>${escapeHtml(ref.summary)}</p>` : ''}${ref.owner ? `<dl><dt>Owner</dt><dd>${escapeHtml(ref.owner)}</dd></dl>` : ''}
</section>`).join('\n');
    const body = `<h1>${escapeHtml(entity.name)} <code>${escapeHtml(entity.id)}</code></h1>
<p class="rd-lead">${escapeHtml(entity.type)} described by ${entity.books.length} book(s). <a href="${portalHref(outFile, indexFile, entity.type)}">All ${escapeHtml(entity.type)} entities</a></p>
${cards}`;
    pages.push({ path: outFile, content: portalShell({ outFile, title: entity.name, catalog, bodyHtml: body }) });
  }
  return pages;
}

function searchPage(catalog, linkFor) {
  const outFile = 'search.html';
  const links = Object.fromEntries(catalog.books.map((b) => [b.id, bookHref(outFile, linkFor(b.id, DEFAULT_ALIAS), '').replace(/index\.html$/, '')]));
  const options = catalog.books.map((b) => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.title)}</option>`).join('');
  const body = `<h1>Search all books</h1>
<form class="rd-portal-search-form" action="search.html" method="get">
<label>Words <input name="q" type="search" autocomplete="off" data-rd-portal-query></label>
<label>Book <select name="book" data-rd-portal-book><option value="">All books</option>${options}</select></label>
<button type="submit">Search</button>
</form>
<p class="rd-muted" data-rd-portal-status role="status" aria-live="polite">Type words and press Enter.</p>
<ol class="rd-portal-results" data-rd-portal-results></ol>
<script type="application/json" id="rd-portal-book-links">${scriptJson(links)}</script>`;
  const scripts = [PORTAL_SEARCH_DATA, '_redocs/redocs-query.js', '_redocs/redocs-collection-search.js'];
  return { path: outFile, content: portalShell({ outFile, title: 'Search', catalog, bodyHtml: body, scripts }) };
}

/**
 * Render every portal page.
 * @param {{catalog: import('./collection-catalog-model.mjs').Catalog, linkFor: (bookId: string, alias: string) => string}} o
 *   linkFor returns the root of a book's site: portal-relative ("b/<id>/latest/", static) or
 *   absolute ("/b/<id>/latest/", hub). The search page also needs PORTAL_SEARCH_DATA and
 *   PORTAL_ASSETS served next to the pages.
 * @returns {{files: Array<{path: string, content: string}>, assets: Array<{path: string, source: string}>}}
 *   portal-relative paths, sorted
 */
export function renderCollectionPortal({ catalog, linkFor }) {
  if (!catalog || !Array.isArray(catalog.books)) throw new TypeError('renderCollectionPortal: catalog from buildCatalog() is required');
  if (typeof linkFor !== 'function') throw new TypeError('renderCollectionPortal: linkFor(bookId, alias) is required');
  const files = [homePage(catalog, linkFor), ...teamPages(catalog, linkFor), ...entityPages(catalog, linkFor), searchPage(catalog, linkFor)];
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), assets: PORTAL_ASSETS };
}
