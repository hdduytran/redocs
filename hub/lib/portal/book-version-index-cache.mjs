// Per-version indexes read from the extracted sites: the collection search data of a book
// (built at ingest, from the agent index the book already ships) and the per-milestone agent
// index the query tools run on. Versions are immutable, so entries are keyed by id@hash and only
// ever dropped (version removed, or evicted by the size cap and rebuilt on the next use).

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { buildBookSearchData } from '../../../skill/redocs/lib/collection/collection-core.mjs';
import { SITE } from '../../../skill/redocs/lib/site-paths-and-urls.mjs';
import { createLruCache } from './bounded-lru-cache.mjs';

const SEARCH_ENTRIES = 512;
const AGENT_ENTRIES = 64;
const MILESTONE_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Thrown when a version has no agent index for a milestone (built with chat disabled, or unknown). */
export class MissingAgentIndexError extends Error {}

/** Parse `window.__REDOCS_AGENT_INDEX=<json>;` written by the book build. */
function readAgentIndex(file) {
  const text = readFileSync(file, 'utf8').trim();
  const prefix = 'window.__REDOCS_AGENT_INDEX=';
  if (!text.startsWith(prefix)) throw new MissingAgentIndexError(`${path.basename(file)} is not a ReDocs agent index`);
  return JSON.parse(text.slice(prefix.length).replace(/;$/, ''));
}

/**
 * @param {{files: {versionDir: (id: string, hash: string) => string}, catalog: object,
 *   events: import('node:events').EventEmitter, log: {warn: Function}}} hub
 */
export function createBookVersionIndexCache(hub) {
  const search = createLruCache(SEARCH_ENTRIES);
  const agent = createLruCache(AGENT_ENTRIES);

  /** Collection search data of one version, or null when the site has no index to read. */
  function searchData(id, hash, manifest) {
    return search.getOrCreate(`${id}@${hash}`, () => {
      try {
        return buildBookSearchData(hub.files.versionDir(id, hash), manifest);
      } catch (error) {
        hub.log.warn({ id, sourceHash: hash, err: error.message }, 'book has no search index; it is listed but not searchable');
        return null;
      }
    });
  }

  /**
   * Agent index of one milestone of a version (for the book_* tools).
   * @throws {MissingAgentIndexError}
   */
  function agentIndex(id, hash, milestone) {
    if (!MILESTONE_PATTERN.test(milestone)) throw new MissingAgentIndexError(`Unknown milestone '${milestone}'`);
    return agent.getOrCreate(`${id}@${hash}@${milestone}`, () => {
      const file = path.join(hub.files.versionDir(id, hash), SITE.agentIndexOut(milestone));
      if (!existsSync(file)) throw new MissingAgentIndexError(`Book '${id}' has no agent index for milestone '${milestone}' (built with chat disabled, or no such milestone)`);
      return readAgentIndex(file);
    });
  }

  // Build search data at ingest so the first reader does not pay for it.
  hub.events.on('version:added', ({ id, sourceHash, manifest }) => searchData(id, sourceHash, manifest));
  hub.events.on('version:removed', ({ id, sourceHash }) => {
    const prefix = `${id}@${sourceHash}`;
    search.deleteWhere((key) => key === prefix);
    agent.deleteWhere((key) => key.startsWith(`${prefix}@`));
  });

  return { searchData, agentIndex };
}
