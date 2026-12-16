// Unpack an uploaded bundle zip without trusting it: no absolute paths, no `..`, no backslashes,
// no symlinks, no duplicate entries, and caps on entry count and unpacked size (zip bombs).

import { createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { HubHttpError } from '../http/hub-http-error.mjs';

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

const bad = (message) => new HubHttpError(400, 'ERR_BUNDLE_UNSAFE', message);

/** Reject names a hostile zip uses to escape the target folder. */
export function checkEntryName(name) {
  if (!name || name.includes('\0')) throw bad('Zip entry with an empty or NUL name');
  if (name.includes('\\')) throw bad(`Zip entry "${name}" uses a backslash`);
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) throw bad(`Zip entry "${name}" is an absolute path`);
  if (name.split('/').some((part) => part === '..')) throw bad(`Zip entry "${name}" escapes the bundle with ..`);
}

function openZip(file) {
  return new Promise((resolve, reject) => {
    // yauzl rejects absolute/`..`/backslash names itself; checkEntryName() repeats it as a second line.
    yauzl.open(file, { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: false, autoClose: true }, (error, zip) => {
      if (error) reject(bad(`Not a readable zip: ${error.message}`));
      else resolve(zip);
    });
  });
}

function openEntryStream(zip, entry) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => (error ? reject(bad(`Cannot read zip entry "${entry.fileName}": ${error.message}`)) : resolve(stream)));
  });
}

/**
 * Extract `zipFile` into `destDir` (which must exist and be empty).
 * @param {string} zipFile
 * @param {string} destDir
 * @param {{maxUnpackedBytes: number, maxEntries: number}} limits
 * @returns {Promise<{files: number, bytes: number}>}
 * @throws {HubHttpError} 400 for unsafe or unreadable zips, 413 when a limit is exceeded
 */
export async function extractZipSafely(zipFile, destDir, { maxUnpackedBytes, maxEntries }) {
  const root = path.resolve(destDir);
  const zip = await openZip(zipFile);
  let files = 0;
  let entries = 0;
  let bytes = 0;
  try {
    await new Promise((resolve, reject) => {
      const fail = (error) => {
        zip.close();
        reject(error instanceof HubHttpError ? error : bad(`Unsafe or corrupt zip: ${error.message}`));
      };
      zip.on('error', fail);
      zip.on('end', resolve);
      zip.on('entry', async (entry) => {
        try {
          entries += 1;
          if (entries > maxEntries) throw new HubHttpError(413, 'ERR_BUNDLE_TOO_LARGE', `Bundle has more than ${maxEntries} entries`);
          const name = entry.fileName;
          checkEntryName(name);
          if (((entry.externalFileAttributes >>> 16) & S_IFMT) === S_IFLNK) throw bad(`Zip entry "${name}" is a symlink`);
          const target = path.resolve(root, name);
          if (target !== root && !target.startsWith(root + path.sep)) throw bad(`Zip entry "${name}" resolves outside the bundle`);
          if (name.endsWith('/')) {
            mkdirSync(target, { recursive: true });
          } else {
            bytes += entry.uncompressedSize;
            if (bytes > maxUnpackedBytes) throw new HubHttpError(413, 'ERR_BUNDLE_TOO_LARGE', `Bundle unpacks to more than ${maxUnpackedBytes} bytes`);
            mkdirSync(path.dirname(target), { recursive: true });
            const source = await openEntryStream(zip, entry);
            // 'wx' fails on a second entry with the same name instead of silently overwriting it.
            await pipeline(source, createWriteStream(target, { flags: 'wx', mode: 0o644 })).catch((error) => {
              throw error.code === 'EEXIST' ? bad(`Zip entry "${name}" appears twice`) : error;
            });
            files += 1;
          }
          zip.readEntry();
        } catch (error) {
          fail(error);
        }
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  return { files, bytes };
}

/**
 * Copy a request stream to a file, failing with 413 once more than `maxBytes` arrive.
 * @param {import('node:stream').Readable} source
 * @param {string} file
 * @param {number} maxBytes
 * @returns {Promise<number>} bytes written
 */
export async function writeStreamWithLimit(source, file, maxBytes) {
  let seen = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) callback(new HubHttpError(413, 'ERR_BUNDLE_TOO_LARGE', `Upload is larger than ${maxBytes} bytes`));
      else callback(null, chunk);
    },
  });
  await pipeline(source, limiter, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
  return seen;
}
