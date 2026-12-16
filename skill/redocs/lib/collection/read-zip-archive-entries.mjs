// Minimal, dependency-free zip extraction for book zips and bundles (`redocs pack`, `pack
// --bundle`). The skill only ships a zip *writer* (yazl); reading needs no more than the central
// directory plus stored/deflated entries, which node:zlib covers. Entry names are untrusted:
// absolute paths, `..` segments and backslashes are rejected, and the total uncompressed size is
// capped so a hostile archive cannot fill the disk.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { RedocsError, resolveInside } from '../shared-helpers.mjs';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;
/** Default cap on the sum of uncompressed entry sizes (1 GiB). */
export const MAX_UNZIPPED_BYTES = 1024 * 1024 * 1024;

function zipError(file, message) {
  return new RedocsError(`${file}: ${message}`, { code: 'ERR_REDOCS_ARGS', hint: 'Pass a zip made by `redocs pack` (or `redocs pack --bundle`).' });
}

function findEndOfCentralDirectory(buffer, file) {
  const stop = Math.max(0, buffer.length - EOCD_MIN - MAX_COMMENT);
  for (let at = buffer.length - EOCD_MIN; at >= stop; at -= 1) {
    if (buffer.readUInt32LE(at) === EOCD_SIGNATURE) return at;
  }
  throw zipError(file, 'not a zip archive (no end of central directory)');
}

/** Reject names that could escape the target folder; returns a clean POSIX relative path. */
function safeEntryName(name, file) {
  if (!name || name.includes('\\') || name.startsWith('/') || /^[a-zA-Z]:/.test(name) || name.includes('\0')) {
    throw zipError(file, `unsafe entry name ${JSON.stringify(name)}`);
  }
  const parts = name.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) throw zipError(file, `unsafe entry name ${JSON.stringify(name)}`);
  return parts.join('/');
}

/**
 * List the file entries of a zip held in memory (directories are skipped).
 * @param {Buffer} buffer
 * @param {string} [file] shown in error messages
 * @returns {Array<{name: string, method: number, compressedSize: number, size: number, offset: number}>}
 */
export function listZipEntries(buffer, file = 'zip') {
  const eocd = findEndOfCentralDirectory(buffer, file);
  const count = buffer.readUInt16LE(eocd + 10);
  const dirOffset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw zipError(file, 'zip64 archives are not supported');
  const entries = [];
  let at = dirOffset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== CENTRAL_SIGNATURE) throw zipError(file, 'corrupt central directory');
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const compressedSize = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const offset = buffer.readUInt32LE(at + 42);
    const raw = buffer.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    if (flags & 0x1) throw zipError(file, `encrypted entry ${JSON.stringify(raw)}`);
    if (raw.endsWith('/')) continue;
    if (method !== 0 && method !== 8) throw zipError(file, `entry ${JSON.stringify(raw)} uses unsupported compression method ${method}`);
    entries.push({ name: safeEntryName(raw, file), method, compressedSize, size, offset });
  }
  return entries;
}

function entryData(buffer, entry, file) {
  const at = entry.offset;
  if (at + 30 > buffer.length || buffer.readUInt32LE(at) !== LOCAL_SIGNATURE) throw zipError(file, `corrupt local header for ${entry.name}`);
  const start = at + 30 + buffer.readUInt16LE(at + 26) + buffer.readUInt16LE(at + 28);
  const raw = buffer.subarray(start, start + entry.compressedSize);
  let data;
  try {
    data = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(entry.size, 1) });
  } catch (error) {
    throw zipError(file, `cannot inflate ${entry.name}: ${error.message}`);
  }
  if (data.length !== entry.size) throw zipError(file, `size mismatch for ${entry.name}`);
  return data;
}

/**
 * Extract every file of a zip into `targetDir` (created when missing).
 * @param {string} zipFile path of the archive
 * @param {string} targetDir destination folder
 * @param {{maxBytes?: number}} [options] cap on the total uncompressed size
 * @returns {string[]} extracted POSIX relative paths, sorted
 * @throws {RedocsError} ERR_REDOCS_ARGS for a malformed, unsafe or oversized archive
 */
export function extractZip(zipFile, targetDir, { maxBytes = MAX_UNZIPPED_BYTES } = {}) {
  const shown = path.basename(zipFile);
  const buffer = readFileSync(zipFile);
  const entries = listZipEntries(buffer, shown);
  const total = entries.reduce((sum, e) => sum + e.size, 0);
  if (total > maxBytes) throw zipError(shown, `uncompressed size ${total} bytes exceeds the ${maxBytes} byte limit`);
  mkdirSync(targetDir, { recursive: true });
  for (const entry of entries) {
    const target = resolveInside(targetDir, entry.name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, entryData(buffer, entry, shown));
  }
  return entries.map((e) => e.name).sort();
}
