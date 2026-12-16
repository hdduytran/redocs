// Fetch the books named in collection.json into a scratch folder and load each one:
//   {dir}               local book or built-site folder, relative to collection.json
//   {zip}               local path or https URL of a bundle / pack zip, extracted here
//   {git, ref?, path?}  shallow fetch with the git CLI, then the committed publish folder is used
// Private repositories need credentials configured for git in the pipeline (e.g. GITHUB_TOKEN or
// CI_JOB_TOKEN through `git config url.<auth-url>.insteadOf <url>`); none are read here.

import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { RedocsError, resolveInside, toPosix } from '../shared-helpers.mjs';
import { loadBookFolder, loadBuiltSite, loadFolder } from './load-collection-book-site.mjs';
import { extractZip } from './read-zip-archive-entries.mjs';

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 5 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
/** Largest zip downloaded from a URL (512 MiB). */
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

/** Hide credentials embedded in a URL before it reaches a message or receipt. */
export function redactUrl(url) {
  return String(url).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1***@');
}

/** Human label of a collection.json entry, safe to print. */
export function describeEntry(entry) {
  if (entry.dir) return `dir ${entry.dir}`;
  if (entry.zip) return `zip ${redactUrl(entry.zip)}`;
  return `git ${redactUrl(entry.git)}${entry.ref ? `@${entry.ref}` : ''}${entry.path ? ` (${entry.path})` : ''}`;
}

async function download(url, file, where) {
  let response;
  try {
    response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (error) {
    throw new RedocsError(`${where}: download failed: ${error.message}`, { code: 'ERR_REDOCS_FETCH' });
  }
  if (!response.ok) throw new RedocsError(`${where}: download failed: HTTP ${response.status}`, { code: 'ERR_REDOCS_FETCH', hint: 'Check the URL and that the pipeline can read it.' });
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_DOWNLOAD_BYTES) throw new RedocsError(`${where}: zip is larger than ${MAX_DOWNLOAD_BYTES} bytes`, { code: 'ERR_REDOCS_FETCH' });
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_DOWNLOAD_BYTES) throw new RedocsError(`${where}: zip is larger than ${MAX_DOWNLOAD_BYTES} bytes`, { code: 'ERR_REDOCS_FETCH' });
    chunks.push(chunk);
  }
  writeFileSync(file, Buffer.concat(chunks));
}

async function git(args, where) {
  try {
    const { stdout } = await run('git', args, { timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return stdout.trim();
  } catch (error) {
    const detail = redactUrl(String(error.stderr || error.message).trim().split('\n').slice(-3).join(' '));
    throw new RedocsError(`${where}: git ${args[0] === '-C' ? args[2] : args[0]} failed: ${detail}`, { code: 'ERR_REDOCS_FETCH', hint: 'Check the URL, the ref and the git credentials of the pipeline.' });
  }
}

/** Provider info for the manifest when the host is recognisably GitHub or GitLab. */
function gitSource(url, ref, commit) {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]*@)?([^/:]+)[/:](.+?)(?:\.git)?\/?$/i.exec(url);
  if (!m) return undefined;
  const host = m[1].toLowerCase();
  const provider = host.includes('github') ? 'github' : host.includes('gitlab') ? 'gitlab' : null;
  if (!provider) return undefined;
  return { provider, host, repo: m[2], ...(ref ? { ref } : {}), ...(commit ? { commit } : {}) };
}

/**
 * Refuse a site that holds a symbolic link: the build copies sites into the portal and static
 * hosts (or the Pages artifact upload) follow links, so a link committed in a fetched repository
 * would publish whatever it points at on the build machine (CI secrets, other checkouts).
 */
function refuseSymlinks(siteDir, where) {
  (function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new RedocsError(`${where}: ${toPosix(path.relative(siteDir, full))} is a symbolic link; a published site holds regular files only`, { code: 'ERR_REDOCS_PATH' });
      }
      if (entry.isDirectory()) walk(full);
    }
  })(siteDir);
}

/** A fetched folder (checkout or extract) resolved through links must stay inside `work`. */
function insideFetched(work, dir, where) {
  const root = realpathSync(work);
  const real = realpathSync(dir);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new RedocsError(`${where}: ${toPosix(path.relative(work, dir))} leads outside the fetched source through a symbolic link`, { code: 'ERR_REDOCS_PATH' });
  }
}

/**
 * Fetch and load one collection.json entry.
 * @param {{dir?: string, zip?: string, git?: string, ref?: string, path?: string}} entry
 * @param {{baseDir: string, scratchDir: string, index: number}} context baseDir = folder of collection.json
 * @returns {Promise<{manifest: object, siteDir: string, stale: boolean, derivedManifest: boolean, origin: string}>}
 * @throws {RedocsError} when the source cannot be fetched or is not a built ReDocs book
 */
export async function fetchCollectionSource(entry, context) {
  const loaded = await fetchAndLoad(entry, context);
  refuseSymlinks(loaded.siteDir, `books[${context.index}] (${loaded.origin})`);
  return loaded;
}

async function fetchAndLoad(entry, { baseDir, scratchDir, index }) {
  const origin = describeEntry(entry);
  const where = `books[${index}] (${origin})`;
  if (entry.dir) return { ...loadFolder(path.resolve(baseDir, entry.dir), where), origin };
  const work = path.join(scratchDir, `source-${index}`);
  mkdirSync(work, { recursive: true });
  if (entry.zip) {
    let file = path.resolve(baseDir, entry.zip);
    if (/^[a-z][a-z0-9+.-]*:/i.test(entry.zip)) {
      if (!/^https:\/\//i.test(entry.zip)) throw new RedocsError(`${where}: only https:// URLs or local paths are allowed`, { code: 'ERR_REDOCS_ARGS' });
      file = path.join(work, 'download.zip');
      await download(entry.zip, file, where);
    }
    const extracted = path.join(work, 'site');
    extractZip(file, extracted);
    return { ...loadBuiltSite(extracted, where), origin };
  }
  // Only plain transports: no `ext::` helpers, and nothing git could read as an option.
  if (!/^(?:https:\/\/|ssh:\/\/|file:\/\/|[a-z0-9._-]+@[a-z0-9.-]+:)/i.test(entry.git) || /^-/.test(entry.ref || '')) {
    throw new RedocsError(`${where}: git sources must be https://, ssh://, file:// or user@host: URLs with a plain ref`, { code: 'ERR_REDOCS_ARGS' });
  }
  const repo = path.join(work, 'repo');
  await git(['init', '-q', repo], where);
  await git(['-C', repo, 'remote', 'add', 'origin', entry.git], where);
  await git(['-C', repo, 'fetch', '-q', '--depth', '1', 'origin', entry.ref || 'HEAD'], where);
  await git(['-C', repo, 'checkout', '-q', 'FETCH_HEAD'], where);
  const commit = await git(['-C', repo, 'rev-parse', 'HEAD'], where);
  const root = resolveInside(repo, entry.path || '.');
  insideFetched(repo, root, where);
  const source = gitSource(entry.git, entry.ref, commit);
  const loaded = loadBookFolder(root, { source, requirePublished: true, where });
  insideFetched(repo, loaded.siteDir, where);
  return { ...loaded, origin };
}
