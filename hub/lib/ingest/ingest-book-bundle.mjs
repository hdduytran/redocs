// Ingest one bundle upload: ownership check -> bounded upload to staging -> safe unzip ->
// manifest validation -> atomic move into books/<id>/<hash>/ -> versions row + audit.
// Re-publishing a version that already exists is a no-op (200), so CI retries are safe.

import path from 'node:path';
import { HubHttpError } from '../http/hub-http-error.mjs';
import { extractZipSafely, writeStreamWithLimit } from '../storage/extract-zip-safely.mjs';
import { locateSiteRoot, readBundleManifest } from './read-bundle-manifest.mjs';

/**
 * Decide whether `identity` may publish to book `id` before reading the upload.
 * @returns {{book: object|null}} the existing book, or null when it will be registered
 * @throws {HubHttpError} 403 when another repo owns the id or auto-registration is off
 */
export function checkPublishOwnership(catalog, config, id, identity) {
  const book = catalog.getBook(id);
  if (book && book.repo !== identity.repo) {
    throw new HubHttpError(403, 'ERR_BOOK_OWNED', `Book "${id}" belongs to ${book.repo}; an admin can transfer it`);
  }
  if (!book && !config.autoRegister) {
    throw new HubHttpError(403, 'ERR_BOOK_NOT_REGISTERED', `Book "${id}" is not registered and this hub does not auto-register; ask an admin`);
  }
  return { book };
}

/**
 * @param {{id: string, sourceHash: string, body: import('node:stream').Readable,
 *   identity: import('../ci-identity/verify-ci-oidc-token.mjs').CiIdentity}} upload
 * @param {{catalog: import('../db/book-catalog-repository.mjs').BookCatalog,
 *   files: import('../storage/book-file-store.mjs').BookFileStore,
 *   config: import('../config/load-hub-config.mjs').HubConfig,
 *   log: {warn: Function}, events?: import('node:events').EventEmitter}} deps
 * @returns {Promise<{status: 200|201, body: object}>}
 */
export async function ingestBookBundle({ id, sourceHash, body, identity }, { catalog, files, config, log, events }) {
  const result = (status, state) => ({ status, body: { id, sourceHash, status: state, url: `/b/${id}/${sourceHash}/` } });
  let { book } = checkPublishOwnership(catalog, config, id, identity);
  if (book && catalog.getVersion(id, sourceHash)) {
    body.resume();
    return result(200, 'exists');
  }

  const work = files.createWorkDir();
  try {
    const zipFile = path.join(work, 'upload.zip');
    await writeStreamWithLimit(body, zipFile, config.limits.maxUploadBytes);
    const extractDir = path.join(work, 'site');
    const { bytes } = await extractZipSafely(zipFile, extractDir, config.limits);
    const siteDir = locateSiteRoot(extractDir);
    const { manifest, derived } = readBundleManifest(siteDir, { id });
    if (manifest.id !== id) throw new HubHttpError(400, 'ERR_BUNDLE_MISMATCH', `Bundle is for book "${manifest.id}", not "${id}"`);
    if (manifest.sourceHash !== sourceHash) throw new HubHttpError(400, 'ERR_BUNDLE_MISMATCH', `Bundle sourceHash is ${manifest.sourceHash}, not ${sourceHash}`);
    if (derived) log.warn({ id, sourceHash }, 'bundle has no redocs-bundle.json; derived a minimal manifest with visibility org');

    // Re-check after the (slow) upload: another publish may have registered or added this version.
    // From here to the insert everything is synchronous, so no other request can interleave.
    ({ book } = checkPublishOwnership(catalog, config, id, identity));
    if (book && catalog.getVersion(id, sourceHash)) return result(200, 'exists');
    if (files.commitVersion(siteDir, id, sourceHash) === 'exists') {
      // A folder without a versions row is debris from a crash between rename and insert.
      files.removeVersion(id, sourceHash);
      files.commitVersion(siteDir, id, sourceHash);
    }
    try {
      catalog.addVersion({ id, hash: sourceHash, manifest, publishedBy: identity.actor, bytes, register: book ? null : { repo: identity.repo } });
    } catch (error) {
      files.removeVersion(id, sourceHash);
      throw error;
    }
    events?.emit('version:added', { id, sourceHash, dir: files.versionDir(id, sourceHash), manifest });
    return result(201, 'created');
  } finally {
    files.discardWorkDir(work);
  }
}
