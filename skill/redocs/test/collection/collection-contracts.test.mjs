// Collection contracts: the book.json collection block, redocs-bundle.json and collection.json
// schemas, and the bundle manifest derived from a loaded book and its build stamp.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildBundleManifest, normalizeCollection, validateBundleManifest, validateCollectionFile,
} from '../../lib/collection-bundle-manifest.mjs';
import { addEntity } from '../../lib/command-add-page-entity-variant.mjs';
import { loadBook } from '../../lib/load-book-from-directory.mjs';
import { BUILD_STAMP } from '../../lib/publish-site.mjs';
import { validateAgainstSchema } from '../../lib/validate-book-schemas.mjs';
import { editJson, starterBook, writeText } from '../helpers/make-temp-book.mjs';

const HASH = `sha256:${'a'.repeat(64)}`;
const pointers = (diagnostics) => diagnostics.map((d) => d.pointer);

function validBundle() {
  return {
    schema: 'redocs/bundle',
    id: 'payments',
    title: 'Payments',
    redocsVersion: '0.4.0',
    sourceHash: HASH,
    milestones: [{ id: 'v1', current: true }],
    collection: { team: 'payments', access: { visibility: 'restricted', teams: ['payments'], users: ['bob@acme.com'] } },
    source: { provider: 'gitlab', host: 'gitlab.acme.dev', repo: 'platform/payments', ref: 'main', commit: 'abc1234', pr: 7 },
    entities: [{ id: 'svc:billing', type: 'service', title: 'Billing' }],
  };
}

test('book.json collection block: valid shapes pass, bad ones are RD001', () => {
  const base = { schemaVersion: 1, id: 'b', title: 'B', milestones: [{ id: 'v1', label: 'v1', status: 'current' }], chapters: [{ id: 'c', title: 'C', pages: [] }] };
  const ok = { team: 'payments', tags: ['core'], owners: ['alice@acme.com', 'team:payments-leads'], access: { visibility: 'public' } };
  assert.deepEqual(validateAgainstSchema('book', { ...base, collection: ok }, 'book.json'), []);
  assert.deepEqual(validateAgainstSchema('book', { ...base, collection: {} }, 'book.json'), []);
  const bad = validateAgainstSchema('book', { ...base, collection: { owners: ['alice'], access: { visibility: 'secret', teams: ['Not A Slug'], users: ['bob'], groups: [] }, extra: 1 } }, 'book.json');
  assert.ok(bad.every((d) => d.code === 'RD001'));
  for (const pointer of ['/collection', '/collection/owners/0', '/collection/access', '/collection/access/visibility', '/collection/access/teams/0', '/collection/access/users/0']) {
    assert.ok(pointers(bad).includes(pointer), `${pointer} in ${JSON.stringify(pointers(bad))}`);
  }
});

test('bundle schema: valid manifest passes; required fields, hash and source are enforced', () => {
  assert.deepEqual(validateBundleManifest(validBundle()), []);
  const minimal = validBundle();
  delete minimal.collection;
  delete minimal.source;
  assert.deepEqual(validateBundleManifest(minimal), []);
  const bad = { ...validBundle(), schema: 'redocs/other', sourceHash: 'md5:x', source: { provider: 'bitbucket', pr: 0 }, milestones: [{ id: 'v1' }], collection: { access: { visibility: 'nope' } } };
  delete bad.entities;
  const found = pointers(validateBundleManifest(bad));
  for (const pointer of ['/', '/schema', '/sourceHash', '/source/provider', '/source/pr', '/milestones/0', '/collection/access/visibility']) {
    assert.ok(found.includes(pointer), `${pointer} in ${JSON.stringify(found)}`);
  }
});

test('collection.json schema: exactly one source per entry', () => {
  const ok = { schema: 'redocs/collection', title: 'Acme', books: [{ dir: '../payments' }, { zip: 'https://x.dev/a-book.zip' }, { git: 'https://github.com/acme/s.git', ref: 'main', path: 'docs/book' }] };
  assert.deepEqual(validateCollectionFile(ok), []);
  assert.ok(validateCollectionFile({ ...ok, books: [] }).length > 0, 'at least one book');
  assert.ok(validateCollectionFile({ ...ok, books: [{ dir: 'a', zip: 'b' }] }).length > 0, 'two sources in one entry');
  assert.ok(validateCollectionFile({ ...ok, books: [{ path: 'docs' }] }).length > 0, 'path without git');
  assert.ok(validateCollectionFile({ schema: 'redocs/collection', books: [{ dir: 'a' }] }).some((d) => d.pointer === '/'), 'title required');
});

