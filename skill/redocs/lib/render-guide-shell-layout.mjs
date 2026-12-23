// The chrome of a guide book: header with search and role filter, contents, page, previous/next.
// None of the design-book tools (milestones, page kinds, comments, copy for AI) reach the reader.
// Pure function of its inputs, like render-page-shell-layout.mjs, which hands guide books over to it.

import { audienceLabels, guideLabels, readingOrder } from './guide-layout-options.mjs';
import { escapeHtml } from './shared-helpers.mjs';
import { relativeHref, SITE } from './site-paths-and-urls.mjs';

function contents({ book, milestone, outFile }, t) {
  const chapters = (book.config.chapters || []).map((chapter) => {
    const pages = chapter.pages.filter((id) => book.pages.has(id)).map((id) => {
      const target = SITE.pageOut(milestone, id);
      const { meta } = book.pages.get(id);
      return `<li data-rd-audiences="${escapeHtml((meta.audiences || []).join(' '))}"><a href="${relativeHref(outFile, target)}"${target === outFile ? ' aria-current="page" class="is-active"' : ''}>${escapeHtml(meta.title)}</a></li>`;
    }).join('');
    return `<li class="rd-nav__chapter"><span class="rd-nav__chapter-title">${escapeHtml(chapter.title)}</span><ul>${pages}</ul></li>`;
  }).join('');
  const audiences = book.config.audiences || [];
  const filter = audiences.length
    ? `<label class="rd-audience">${escapeHtml(t.audience)}<select id="rd-audience"><option value="">${escapeHtml(t.allAudiences)}</option>${audiences.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.label)}</option>`).join('')}</select></label>`
    : '';
  return `<nav class="rd-nav" id="rd-nav" aria-label="${escapeHtml(t.contents)}">${filter}<ul>${chapters}</ul></nav>`;
}

function toc(headings, t) {
  const items = (headings || []).filter((h) => h.level === 2 || h.level === 3);
  if (items.length < 2) return '';
  return `<aside class="rd-toc" aria-label="${escapeHtml(t.onThisPage)}"><p class="rd-toc__title">${escapeHtml(t.onThisPage)}</p><ul>${items
    .map((h) => `<li class="rd-toc__l${h.level}"><a href="#${encodeURIComponent(h.id)}">${escapeHtml(h.text)}</a></li>`).join('')}</ul></aside>`;
}

function pager({ book, milestone, outFile, page }, t) {
  if (!page) return '';
  const order = readingOrder(book);
  const at = order.indexOf(page.id);
  if (at < 0) return '';
  const link = (id, label, side) => (id
    ? `<a class="rd-pager__${side}" rel="${side}" href="${relativeHref(outFile, SITE.pageOut(milestone, id))}"><small>${escapeHtml(label)}</small>${escapeHtml(book.pages.get(id).meta.title)}</a>`
    : '');
  return `<nav class="rd-pager" aria-label="${escapeHtml(t.pageNav)}">${link(order[at - 1], t.previous, 'prev')}${link(order[at + 1], t.next, 'next')}</nav>`;
}

/** @param {object} o see renderShell(); `page` is the loader page, absent on the home page */
export function renderGuideShell(o) {
  const { book, milestone, outFile, page } = o;
  const t = guideLabels(book.config);
  const version = book.milestones.find((m) => m.id === milestone);
  const search = relativeHref(outFile, SITE.searchOut(milestone));
  const home = SITE.homeOut(milestone);
  const depth = outFile.split('/').length - 2;
  const audiences = audienceLabels(book, page);
  const context = audiences.length ? `<p class="rd-context rd-muted">${escapeHtml(t.forAudience)}: ${escapeHtml(audiences.join(', '))}</p>` : '';
  const footer = [
    version ? `${escapeHtml(t.appliesTo)}: ${escapeHtml(version.label)}` : '',
    page?.meta.updated ? `${escapeHtml(t.updated)}: <time datetime="${escapeHtml(page.meta.updated)}">${escapeHtml(page.meta.updated.split('-').reverse().join('/'))}</time>` : '',
  ].filter(Boolean).join(' · ');
  return `<!doctype html>
<html lang="${escapeHtml(book.config.language || 'en')}" class="rd-guide">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(outFile === home ? book.config.title : `${o.title} · ${book.config.title}`)}</title>
<script>try{var t=localStorage.getItem('redocs-theme');if(t)document.documentElement.dataset.theme=t;}catch(e){}</script>
<link rel="stylesheet" href="${relativeHref(outFile, SITE.themeCss)}">
<link rel="stylesheet" href="${relativeHref(outFile, SITE.guideCss)}">
</head>
<body>
<a class="rd-skip" href="#rd-main">${escapeHtml(t.skip)}</a>
<header class="rd-header">
  <button class="rd-menu" type="button" aria-controls="rd-nav" aria-expanded="false" aria-label="${escapeHtml(t.menu)}">☰</button>
  <a class="rd-brand" href="${relativeHref(outFile, home)}">${escapeHtml(book.config.title)}</a>
  <div class="rd-search" role="search">
    <label class="rd-visually-hidden" for="rd-search-input">${escapeHtml(t.search)}</label>
    <input id="rd-search-input" type="search" placeholder="${escapeHtml(t.searchHint)}" autocomplete="off" data-base="${'../'.repeat(depth)}" data-no-results="${escapeHtml(t.noResults)}" aria-controls="rd-search-results">
    <ul id="rd-search-results" class="rd-search__results" role="listbox" hidden></ul>
  </div>
  <button class="rd-theme" type="button" aria-label="${escapeHtml(t.theme)}">◐</button>
</header>
<div class="rd-layout">
${contents(o, t)}
<main id="rd-main" class="rd-main" tabindex="-1">
  ${context}
  <article class="rd-article">
${o.bodyHtml}
  </article>
  ${pager(o, t)}
  ${footer ? `<footer class="rd-page-footer rd-muted">${footer}</footer>` : ''}
</main>
${toc(o.headings, t)}
</div>
<script src="${search}"></script>
<script src="${relativeHref(outFile, SITE.guideJs)}"></script>
<script src="${relativeHref(outFile, SITE.themeJs)}"></script>
</body>
</html>
`;
}

/** Home of a guide: what it covers, chapter by chapter. */
export function buildGuideHomePage(book, milestone) {
  const outFile = SITE.homeOut(milestone);
  const chapters = (book.config.chapters || []).map((chapter) => {
    const pages = chapter.pages.filter((id) => book.pages.has(id)).map((id) => {
      const { meta } = book.pages.get(id);
      return `<li data-rd-audiences="${escapeHtml((meta.audiences || []).join(' '))}"><a href="${relativeHref(outFile, SITE.pageOut(milestone, id))}">${escapeHtml(meta.title)}</a>${meta.summary ? `<p>${escapeHtml(meta.summary)}</p>` : ''}</li>`;
    }).join('');
    return `<section class="rd-home__chapter"><h2>${escapeHtml(chapter.title)}</h2><ul>${pages}</ul></section>`;
  }).join('\n');
  const { title, subtitle, description } = book.config;
  const bodyHtml = `<h1>${escapeHtml(title)}</h1>
${subtitle ? `<p class="rd-lead">${escapeHtml(subtitle)}</p>` : ''}
${description ? `<p>${escapeHtml(description)}</p>` : ''}
${chapters}`;
  return { outFile, html: renderGuideShell({ book, milestone, outFile, title: guideLabels(book.config).home, bodyHtml, headings: [] }) };
}
