# Operate: backup, restore, retention

## Backup

```bash
docker exec redocs-hub node hub/bin/redocs-hub.mjs backup     # -> /data/backups/*.tar.gz
```

A backup is a `VACUUM INTO` copy of [[ds:hub-db]] plus `books/` in one `.tar.gz`, taken while the hub serves. With `backup.intervalHours` the hub takes them itself and keeps `backup.keep`. Copy them off the volume.

## Restore

Stop the hub, then restore into an empty data directory (or `--force`):

```bash
docker run --rm -v hub-data:/data -v "$PWD/backups:/restore:ro" redocs-hub \
  node hub/bin/redocs-hub.mjs restore /restore/<file>.tar.gz --force
```

Restore runs migrations, so an older backup opens on a newer hub.

## Retention

Runs a minute after start, then hourly:

- `pr-<n>` aliases not updated for `retention.prPreviewDays` (30) are deleted.
- Versions no alias points at are deleted after `retention.unaliasedVersionDays` (7); versions a `v*` tag ever pointed at are kept.

## Tokens and admin

- `redocs-hub token create --publish --repo <github:owner/name | gitlab:host/group/name>`: for repositories without CI OIDC.
- `redocs-hub token create --read --user <email>`: for agents using `/mcp`.
- `/admin`: books, versions, aliases, audit log; lock a book's access; transfer a book to another repository.
