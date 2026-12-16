// `redocs collection build`: three fixture books (public from git, org from a bundle zip,
// restricted from a folder) -> a static portal with two books, search without the restricted
// one, relative links that resolve, and (when Chrome exists) a clean file:// load.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { checkFilePages, findChrome } from '../../lib/chrome-cdp-file-protocol-check.mjs';
import { validateCollectionFile } from '../../lib/collection-bundle-manifest.mjs';
import { buildCollection, COLLECTION_STAMP } from '../../lib/command-collection-build.mjs';
import { tempDir, writeText } from '../helpers/make-temp-book.mjs';
import { brokenRelativeLinks, collectionBook, writeBundleZip } from './collection-core-fixtures.mjs';

const chrome = findChrome();

function gitRepoOf(dir) {
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'book');
  return pathToFileURL(dir).href;
}

async function fixtureCollection() {
  const root = tempDir('redocs-collection-');
  const pub = collectionBook('pubbook', { title: 'Public book', publish: true, collection: { team: 'platform', tags: ['core'], access: { visibility: 'public' } } });
  const org = collectionBook('orgbook', { title: 'Org book', collection: { team: 'payments', owners: ['a@acme.com'] } });
  const secret = collectionBook('secretbook', { title: 'Secret book', collection: { team: 'payments', access: { visibility: 'restricted', teams: ['payments'] } } });
  const zip = path.join(root, 'orgbook-bundle.zip');
  await writeBundleZip(org, zip);
  const file = path.join(root, 'hub', 'collection.json');
  writeText(file, `${JSON.stringify({
    schema: 'redocs/collection',
    title: 'Acme docs',
    books: [{ git: gitRepoOf(pub), ref: 'main' }, { zip: '../orgbook-bundle.zip' }, { dir: path.relative(path.dirname(file), secret) }],
  }, null, 2)}\n`);
  return { root, file, out: path.join(root, 'hub', 'public') };
}

const fixture = await fixtureCollection();
const receipt = await buildCollection({ file: fixture.file, out: fixture.out });

test('portal lists the public and org books; the restricted one is skipped with a warning', () => {
  assert.equal(receipt.ok, true, receipt.summary);
  assert.equal(receipt.command, 'collection build');
  assert.deepEqual(receipt.books.map((b) => [b.id, b.visibility]), [['orgbook', 'org'], ['pubbook', 'public']]);
  assert.deepEqual(receipt.skipped.map((s) => [s.id, s.reason]), [['secretbook', 'visibility restricted']]);
  assert.match(receipt.summary, /WARN skipped 'secretbook'/);
  assert.equal(receipt.books.find((b) => b.id === 'pubbook').stale, false);
  const home = readFileSync(path.join(fixture.out, 'index.html'), 'utf8');
  assert.equal((home.match(/class="rd-portal-book"/g) || []).length, 2);
  assert.match(home, /Public book/);
  assert.doesNotMatch(home, /Secret book|secretbook/);
  assert.ok(existsSync(path.join(fixture.out, 'b/pubbook/latest/v1/index.html')));
  assert.ok(existsSync(path.join(fixture.out, 'b/orgbook/latest/v1/index.html')));
  assert.ok(!existsSync(path.join(fixture.out, 'b/secretbook')));
  assert.ok(existsSync(path.join(fixture.out, 'teams/payments.html')));
});

test('cross-book search data holds no text from the restricted book', () => {
  const data = readFileSync(path.join(fixture.out, 'collection-search-index.js'), 'utf8');
  assert.match(data, /^window\.__REDOCS_COLLECTION_SEARCH=/);
  assert.match(data, /pubbookword/);
  assert.match(data, /orgbookword/);
  assert.doesNotMatch(data, /secretbook/);
  for (const file of ['search.html', 'entities/svc/gateway.html', COLLECTION_STAMP]) {
    assert.doesNotMatch(readFileSync(path.join(fixture.out, file), 'utf8'), /secretbook/, file);
  }
});

test('every relative link in the portal and the copied books resolves; output stays offline', () => {
  assert.deepEqual(brokenRelativeLinks(fixture.out), []);
  for (const file of ['index.html', 'search.html', '_redocs/redocs-collection-portal.js', '_redocs/redocs-collection-search.js']) {
    assert.doesNotMatch(readFileSync(path.join(fixture.out, file), 'utf8'), /\bfetch\(/, file);
  }
});

test('rebuild replaces its own output; foreign folders and bad inputs are refused', async () => {
  writeFileSync(path.join(fixture.out, 'leftover.txt'), 'x');
  const again = await buildCollection({ file: fixture.file, out: fixture.out });
  assert.equal(again.ok, true);
  assert.ok(!existsSync(path.join(fixture.out, 'leftover.txt')));
  const foreign = path.join(fixture.root, 'foreign');
  mkdirSync(foreign);
  writeFileSync(path.join(foreign, 'keep.txt'), 'x');
  await assert.rejects(buildCollection({ file: fixture.file, out: foreign }), { code: 'ERR_REDOCS_PATH' });
  assert.ok(existsSync(path.join(foreign, 'keep.txt')));
  await assert.rejects(buildCollection({ file: fixture.file, out: path.dirname(fixture.file) }), { code: 'ERR_REDOCS_PATH' });
  const invalid = path.join(fixture.root, 'invalid.json');
  writeText(invalid, JSON.stringify({ schema: 'redocs/collection', title: 'x', books: [{ dir: 'a', zip: 'b' }] }));
  await assert.rejects(buildCollection({ file: invalid, out: path.join(fixture.root, 'o1') }), (e) => e.code === 'ERR_REDOCS_ARGS' && e.diagnostics.length > 0);
});

test('a broken source fails the receipt but the other books are still published', async () => {
  const file = path.join(fixture.root, 'partial.json');
  writeText(file, JSON.stringify({ schema: 'redocs/collection', title: 'Partial', books: [{ dir: 'missing-book' }, { zip: 'orgbook-bundle.zip' }, { git: 'ext::sh -c touch% /tmp/pwned' }] }));
  const result = await buildCollection({ file, out: path.join(fixture.root, 'partial-out') });
  assert.equal(result.ok, false);
  assert.deepEqual(result.books.map((b) => b.id), ['orgbook']);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0].error, /folder not found/);
  assert.match(result.errors[1].error, /git sources must be/);
});

