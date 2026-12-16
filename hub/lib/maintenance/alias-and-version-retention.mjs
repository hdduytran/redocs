// Housekeeping the hub runs by itself (at startup and hourly), configured by hub.yaml retention:
// - pr-<n> preview aliases not updated for prPreviewDays are deleted (CI normally deletes them
//   when the PR/MR closes; this catches closed PRs whose cleanup job never ran);
// - versions no alias points at are deleted once older than unaliasedVersionDays, except a
//   version a v<tag> alias ever pointed at (tag versions are kept for good).
// Every deletion is audited with actor "retention" and announced as version:removed.

const DAY_MS = 86400000;

/**
 * @param {object} hub context from createHubServer
 * @param {number} [now] epoch ms (tests pass a future time)
 * @returns {{aliases: string[], versions: string[]}} "<id>/<alias>" and "<id>@<hash>" removed
 */
export function runRetention(hub, now = Date.now()) {
  const { prPreviewDays, unaliasedVersionDays } = hub.config.retention;
  const prCutoff = new Date(now - prPreviewDays * DAY_MS).toISOString();
  const removed = { aliases: [], versions: [] };
  for (const alias of hub.catalog.listAllAliases()) {
    if (!alias.name.startsWith('pr-') || alias.updatedAt >= prCutoff) continue;
    if (hub.catalog.deleteAlias({ id: alias.bookId, name: alias.name, actor: 'retention' })) removed.aliases.push(`${alias.bookId}/${alias.name}`);
  }
  const versionCutoff = new Date(now - unaliasedVersionDays * DAY_MS).toISOString();
  for (const version of hub.catalog.listUnaliasedVersions(versionCutoff)) {
    if (hub.catalog.versionEverTagged(version.bookId, version.sourceHash)) continue;
    if (!hub.catalog.deleteVersion({ id: version.bookId, hash: version.sourceHash, actor: 'retention' })) continue;
    hub.files.removeVersion(version.bookId, version.sourceHash);
    hub.events.emit('version:removed', { id: version.bookId, sourceHash: version.sourceHash });
    removed.versions.push(`${version.bookId}@${version.sourceHash}`);
  }
  hub.llmQuota?.purge();
  if (removed.aliases.length || removed.versions.length) hub.log.info(removed, 'retention removed expired previews and unaliased versions');
  return removed;
}
