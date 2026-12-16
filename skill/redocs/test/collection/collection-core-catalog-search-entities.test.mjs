// Collection core: catalog model, per-book search data + reader-scoped merge, entity graph and
// cross-book refs, portal rendering, and zip extraction. Pure functions over built fixture books.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildBundleManifest } from '../../lib/collection-bundle-manifest.mjs';
import {
  buildBookSearchData, buildCatalog, extractZip, loadBuiltSite, mergeForReader, parseCollectionRef,
  renderCollectionPortal, resolveCollectionRef, searchCollection,
} from '../../lib/collection/collection-core.mjs';
import { packBook } from '../../lib/command-pack-book-zip.mjs';
import { loadBook } from '../../lib/load-book-from-directory.mjs';
import { tempDir } from '../helpers/make-temp-book.mjs';
import { collectionBook, siteOf } from './collection-core-fixtures.mjs';

function entryOf(dir, extra = {}) {
  const manifest = buildBundleManifest(loadBook(dir));
  const siteDir = siteOf(dir);
  return { manifest, siteDir, searchData: buildBookSearchData(siteDir, manifest), ...extra };
}

const alpha = entryOf(collectionBook('alpha', { title: 'Alpha', collection: { team: 'payments', tags: ['core', 'billing'], owners: ['a@acme.com'], access: { visibility: 'public' } } }));
const beta = entryOf(collectionBook('beta', { title: 'Beta', redocsVersion: '0.3.0', collection: { team: 'search', tags: ['core'] } }), { stale: true, updatedAt: '2026-12-01' });
const gamma = entryOf(collectionBook('gamma', { title: 'Gamma', collection: { access: { visibility: 'restricted', teams: ['secret'] } } }));
const all = [alpha, beta, gamma];
const searchData = Object.fromEntries(all.map((e) => [e.manifest.id, e.searchData]));

