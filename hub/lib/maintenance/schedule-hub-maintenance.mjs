// In-process timers: hourly retention (and llm_usage purge), and optional scheduled backups
// (hub.yaml backup.intervalHours, keeping backup.keep files). Timers are unref'd so they never
// hold the process open, and failures are logged, never thrown.

import { createBackup, pruneBackups } from './backup-and-restore.mjs';
import { runRetention } from './alias-and-version-retention.mjs';

const HOUR_MS = 60 * 60 * 1000;
const FIRST_RETENTION_DELAY_MS = 60 * 1000;

/**
 * @param {object} hub context from createHubServer
 * @returns {() => void} stop
 */
export function scheduleHubMaintenance(hub) {
  const timers = [];
  const retention = () => {
    try {
      runRetention(hub);
    } catch (error) {
      hub.log.error({ err: error.message }, 'retention failed');
    }
  };
  timers.push(setTimeout(retention, FIRST_RETENTION_DELAY_MS), setInterval(retention, HOUR_MS));

  const { intervalHours, dir, keep } = hub.config.backup;
  if (intervalHours) {
    let running = false;
    timers.push(setInterval(async () => {
      if (running) return;
      running = true;
      try {
        const { file, bytes } = await createBackup({ dataDir: hub.config.dataDir, outDir: dir, db: hub.db });
        const pruned = pruneBackups(dir, keep);
        hub.log.info({ file, bytes, pruned }, 'scheduled backup written');
      } catch (error) {
        hub.log.error({ err: error.message }, 'scheduled backup failed');
      } finally {
        running = false;
      }
    }, intervalHours * HOUR_MS));
  }
  for (const timer of timers) timer.unref();
  return () => timers.forEach((t) => clearTimeout(t));
}
