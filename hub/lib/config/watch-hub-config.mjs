// Live view of hub.yaml. Admins and teams reload when the file changes, so access follows the
// file without a restart. Other settings (Entra, issuers, data dir) are wired into long-lived
// objects at startup, so a change to them is logged as "restart required" and ignored.

import { watch } from 'node:fs';
import path from 'node:path';
import { loadHubConfig } from './load-hub-config.mjs';

const LIVE_KEYS = ['admins', 'teams'];
const DEBOUNCE_MS = 100;

/**
 * Wrap a loaded config in a holder whose `current` follows edits to the file.
 * The parent directory is watched (not the file) so editors that replace the file and
 * Kubernetes ConfigMap symlink swaps are both seen.
 * @param {import('./load-hub-config.mjs').HubConfig} initial
 * @param {{log?: {info: Function, warn: Function, error: Function}, watchFile?: boolean, overrides?: object}} [options]
 * @returns {{readonly current: import('./load-hub-config.mjs').HubConfig, reload(): boolean, close(): void}}
 */
export function createConfigHolder(initial, { log = console, watchFile = true, overrides = {} } = {}) {
  let current = initial;
  let watcher = null;
  let timer = null;

  /** Re-read the file; apply live keys. Returns true when something changed. */
  function reload() {
    if (!initial.file) return false;
    let next;
    try {
      next = loadHubConfig(initial.file, overrides);
    } catch (error) {
      log.error({ err: error.message }, 'hub.yaml reload failed; keeping the previous admins and teams');
      return false;
    }
    const changedLive = LIVE_KEYS.filter((key) => JSON.stringify(next[key]) !== JSON.stringify(current[key]));
    const changedOther = Object.keys(next).filter((key) => !LIVE_KEYS.includes(key) && JSON.stringify(next[key]) !== JSON.stringify(initial[key]));
    if (changedOther.length) log.warn({ keys: changedOther }, 'hub.yaml changed settings that need a restart; they are ignored until then');
    if (!changedLive.length) return false;
    const patch = Object.fromEntries(LIVE_KEYS.map((key) => [key, next[key]]));
    current = Object.freeze({ ...current, ...patch });
    log.info({ keys: changedLive }, 'hub.yaml reloaded');
    return true;
  }

  if (watchFile && initial.file) {
    const base = path.basename(initial.file);
    try {
      watcher = watch(path.dirname(initial.file), (_event, name) => {
        if (name && name !== base && name !== '..data') return;
        clearTimeout(timer);
        timer = setTimeout(reload, DEBOUNCE_MS);
      });
      watcher.on('error', (error) => log.error({ err: error.message }, 'hub.yaml watcher failed; admins/teams reload needs a restart'));
    } catch (error) {
      log.error({ err: error.message }, 'cannot watch hub.yaml; admins/teams reload needs a restart');
    }
  }

  current = Object.freeze({ ...current });
  return {
    get current() { return current; },
    reload,
    close() {
      clearTimeout(timer);
      watcher?.close();
    },
  };
}