test('catalog: groups by team/tag/owner, flags stale and version drift, merges entities', () => {
  const catalog = buildCatalog(all, { title: 'Acme' });
  assert.deepEqual(catalog.books.map((b) => b.id), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(catalog.teams, [{ name: 'payments', books: ['alpha'] }, { name: 'search', books: ['beta'] }]);
  assert.deepEqual(catalog.tags, [{ name: 'billing', books: ['alpha'] }, { name: 'core', books: ['alpha', 'beta'] }]);
  assert.deepEqual(catalog.owners, [{ name: 'a@acme.com', books: ['alpha'] }]);
  const beta1 = catalog.books.find((b) => b.id === 'beta');
  assert.equal(beta1.visibility, 'org');
  assert.equal(beta1.stale, true);
  assert.equal(beta1.updatedAt, '2026-12-01');
  assert.equal(beta1.versionDrift, true);
  assert.equal(catalog.books.find((b) => b.id === 'alpha').versionDrift, false);
  assert.equal(catalog.latestRedocsVersion, alpha.manifest.redocsVersion);
  const gateway = catalog.entities.find((e) => e.id === 'svc:gateway');
  assert.deepEqual(gateway.books.map((b) => b.book), ['alpha', 'beta', 'gamma']);
  assert.equal(gateway.page, 'entities/svc/gateway.html');
  assert.equal(gateway.books[0].summary, 'Gateway as seen by alpha');
  assert.equal(gateway.books[0].path, 'v1/catalog/service.html#svc-gateway');
  assert.deepEqual(buildCatalog(all), buildCatalog([gamma, alpha, beta]), 'order of entries does not matter');
});

test('search data comes from the built site; merge is scoped to the reader', () => {
  assert.equal(alpha.searchData.milestone, 'v1');
  assert.ok(alpha.searchData.pages.some((p) => p.id === 'vision/why' && p.anchors.includes('unique-part')));
  const reader = mergeForReader(searchData, ['alpha', 'beta', 'nope']);
  assert.deepEqual(reader.books.map((b) => b.id), ['alpha', 'beta']);
  const hit = searchCollection(reader, 'alphaword');
  assert.equal(hit.ok, true);
  assert.ok(hit.results.length && hit.results.every((r) => r.book === 'alpha' && r.bookTitle === 'Alpha'));
  const section = hit.results.find((r) => r.anchor === 'unique-part');
  assert.equal(section.ref, 'book:alpha/page:vision/why#unique-part');
  assert.equal(section.path, 'v1/vision/why.html#unique-part');
  assert.equal(searchCollection(reader, 'gammaword').results.length, 0, 'restricted book is not searchable for this reader');
  assert.ok(searchCollection(mergeForReader(searchData), 'gammaword').results.length > 0);
  const entity = searchCollection(reader, 'Gateway as seen by beta').results.find((r) => r.entity);
  assert.equal(entity.ref, 'book:beta/entity:svc:gateway');
  assert.doesNotMatch(entity.snippet, /beta\//);
  assert.equal(entity.path, 'v1/catalog/service.html#svc-gateway');
  assert.equal(searchCollection(mergeForReader(new Map(Object.entries(searchData)), []), 'alphaword').results.length, 0);
});

test('cross-book refs parse and resolve only against the books the reader sees', () => {
  assert.deepEqual(parseCollectionRef('book:alpha/page:vision/why#unique-part'), { book: 'alpha', kind: 'page', page: 'vision/why', anchor: 'unique-part' });
  assert.deepEqual(parseCollectionRef('book:alpha/entity:svc:gateway'), { book: 'alpha', kind: 'entity', entity: 'svc:gateway' });
  assert.deepEqual(parseCollectionRef('book:alpha'), { book: 'alpha', kind: 'book' });
  for (const bad of ['page:vision/why', 'book:Alpha', 'book:a/page:../x', 'book:a/entity:nope']) assert.equal(parseCollectionRef(bad), null, bad);
  const catalog = buildCatalog([alpha, beta]);
  const ok = resolveCollectionRef('book:alpha/page:vision/why#unique-part', { catalog, searchData });
  assert.deepEqual(ok, { ok: true, book: 'alpha', kind: 'page', page: 'vision/why', anchor: 'unique-part', path: 'v1/vision/why.html#unique-part' });
  assert.equal(resolveCollectionRef('book:alpha/entity:svc:gateway', { catalog, searchData }).path, 'v1/catalog/service.html#svc-gateway');
  assert.match(resolveCollectionRef('book:gamma/page:vision/why', { catalog, searchData }).error, /Unknown book 'gamma'/);
  assert.match(resolveCollectionRef('book:alpha/page:vision/why#nope', { catalog, searchData }).error, /No anchor/);
  assert.match(resolveCollectionRef('book:alpha/page:nope', { catalog, searchData }).error, /Unknown page/);
  assert.equal(resolveCollectionRef('book:alpha/page:nope', { catalog }).ok, true, 'without search data only the book is checked');
});

test('portal renderer: pages for home, teams, entities and search; linkFor decides book URLs', () => {
  const catalog = buildCatalog([alpha, beta], { title: 'Acme <docs>' });
  const relative = renderCollectionPortal({ catalog, linkFor: (id) => `b/${id}/latest/` });
  const paths = relative.files.map((f) => f.path);
  for (const p of ['index.html', 'search.html', 'teams/index.html', 'teams/payments.html', 'entities/index.html', 'entities/svc/gateway.html']) assert.ok(paths.includes(p), p);
  const home = relative.files.find((f) => f.path === 'index.html').content;
  assert.match(home, /Acme &lt;docs&gt;/);
  assert.match(home, /href="b\/alpha\/latest\/v1\/index\.html"/);
  assert.match(home, /rd-portal-badge--stale/);
  assert.match(home, /data-rd-filter="team"/);
  const team = relative.files.find((f) => f.path === 'teams/payments.html').content;
  assert.match(team, /href="\.\.\/b\/alpha\/latest\/v1\/index\.html"/);
  assert.doesNotMatch(team, /Beta/);
  const entity = relative.files.find((f) => f.path === 'entities/svc/gateway.html').content;
  assert.match(entity, /href="\.\.\/\.\.\/b\/beta\/latest\/v1\/catalog\/service\.html#svc-gateway"/);
  const hub = renderCollectionPortal({ catalog, linkFor: (id, alias) => `/b/${id}/${alias}/` });
  assert.match(hub.files.find((f) => f.path === 'teams/payments.html').content, /href="\/b\/alpha\/latest\/v1\/index\.html"/);
  assert.match(hub.files.find((f) => f.path === 'search.html').content, /"alpha":"\/b\/alpha\/latest\/"/);
  assert.throws(() => renderCollectionPortal({ catalog }), /linkFor/);
});

test('zip: a pack zip extracts and loads with a derived org manifest; unsafe names are refused', async () => {
  const dir = collectionBook('delta');
  const zip = path.join(tempDir(), 'delta-book.zip');
  await packBook({ book: dir, out: zip });
  const target = path.join(tempDir(), 'x');
  const files = extractZip(zip, target);
  assert.ok(files.includes('delta-book/index.html'));
  const loaded = loadBuiltSite(target, 'delta');
  assert.equal(loaded.derivedManifest, true);
  assert.equal(loaded.manifest.id, 'delta');
  assert.equal(loaded.manifest.collection.access.visibility, 'org');
  assert.ok(loaded.manifest.entities.some((e) => e.id === 'svc:gateway'));
  // Rename one entry to a same-length "../" path in both headers: extraction must refuse it.
  const bytes = readFileSync(zip);
  const name = Buffer.from('delta-book/index.html');
  const evil = Buffer.from('../../../../../a.html');
  assert.equal(evil.length, name.length);
  let at = bytes.indexOf(name);
  while (at >= 0) {
    evil.copy(bytes, at, 0, name.length);
    at = bytes.indexOf(name, at + 1);
  }
  const bad = path.join(tempDir(), 'evil.zip');
  writeFileSync(bad, bytes);
  assert.throws(() => extractZip(bad, path.join(tempDir(), 'y')), /unsafe entry name/);
  assert.throws(() => extractZip(zip, path.join(tempDir(), 'z'), { maxBytes: 10 }), /exceeds/);
});
