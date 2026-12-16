// Immutable book versions on disk: <dataDir>/books/<id>/sha256-<hex>/ holds one built site.
// Uploads land in books/.staging/<uuid>/ and move into place with one rename, so a reader never
// sees a half-written version and a crash leaves only staging debris (cleared at startup).

import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

export const SOURCE_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const BOOK_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Folder name for a version: `sha256:<hex>` -> `sha256-<hex>` (no colon, portable). */
export function versionFolderName(sourceHash) {
  if (!SOURCE_HASH_PATTERN.test(sourceHash)) throw new Error(`Invalid source hash: ${sourceHash}`);
  return sourceHash.replace(':', '-');
}

/**
 * @param {string} dataDir
 */
export function createBookFileStore(dataDir) {
  const booksDir = path.join(dataDir, 'books');
  const stagingDir = path.join(booksDir, '.staging');
  mkdirSync(stagingDir, { recursive: true });

  const versionDir = (id, hash) => {
    if (!BOOK_ID_PATTERN.test(id)) throw new Error(`Invalid book id: ${id}`);
    return path.join(booksDir, id, versionFolderName(hash));
  };

  return {
    booksDir,
    versionDir,
    hasVersion: (id, hash) => existsSync(versionDir(id, hash)),

    /** Remove leftovers of uploads interrupted by a crash or restart. */
    clearStaging() {
      for (const name of readdirSync(stagingDir)) rmSync(path.join(stagingDir, name), { recursive: true, force: true });
    },

    /** A fresh private work folder for one upload. */
    createWorkDir() {
      const dir = path.join(stagingDir, randomUUID());
      mkdirSync(dir, { mode: 0o700 });
      return dir;
    },

    discardWorkDir: (dir) => rmSync(dir, { recursive: true, force: true }),

    /**
     * Move an extracted site into its final place.
     * @returns {'created'|'exists'} 'exists' when another upload of the same version won the race
     */
    commitVersion(siteDir, id, hash) {
      const target = versionDir(id, hash);
      mkdirSync(path.dirname(target), { recursive: true });
      try {
        renameSync(siteDir, target);
        return 'created';
      } catch (error) {
        if (['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code) && existsSync(target)) return 'exists';
        throw error;
      }
    },

    removeVersion: (id, hash) => rmSync(versionDir(id, hash), { recursive: true, force: true }),

    /**
     * Map a URL path inside a version to a file. Returns null when it does not exist or would leave
     * the version folder; `{ directory: true }` when it names a folder (caller redirects to `/`).
     * @param {string} id
     * @param {string} hash
     * @param {string} relPath decoded URL path after the version segment, '' for the root
     * @returns {{file: string, size: number, mtime: Date}|{directory: true}|null}
     */
    resolveFile(id, hash, relPath) {
      const root = versionDir(id, hash);
      if (relPath.includes('\0') || relPath.includes('\\')) return null;
      const parts = relPath.split('/').filter((p) => p !== '' && p !== '.');
      if (parts.some((p) => p === '..')) return null;
      const wantsDir = relPath === '' || relPath.endsWith('/');
      const target = path.join(root, ...parts, ...(wantsDir ? ['index.html'] : []));
      if (!target.startsWith(root + path.sep)) return null;
      let info;
      try {
        info = lstatSync(target);
      } catch {
        return null;
      }
      if (info.isSymbolicLink()) return null;
      if (info.isDirectory()) return existsSync(path.join(target, 'index.html')) ? { directory: true } : null;
      if (!info.isFile()) return null;
      return { file: target, size: info.size, mtime: info.mtime };
    },
  };
}

/** @typedef {ReturnType<typeof createBookFileStore>} BookFileStore */
