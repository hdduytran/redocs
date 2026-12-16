// `redocs ci`: GitHub + GitLab release pipelines that zip the committed publish folder on a tag.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { ciPipelineFiles, writeCiPipelines } from '../../lib/command-ci-pipelines.mjs';
import { editJson, readJson, starterBook } from '../helpers/make-temp-book.mjs';

const skillDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GH = '.github/workflows/redocs-release.yml';
const GL = '.gitlab-ci.yml';

test('init scaffolds both release pipelines for the book id', () => {
  const dir = starterBook('acme');
  const gh = readFileSync(path.join(dir, GH), 'utf8');
  const gl = readFileSync(path.join(dir, GL), 'utf8');
  assert.match(gh, /on:\n\s+push:\n\s+tags:\n\s+- 'v\*'/);
  assert.match(gh, /acme-book\.zip/);
  assert.match(gh, /site\/index\.html/, 'guards on the committed publish folder');
  assert.match(gl, /\$CI_COMMIT_TAG =~ \/\^v\//);
  assert.match(gl, /acme-book\.zip/);
  assert.match(gl, /JOB-TOKEN/);
});

test('pipelines follow a custom publish.dir', () => {
  const files = ciPipelineFiles('acme', 'public', 'both');
  assert.equal(files.length, 2);
  for (const f of files) assert.match(f.content, /public\/index\.html/);
  assert.ok(!files.some((f) => /\bsite\/index\.html/.test(f.content)));
});

test('ci command: provider selection, skip-exists and --force', () => {
  const dir = starterBook();
  // init already wrote both; default run skips both.
  const first = writeCiPipelines({ book: dir });
  assert.deepEqual(first.written, []);
  assert.deepEqual(first.skipped.sort(), [GH, GL].sort());
  // --force rewrites.
  assert.deepEqual(writeCiPipelines({ book: dir, force: true }).written.sort(), [GH, GL].sort());
  // Only one provider.
  const gh = writeCiPipelines({ book: dir, provider: 'github', force: true });
  assert.deepEqual(gh.written, [GH]);
  assert.throws(() => writeCiPipelines({ book: dir, provider: 'bitbucket' }), { code: 'ERR_REDOCS_ARGS' });
});

test('ci command warns when the book has no publish.dir but still targets site/', () => {
  const dir = starterBook();
  editJson(path.join(dir, 'book.json'), (c) => { delete c.publish; });
  const r = writeCiPipelines({ book: dir, force: true });
  assert.equal(r.publishDir, 'site');
  assert.match(r.summary, /no "publish\.dir"/);
  assert.match(readFileSync(path.join(dir, GH), 'utf8'), /site\/index\.html/);
});

test('CLI: redocs ci writes files and reports them', () => {
  const dir = starterBook();
  const cli = (...args) => spawnSync(process.execPath, [path.join(skillDir, 'bin/redocs.mjs'), ...args], { encoding: 'utf8' });
  const r = cli('ci', dir, '--provider', 'gitlab', '--force', '--json');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.deepEqual(out.written, [GL]);
  assert.ok(existsSync(path.join(dir, GL)));
});

// --- Hub publishing (`redocs ci --hub`). hub-publish-shell-script.test.mjs runs the script. ----
// Snapshots live in test/build/fixtures/ci-hub/; refresh them with REDOCS_UPDATE_SNAPSHOTS=1.

const SNAPSHOTS = path.join(skillDir, 'test/build/fixtures/ci-hub');
const HUB = 'https://docs.acme.dev/';
const HAS_RUBY = spawnSync('ruby', ['-ryaml', '-rjson', '-e', '1']).status === 0;

function matchSnapshot(name, content) {
  const file = path.join(SNAPSHOTS, name);
  if (process.env.REDOCS_UPDATE_SNAPSHOTS === '1' || !existsSync(file)) {
    mkdirSync(SNAPSHOTS, { recursive: true });
    writeFileSync(file, content);
  }
  assert.equal(content, readFileSync(file, 'utf8'), `${name} changed; rerun with REDOCS_UPDATE_SNAPSHOTS=1 if intended`);
}

/** Parse YAML with Ruby's stdlib when available (the skill has no YAML dependency). */
function parseYaml(content) {
  const r = spawnSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read, aliases: true))'], { input: content, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('ci --hub: GitHub and GitLab pipelines match their snapshots and keep the release job', () => {
  const files = ciPipelineFiles('acme', 'site', 'both', HUB);
  const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(byPath).sort(), [GH, '.github/workflows/redocs-hub.yml', GL, '.redocs/hub-publish.sh'].sort());
  assert.equal(byPath[GH].content, ciPipelineFiles('acme', 'site', 'github')[0].content, 'release workflow unchanged');
  assert.equal(byPath['.redocs/hub-publish.sh'].executable, true);
  matchSnapshot('redocs-hub.yml', byPath['.github/workflows/redocs-hub.yml'].content);
  matchSnapshot('gitlab-ci.yml', byPath[GL].content);
  matchSnapshot('hub-publish.sh', byPath['.redocs/hub-publish.sh'].content);
  assert.equal(spawnSync('sh', ['-n'], { input: byPath['.redocs/hub-publish.sh'].content }).status, 0, 'script parses');

  const gh = byPath['.github/workflows/redocs-hub.yml'].content;
  assert.match(gh, /id-token: write/);
  assert.match(gh, /pull-requests: write/);
  assert.match(gh, /types: \[opened, synchronize, reopened, closed\]/);
  assert.match(gh, /audience=https%3A%2F%2Fdocs\.acme\.dev"/);
  assert.match(gh, /https:\/\/docs\.acme\.dev\/api\/books\/acme\/aliases\/pr-\$\{\{ github\.event\.pull_request\.number \}\}/);
  const gl = byPath[GL].content;
  assert.match(gl, /stages:\n {2}- publish\n {2}- release/);
  assert.match(gl, /redocs-release:/, 'release job kept');
  assert.match(gl, /aud: https:\/\/docs\.acme\.dev\n/);
  assert.match(gl, /on_stop: stop_preview/);
  if (!HAS_RUBY) return; // structural YAML check needs Ruby's stdlib parser
  const wf = parseYaml(gh);
  assert.deepEqual(Object.keys(wf.jobs), ['publish', 'preview', 'preview-cleanup']);
  assert.equal(wf.permissions['id-token'], 'write');
  const ci = parseYaml(gl);
  assert.deepEqual(ci.stages, ['publish', 'release']);
  assert.ok(ci['redocs-release'], 'release job kept');
  assert.equal(ci['.redocs-hub'].id_tokens.REDOCS_HUB_ID_TOKEN.aud, 'https://docs.acme.dev');
  assert.deepEqual(ci['redocs-hub-preview'].environment, { name: 'review/$CI_MERGE_REQUEST_IID', url: 'https://docs.acme.dev/b/acme/pr-$CI_MERGE_REQUEST_IID/', on_stop: 'stop_preview' });
  assert.deepEqual(ci.stop_preview.environment, { name: 'review/$CI_MERGE_REQUEST_IID', action: 'stop' });
  assert.equal(ci.stop_preview.variables.GIT_STRATEGY, 'none');
  assert.equal(ci.stop_preview.rules[0].when, 'manual');
  assert.ok(parseYaml(byPath[GH].content).jobs.release, 'release workflow still parses');
});

test('ci --hub: rejects a bad hub URL and reports the hub in the receipt', () => {
  const dir = starterBook();
  assert.throws(() => writeCiPipelines({ book: dir, hub: 'docs.acme.dev', force: true }), { code: 'ERR_REDOCS_ARGS' });
  const r = writeCiPipelines({ book: dir, provider: 'gitlab', hub: HUB, force: true });
  assert.equal(r.hub, 'https://docs.acme.dev');
  assert.deepEqual(r.written, [GL, '.redocs/hub-publish.sh']);
  assert.match(r.summary, /\/b\/demo\/latest\//);
  assert.equal(statSync(path.join(dir, '.redocs/hub-publish.sh')).mode & 0o111, 0o111, 'script is executable');
});
