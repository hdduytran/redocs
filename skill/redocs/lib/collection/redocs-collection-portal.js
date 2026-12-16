/* ReDocs collection portal client: catalog filters (team / tag / owner) and the cross-book search
 * page. Works over file://: no network; search data comes from <script src="collection-search-index.js">
 * (window.__REDOCS_COLLECTION_SEARCH) and is ranked by RedocsCollectionSearch (BM25 of the agent
 * query engine). Without JavaScript the catalog still lists every book and team pages still work. */
(function () {
  'use strict';

  function escapeText(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function parseList(value) {
    try {
      var list = JSON.parse(value || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  // ---- catalog filters ------------------------------------------------------------------------
  (function () {
    var bar = document.querySelector('[data-rd-portal-filters]');
    if (!bar) return;
    var selects = Array.prototype.slice.call(bar.querySelectorAll('select[data-rd-filter]'));
    var cards = Array.prototype.slice.call(document.querySelectorAll('.rd-portal-book'));
    var empty = document.querySelector('[data-rd-portal-empty]');
    var count = bar.querySelector('.rd-portal-filters__count');
    bar.hidden = false;

    function apply() {
      var wanted = {};
      selects.forEach(function (s) { wanted[s.getAttribute('data-rd-filter')] = s.value; });
      var shown = 0;
      cards.forEach(function (card) {
        var ok = (!wanted.team || card.getAttribute('data-team') === wanted.team)
          && (!wanted.tag || parseList(card.getAttribute('data-tags')).indexOf(wanted.tag) >= 0)
          && (!wanted.owner || parseList(card.getAttribute('data-owners')).indexOf(wanted.owner) >= 0);
        card.hidden = !ok;
        if (ok) shown += 1;
      });
      if (empty) empty.hidden = shown > 0;
      if (count) count.textContent = shown + ' of ' + cards.length + ' book(s)';
    }
    selects.forEach(function (s) { s.addEventListener('change', apply); });
    apply();
  }());

  // ---- cross-book search page -----------------------------------------------------------------
  (function () {
    var list = document.querySelector('[data-rd-portal-results]');
    if (!list) return;
    var status = document.querySelector('[data-rd-portal-status]');
    var input = document.querySelector('[data-rd-portal-query]');
    var bookSelect = document.querySelector('[data-rd-portal-book]');
    var data = window.__REDOCS_COLLECTION_SEARCH;
    var engine = window.RedocsCollectionSearch;
    var links = {};
    try { links = JSON.parse(document.getElementById('rd-portal-book-links').textContent); } catch (e) { links = {}; }
    if (!data || !engine) {
      status.textContent = 'Search data is not available.';
      return;
    }
    var params = new URLSearchParams(location.search);
    var query = params.get('q') || '';
    var book = params.get('book') || '';
    if (input) input.value = query;
    var header = document.getElementById('rd-portal-q');
    if (header) header.value = query;
    if (bookSelect && links[book]) bookSelect.value = book;
    if (!query.trim()) return;

    var merged = engine.mergeForReader(data.books, links[book] ? [book] : null);
    var found = engine.search(merged, query, { k: 30 });
    if (!found.ok) {
      status.textContent = found.error + (found.hint ? ' ' + found.hint : '');
      return;
    }
    status.textContent = found.results.length
      ? found.results.length + ' result(s) for “' + query + '”' + (found.total > found.results.length ? ' (best ' + found.results.length + ' of ' + found.total + ')' : '')
      : 'No result for “' + query + '”. ' + (found.hint || '');
    list.innerHTML = found.results.map(function (r) {
      var href = (links[r.book] || '') + r.path;
      return '<li class="rd-portal-result"><a href="' + escapeText(href) + '">' + escapeText(r.title)
        + (r.section && r.section !== '(intro)' ? ' › ' + escapeText(r.section) : '') + '</a>'
        + ' <span class="rd-badge">' + escapeText(r.bookTitle) + '</span> <span class="rd-kind">' + escapeText(r.kind || '') + '</span>'
        + '<p class="rd-muted">' + escapeText(r.snippet) + '</p><code class="rd-portal-result__ref">' + escapeText(r.ref) + '</code></li>';
    }).join('');
  }());
}());