test('a fetched repository cannot publish build-machine files through symbolic links', async () => {
  const outside = path.join(fixture.root, 'ci-secret.txt');
  writeFileSync(outside, 'DEPLOY_TOKEN=should-never-be-published');
  // A link inside the committed site, and a `path` that leads out of the checkout.
  const linked = collectionBook('linkbook', { title: 'Link book', publish: true, collection: { access: { visibility: 'public' } } });
  symlinkSync(outside, path.join(linked, 'site', 'leak.txt'));
  const escape = collectionBook('escapebook', { title: 'Escape book', publish: true, collection: { access: { visibility: 'public' } } });
  symlinkSync(path.dirname(outside), path.join(escape, 'docs'));
  const file = path.join(fixture.root, 'links.json');
  writeText(file, JSON.stringify({ schema: 'redocs/collection', title: 'Links', books: [{ git: gitRepoOf(linked), ref: 'main' }, { git: gitRepoOf(escape), ref: 'main', path: 'docs' }] }));
  const out = path.join(fixture.root, 'links-out');
  const result = await buildCollection({ file, out });
  assert.equal(result.ok, false);
  assert.deepEqual(result.books, []);
  assert.match(result.errors[0].error, /linkbook.*: leak\.txt is a symbolic link/);
  assert.match(result.errors[1].error, /leads outside the fetched source/);
  assert.equal(existsSync(path.join(out, 'b', 'linkbook')), false);
  assert.throws(() => lstatSync(path.join(out, 'b', 'linkbook', 'latest', 'leak.txt')));
});

test('a stale book folder is flagged in the receipt and on the portal', async () => {
  const dir = collectionBook('stalebook', { title: 'Stale book' });
  writeText(path.join(dir, 'pages/vision/why/index.md'), '# Why\n\nChanged after the build.\n');
  const file = path.join(fixture.root, 'stale.json');
  writeText(file, JSON.stringify({ schema: 'redocs/collection', title: 'Stale', books: [{ dir }] }));
  const out = path.join(fixture.root, 'stale-out');
  const result = await buildCollection({ file, out });
  assert.equal(result.books[0].stale, true);
  assert.match(result.summary, /stale/);
  assert.match(readFileSync(path.join(out, 'index.html'), 'utf8'), /rd-portal-badge--stale/);
});

test('portal over file:// in Chrome: no console errors, filters and search work', { skip: !chrome && 'Chrome not installed' }, async () => {
  const pages = ['index.html', 'search.html', 'teams/payments.html', 'entities/index.html', 'entities/svc/gateway.html'].map((p) => path.join(fixture.out, p));
  const report = await checkFilePages(pages, {
    settleMs: 200,
    evaluate: `(function () {
      var team = document.querySelector('[data-rd-filter="team"]');
      if (team) { team.value = 'payments'; team.dispatchEvent(new Event('change')); }
      var visible = Array.prototype.filter.call(document.querySelectorAll('.rd-portal-book'), function (c) { return !c.hidden; }).length;
      var search = window.RedocsCollectionSearch && window.__REDOCS_COLLECTION_SEARCH
        ? window.RedocsCollectionSearch.search(window.RedocsCollectionSearch.mergeForReader(window.__REDOCS_COLLECTION_SEARCH.books), 'orgbookword').results.map(function (r) { return r.book; })
        : null;
      return { visible: visible, filtersShown: team ? !team.closest('[data-rd-portal-filters]').hidden : null, search: search };
    })()`,
  });
  for (const page of report.pages) {
    assert.equal(page.error, undefined, `${page.file}: ${page.error}`);
    assert.deepEqual(page.consoleErrors, [], page.file);
    assert.deepEqual(page.failedRequests, [], page.file);
  }
  assert.deepEqual(report.pages[0].value, { visible: 1, filtersShown: true, search: null });
  assert.ok(report.pages[1].value.search.length > 0 && report.pages[1].value.search.every((b) => b === 'orgbook'));
});

test('docs-hub template: sample collection.json is valid and the pipelines run the build command', () => {
  const template = path.join(path.dirname(new URL(import.meta.url).pathname), '../../templates/docs-hub');
  assert.deepEqual(validateCollectionFile(JSON.parse(readFileSync(path.join(template, 'collection.json'), 'utf8'))), []);
  for (const file of ['.github/workflows/build-hub.yml', '.gitlab-ci.yml']) {
    assert.match(readFileSync(path.join(template, file), 'utf8'), /redocs\.mjs"? collection build collection\.json --out public/, file);
  }
  const github = readFileSync(path.join(template, '.github/workflows/build-hub.yml'), 'utf8');
  for (const trigger of ['schedule:', 'repository_dispatch:', 'workflow_dispatch:', 'actions/deploy-pages']) assert.ok(github.includes(trigger), trigger);
  assert.match(readFileSync(path.join(template, '.gitlab-ci.yml'), 'utf8'), /^pages:/m);
});
