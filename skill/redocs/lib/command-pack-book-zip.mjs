// `redocs pack <book> [--out file.zip] [--bundle]`: zip dist/ so the book can be sent and opened by
// double-clicking index.html after unzipping. Entries are sorted with a fixed mtime so the
// same dist/ always gives the same zip.
//
// With --bundle the zip is also a hub bundle: `<id>-book/redocs-bundle.json` (the manifest from
// buildBundleManifest) sits at the root of the site folder, next to index.html. The layout is
// otherwise unchanged, so one zip serves both readers and a hub. A hub looks for the manifest at
// the zip root or inside the single top-level folder and treats that folder as the site root.

import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import yazl from 'yazl';
import { BUNDLE_MANIFEST, buildBundleManifest } from './collection-bundle-manifest.mjs';
import { loadBook } from './load-book-from-directory.mjs';
import { publishDir } from './publish-site.mjs';
import { RedocsError, toPosix } from './shared-helpers.mjs';

const FIXED_MTIME = new Date('2000-01-01T00:00:00Z');
const COMMIT = /^[0-9a-f]{7,64}$/;

/**
 * Every file under `dir`. Symbolic links are refused, not followed: a link committed into the
 * site (e.g. to /proc/self/environ or a CI secret file) would otherwise ship its target's bytes
 * in a zip that `redocs publish` uploads for readers.
 */
function listFiles(dir) {
  const out = [];
  (function walk(current) {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) {
        throw new RedocsError(`${toPosix(path.relative(dir, full))} in the site is a symbolic link; a packed site holds regular files only`, { code: 'ERR_REDOCS_PATH', hint: 'Replace the link with the file it points to, or remove it, then pack again.' });
      }
      if (info.isDirectory()) walk(full);
      else out.push(full);
    }
  })(dir);
  return out;
}

function hostOf(url) {
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Parse `git@host:group/repo.git` or `https://host/group/repo.git` into host + repo path. */
function parseRemote(remote) {
  const scp = /^[^@/]+@([^:/]+):(.+?)(?:\.git)?\/?$/.exec(remote);
  if (scp) return { host: scp[1], repo: scp[2] };
  try {
    const url = new URL(remote);
    const repo = url.pathname.replace(/^\/+/, '').replace(/(?:\.git)?\/?$/, '');
    return url.host && repo ? { host: url.host, repo } : {};
  } catch {
    return {};
  }
}

function gitSource(root) {
  const git = (...args) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : '';
  };
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  return {
    provider: 'local',
    ...parseRemote(git('config', '--get', 'remote.origin.url')),
    ref: branch && branch !== 'HEAD' ? branch : undefined,
    commit: git('rev-parse', 'HEAD'),
  };
}

/**
 * Where a bundle was built from: GitHub Actions or GitLab CI variables when present, else the
 * book's git checkout (provider "local"). Fields that are absent or malformed are dropped rather
 * than failing the pack; the hub trusts the CI token, not these informational fields.
 * @param {string} root book root
 * @param {NodeJS.ProcessEnv} [env]
 */
export function detectBundleSource(root, env = process.env) {
  let source;
  if (env.GITHUB_ACTIONS === 'true') {
    source = {
      provider: 'github',
      host: hostOf(env.GITHUB_SERVER_URL) || 'github.com',
      repo: env.GITHUB_REPOSITORY,
      ref: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME,
      commit: env.GITHUB_SHA,
      pr: positiveInt(/^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF || '')?.[1]),
    };
  } else if (env.GITLAB_CI === 'true') {
    source = {
      provider: 'gitlab',
      host: env.CI_SERVER_HOST,
      repo: env.CI_PROJECT_PATH,
      ref: env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_REF_NAME,
      commit: env.CI_COMMIT_SHA,
      pr: positiveInt(env.CI_MERGE_REQUEST_IID),
    };
  } else {
    source = gitSource(root);
  }
  if (!COMMIT.test(source.commit || '')) delete source.commit;
  return source;
}

/**
 * @param {{book: string, out?: string, bundle?: boolean, source?: object, env?: NodeJS.ProcessEnv}} options
 *   `source` overrides detection (used by publish to mark previews); `env` defaults to process.env.
 */
export async function packBook({ book: bookDir, out, bundle = false, source: sourceOverride, env = process.env }) {
  const book = loadBook(bookDir);
  if (!book.config) throw new RedocsError('book.json is unreadable; run `redocs check` for details', { code: 'ERR_REDOCS_BOOK_JSON', diagnostics: book.diagnostics });
  // Prefer the committed publish copy when the book has one; fall back to dist/. Both are a built
  // site rooted at index.html, so the zip is identical in shape either way.
  const publishRel = publishDir(book.config);
  const source = publishRel && existsSync(path.join(book.root, publishRel, 'index.html'))
    ? path.join(book.root, publishRel)
    : path.join(book.root, 'dist');
  if (!existsSync(path.join(source, 'index.html'))) {
    throw new RedocsError(`${toPosix(path.relative(book.root, source))}/ is missing; build first`, { code: 'ERR_REDOCS_NO_DIST', hint: 'Run `redocs finalize <book>` (or `redocs build`).' });
  }
  const target = path.resolve(out || path.join(book.root, `${book.config.id}-book.zip`));
  if (target.startsWith(source + path.sep)) throw new RedocsError('The zip cannot be written inside the folder being packed', { code: 'ERR_REDOCS_PATH' });
  const manifest = bundle
    ? buildBundleManifest(book, { source: sourceOverride || detectBundleSource(book.root, env), siteDir: source })
    : null;
  const folder = `${book.config.id}-book`;
  const zip = new yazl.ZipFile();
  // A manifest already in the site (e.g. committed by a pipeline) is replaced by the fresh one.
  const files = listFiles(source).filter((file) => !(manifest && path.relative(source, file) === BUNDLE_MANIFEST));
  for (const file of files) {
    zip.addBuffer(readFileSync(file), `${folder}/${toPosix(path.relative(source, file))}`, { mtime: FIXED_MTIME, mode: 0o100644 });
  }
  if (manifest) zip.addBuffer(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), `${folder}/${BUNDLE_MANIFEST}`, { mtime: FIXED_MTIME, mode: 0o100644 });
  zip.end();
  await new Promise((resolve, reject) => {
    zip.outputStream.on('error', reject).pipe(createWriteStream(target)).on('close', resolve).on('error', reject);
  });
  const count = files.length + (manifest ? 1 : 0);
  const lines = [`OK pack: ${count} files -> ${target}`, `  Readers unzip it and open ${folder}/index.html.`];
  if (manifest) lines.push(`  Bundle: ${folder}/${BUNDLE_MANIFEST} (${manifest.sourceHash}); upload it with \`redocs publish\`.`);
  const receipt = { ok: true, command: 'pack', summary: lines.join('\n'), zip: target, files: count, bytes: statSync(target).size };
  if (manifest) Object.assign(receipt, { bundle: `${folder}/${BUNDLE_MANIFEST}`, id: manifest.id, sourceHash: manifest.sourceHash, source: manifest.source });
  return receipt;
}
