// `.redocs/hub-publish.sh` (written by `redocs ci --hub`) run for real against a fake hub, the way
// CI runs it: no Node, only sh + curl + zip + jq. Skips when one of those tools is missing.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildBundleManifest } from '../../lib/collection-bundle-manifest.mjs';
import { addEntity } from '../../lib/command-add-page-entity-variant.mjs';
import { buildBook } from '../../lib/command-build-book-site.mjs';
import { writeCiPipelines } from '../../lib/command-ci-pipelines.mjs';
import { hubPublishScript } from '../../lib/command-publish-hub-shell-script.mjs';
import { loadBook } from '../../lib/load-book-from-directory.mjs';
import { startFakeHub } from '../helpers/fake-redocs-hub.mjs';
import { editJson, starterBook } from '../helpers/make-temp-book.mjs';

const MISSING = ['sh', 'curl', 'zip', 'jq', 'unzip'].filter((tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status !== 0);

test('hub-publish.sh publishes the committed site to a hub without Node', { skip: MISSING.length ? `missing ${MISSING.join(', ')}` : false }, async () => {
  const dir = starterBook('acme');
  editJson(path.join(dir, 'book.json'), (c) => {
    c.description = 'Payments';
    c.collection = { team: 'payments', tags: ['core'], access: { visibility: 'restricted', users: ['bob@acme.com'] } };
  });
  addEntity({ book: dir, id: 'svc:billing', type: 'service', name: 'Billing' });
  addEntity({ book: dir, id: 'db:ledger', type: 'datastore', name: 'Ledger' });
  const { sourceHash } = buildBook({ book: dir, out: path.join(dir, 'site') });
  const hub = await startFakeHub({ failFirst: 1 });
  try {
    writeCiPipelines({ book: dir, hub: hub.url, force: true });
    const outputFile = path.join(dir, '..', 'gh-output');
    writeFileSync(outputFile, '');
    const github = {
      PATH: process.env.PATH, GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/pay', GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_HEAD_REF: 'feat/x', GITHUB_SHA: 'b'.repeat(40), GITHUB_OUTPUT: outputFile,
      ACTIONS_ID_TOKEN_REQUEST_URL: `${hub.url}/oidc?api-version=2.0`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req',
    };
    // Async on purpose: the fake hub lives in this process, so a sync spawn would deadlock it.
    // Runs from another folder: the script finds the book root itself.
    const run = (channel, env) => new Promise((resolve) => {
      execFile('sh', [path.join(dir, '.redocs/hub-publish.sh'), channel], { cwd: path.dirname(dir), env, encoding: 'utf8', timeout: 60_000 }, (error, stdout, stderr) => {
        resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr });
      });
    });

    const first = await run('pr-5', github);
    assert.equal(first.status, 0, first.stderr);
    assert.ok(first.stdout.includes(`pr-5 -> ${hub.url}/b/acme/pr-5/`), first.stdout);
    assert.equal(readFileSync(outputFile, 'utf8'), `url=${hub.url}/b/acme/pr-5/\n`);
    const puts = hub.requests.filter((q) => q.path.startsWith('/api/books/acme/versions/'));
    assert.equal(puts.length, 2, 'curl retried the 503');
    const upload = puts.at(-1);
    assert.equal(upload.path, `/api/books/acme/versions/${sourceHash.replace(':', '%3A')}`);
    assert.equal(upload.headers.authorization, `Bearer oidc-for:${hub.url}`, 'GitHub OIDC token, audience = hub origin');
    assert.equal(upload.headers['content-type'], 'application/zip');
    assert.equal(hub.aliases.get('acme/pr-5'), sourceHash);

    // The manifest the script derives with jq equals what `pack --bundle` writes for that source.
    const zip = path.join(dir, '..', 'uploaded.zip');
    writeFileSync(zip, upload.body);
    const manifest = JSON.parse(spawnSync('unzip', ['-p', zip, 'acme-book/redocs-bundle.json'], { encoding: 'utf8' }).stdout);
    const expected = buildBundleManifest(loadBook(dir), {
      siteDir: path.join(dir, 'site'),
      source: { provider: 'github', host: 'github.com', repo: 'acme/pay', ref: 'feat/x', commit: 'b'.repeat(40), pr: 5 },
    });
    const byId = (a, b) => (a.id < b.id ? -1 : 1);
    manifest.entities.sort(byId);
    expected.entities.sort(byId);
    assert.deepEqual(manifest, expected);
    assert.equal(manifest.entities.length, 2);
    assert.ok(spawnSync('unzip', ['-l', zip], { encoding: 'utf8' }).stdout.includes('acme-book/index.html'));

    // GitLab, same sources: the hub already has the version (200) and only the alias moves.
    const gitlab = { PATH: process.env.PATH, GITLAB_CI: 'true', CI_SERVER_HOST: 'gitlab.acme.dev', CI_PROJECT_PATH: 'g/pay', CI_COMMIT_REF_NAME: 'main', REDOCS_HUB_ID_TOKEN: 'gl-jwt' };
    const second = await run('latest', gitlab);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already on the hub/);
    assert.equal(hub.requests.at(-1).headers.authorization, 'Bearer gl-jwt');
    assert.equal(hub.aliases.get('acme/latest'), sourceHash);

    const bad = await run('../x', gitlab);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /channel must be/);
    const noToken = await run('latest', { PATH: process.env.PATH });
    assert.notEqual(noToken.status, 0);
    assert.match(noToken.stderr, /no token/);

    // A symbolic link committed into the site would make zip upload its target (CI secrets).
    const link = path.join(dir, 'site', 'leak.txt');
    symlinkSync('/etc/hosts', link);
    const before = hub.requests.length;
    const linked = await run('latest', gitlab);
    rmSync(link);
    assert.notEqual(linked.status, 0);
    assert.match(linked.stderr, /site\/leak\.txt is a symbolic link/);
    assert.equal(hub.requests.length, before, 'nothing was uploaded');
  } finally {
    await hub.close();
  }
});

test('hub-publish.sh quotes the hub URL and publish folder, so a $(...) in them never runs', { skip: MISSING.length ? `missing ${MISSING.join(', ')}` : false }, async () => {
  const dir = starterBook('acme');
  const marker = path.join(dir, 'pwned');
  const script = path.join(dir, 'hub-publish.sh');
  writeFileSync(script, hubPublishScript({ bookId: 'acme', publishRel: `site'$(touch ${marker})'`, hubBase: `https://hub.test/$(touch ${marker})` }));
  // An invalid channel stops the script right after the variables are assigned.
  const r = spawnSync('sh', [script, '../x'], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /channel must be/);
  assert.equal(existsSync(marker), false, 'no command substitution ran');
});