test('normalizeCollection fills access defaults and keeps teams/users only when restricted', () => {
  assert.deepEqual(normalizeCollection(undefined), { access: { visibility: 'org' } });
  assert.deepEqual(normalizeCollection({ team: 't', tags: [], access: { teams: ['x'] } }), { team: 't', access: { visibility: 'org' } });
  assert.deepEqual(normalizeCollection({ access: { visibility: 'restricted', users: ['a@b.c'] } }), { access: { visibility: 'restricted', teams: [], users: ['a@b.c'] } });
});

test('buildBundleManifest: derived from the book and its build stamp, deterministic and valid', () => {
  const dir = starterBook('payments');
  addEntity({ book: dir, id: 'svc:zeta', type: 'service', name: 'Zeta' });
  addEntity({ book: dir, id: 'db:alpha', type: 'datastore', name: 'Alpha' });
  editJson(path.join(dir, 'book.json'), (c) => {
    c.description = 'How money moves';
    c.collection = { team: 'payments', owners: ['team:payments-leads'], access: { visibility: 'restricted', teams: ['payments'] } };
  });
  // The starter sets publish.dir "site" but nothing is built yet, so the stamp is read from dist/.
  writeText(path.join(dir, 'dist', BUILD_STAMP), JSON.stringify({ schema: 'redocs/build', redocsVersion: '0.4.0', sourceHash: HASH }));
  const book = loadBook(dir);
  const source = { provider: 'github', host: 'github.com', repo: 'acme/payments', ref: 'refs/pull/9/merge', commit: 'deadbeef', pr: 9, extra: 'dropped' };
  const manifest = buildBundleManifest(book, { source });
  assert.equal(manifest.schema, 'redocs/bundle');
  assert.equal(manifest.id, 'payments');
  assert.equal(manifest.summary, 'How money moves');
  assert.equal(manifest.redocsVersion, '0.4.0');
  assert.equal(manifest.sourceHash, HASH);
  assert.deepEqual(manifest.milestones, book.milestones.map((m) => ({ id: m.id, current: m.status === 'current' })));
  assert.equal(manifest.milestones.filter((m) => m.current).length, 1);
  assert.deepEqual(manifest.collection, { team: 'payments', owners: ['team:payments-leads'], access: { visibility: 'restricted', teams: ['payments'], users: [] } });
  assert.deepEqual(manifest.source, { provider: 'github', host: 'github.com', repo: 'acme/payments', ref: 'refs/pull/9/merge', commit: 'deadbeef', pr: 9 });
  const ids = manifest.entities.map((e) => e.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a.localeCompare(b)));
  assert.ok(manifest.entities.some((e) => e.id === 'db:alpha' && e.type === 'datastore' && e.title === 'Alpha'));
  assert.deepEqual(validateBundleManifest(manifest), []);
  assert.deepEqual(buildBundleManifest(loadBook(dir), { source }), manifest, 'same inputs, same manifest');
});

test('buildBundleManifest: explicit stamp, missing build, and invalid source fail clearly', () => {
  const dir = starterBook('lone');
  const book = loadBook(dir);
  assert.throws(() => buildBundleManifest(book), (e) => e.code === 'ERR_REDOCS_NO_DIST');
  const manifest = buildBundleManifest(book, { stamp: { sourceHash: HASH, redocsVersion: null } });
  assert.equal('source' in manifest, false);
  assert.deepEqual(manifest.collection, { access: { visibility: 'org' } });
  assert.match(manifest.redocsVersion, /^\d+\.\d+\.\d+$/);
  assert.throws(() => buildBundleManifest(book, { stamp: { sourceHash: HASH }, source: { provider: 'svn' } }), (e) => e.code === 'ERR_REDOCS_ARGS' && /source\/provider/.test(e.message));
  writeText(path.join(dir, 'dist', BUILD_STAMP), '{oops');
  assert.throws(() => buildBundleManifest(book), (e) => e.code === 'ERR_REDOCS_NO_DIST');
  assert.throws(() => buildBundleManifest({ config: null }), (e) => e.code === 'ERR_REDOCS_BOOK_JSON');
});
