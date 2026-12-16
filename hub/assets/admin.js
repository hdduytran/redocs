// Hub admin page client over the admin JSON API (/api/admin/*). Entra: the admin's session cookie
// plus the x-redocs-hub CSRF header. Auth mode none: REDOCS_HUB_ADMIN_TOKEN typed into the page
// (kept in sessionStorage for this tab only). Every value is written with textContent.
(function () {
  'use strict';
  var root = document.getElementById('admin');
  if (!root) return;
  var mode = root.getAttribute('data-mode');
  var TOKEN_KEY = 'redocs-hub-admin-token';

  function token() { try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function headers(json) {
    var h = { 'x-redocs-hub': '1' };
    if (mode === 'none') h.authorization = 'Bearer ' + token();
    if (json) h['content-type'] = 'application/json';
    return h;
  }
  async function api(method, url, body) {
    var res = await fetch(url, { method: method, credentials: 'same-origin', headers: headers(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 204) return null;
    var json = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(json.error || ('HTTP ' + res.status));
    return json;
  }
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { if (k === 'text') node.textContent = attrs[k]; else node.setAttribute(k, attrs[k]); });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }
  function button(label, onClick) {
    var b = el('button', { type: 'button', text: label });
    b.addEventListener('click', function () { onClick().then(load, function (e) { status(e.message, true); }); });
    return b;
  }
  var statusEl = el('p', { role: 'status', class: 'muted' });
  function status(text, error) { statusEl.textContent = text; statusEl.style.color = error ? '#cf222e' : ''; }

  function lockAccess(book) {
    var visibility = window.prompt('Lock access of ' + book.id + ': public, org or restricted', book.access.visibility);
    if (!visibility) return Promise.resolve();
    var teams = visibility === 'restricted' ? window.prompt('Teams (comma separated)', (book.access.teams || []).join(',')) || '' : '';
    var users = visibility === 'restricted' ? window.prompt('Users (emails, comma separated)', (book.access.users || []).join(',')) || '' : '';
    var list = function (s) { return s.split(',').map(function (x) { return x.trim(); }).filter(Boolean); };
    return api('PUT', '/api/admin/books/' + book.id + '/access', { locked: true, access: { visibility: visibility.trim(), teams: list(teams), users: list(users) } });
  }

  function bookRow(book) {
    var aliases = el('td', {}, book.aliases.map(function (a) {
      return el('div', {}, [a.name + ' → ' + a.sourceHash.slice(7, 19) + ' ', button('delete', function () {
        if (!window.confirm('Delete alias ' + a.name + ' of ' + book.id + '?')) return Promise.resolve();
        return api('DELETE', '/api/admin/books/' + book.id + '/aliases/' + encodeURIComponent(a.name));
      })]);
    }));
    var versions = el('td', {}, book.versions.map(function (v) {
      return el('div', {}, [v.sourceHash.slice(7, 19) + ' ' + v.createdAt.slice(0, 10) + (v.aliases.length ? ' (' + v.aliases.join(', ') + ')' : ' '), v.aliases.length ? null : button('delete', function () {
        if (!window.confirm('Delete version ' + v.sourceHash + ' of ' + book.id + '? Its files are removed.')) return Promise.resolve();
        return api('DELETE', '/api/admin/books/' + book.id + '/versions/' + encodeURIComponent(v.sourceHash));
      })]);
    }));
    var access = book.access.visibility + (book.access.teams ? ' teams: ' + book.access.teams.join(', ') : '') + (book.access.users ? ' users: ' + book.access.users.join(', ') : '') + (book.accessLocked ? ' (locked)' : '');
    var actions = el('td', {}, [
      button(book.accessLocked ? 'Change lock' : 'Lock access', function () { return lockAccess(book); }),
      book.accessLocked ? button('Unlock', function () { return api('PUT', '/api/admin/books/' + book.id + '/access', { locked: false }); }) : null,
      button('Transfer repo', function () {
        var repo = window.prompt('New owning repo for ' + book.id + ' (github:owner/name or gitlab:host/group/name)', book.repo);
        return repo ? api('PUT', '/api/admin/books/' + book.id + '/repo', { repo: repo }) : Promise.resolve();
      }),
    ]);
    var warn = book.warnings.length ? el('div', { class: 'muted', text: '⚠ ' + book.warnings.join('; ') }) : null;
    return el('tr', {}, [el('td', {}, [el('a', { href: '/b/' + book.id + '/', text: book.id }), el('div', { text: book.title }), warn]), el('td', { text: book.repo }), el('td', { text: access }), aliases, versions, actions]);
  }

  async function load() {
    var data = await api('GET', '/api/admin/books');
    var audit = await api('GET', '/api/admin/audit?limit=50');
    var content = document.getElementById('admin-content');
    content.textContent = '';
    data.warnings.forEach(function (w) { content.appendChild(el('p', { class: 'muted', text: '⚠ ' + w })); });
    var publicBooks = data.books.filter(function (b) { return b.access.visibility === 'public'; }).map(function (b) { return b.id; });
    content.appendChild(el('p', { text: data.books.length + ' book(s). Public (readable without sign-in): ' + (publicBooks.join(', ') || 'none') + '.' }));
    content.appendChild(el('table', {}, [
      el('thead', {}, [el('tr', {}, ['Book', 'Repo', 'Access', 'Aliases', 'Versions', ''].map(function (h) { return el('th', { text: h }); }))]),
      el('tbody', {}, data.books.map(bookRow)),
    ]));
    content.appendChild(el('h2', { text: 'Audit (latest 50)' }));
    content.appendChild(el('table', {}, [el('tbody', {}, audit.entries.map(function (e) {
      return el('tr', {}, [e.at.slice(0, 19).replace('T', ' '), e.actor, e.action, e.bookId || '', JSON.stringify(e.detail)].map(function (t) { return el('td', { text: t }); }));
    }))]));
    status('Loaded.');
  }

  root.appendChild(statusEl);
  if (mode === 'none') {
    var input = el('input', { type: 'password', autocomplete: 'off', 'aria-label': 'Admin token' });
    input.value = token();
    var form = el('form', {}, [el('label', {}, ['Admin token (REDOCS_HUB_ADMIN_TOKEN) ', input]), el('button', { text: 'Use token' })]);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      try { sessionStorage.setItem(TOKEN_KEY, input.value.trim()); } catch (e) { /* ignore */ }
      load().catch(function (e) { status(e.message, true); });
    });
    root.insertBefore(form, statusEl);
  }
  root.appendChild(el('div', { id: 'admin-content' }));
  if (mode !== 'none' || token()) load().catch(function (e) { status(e.message, true); });
}());
