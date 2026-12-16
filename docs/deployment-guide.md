# Deployment guide: ReDocs hub

The hub (`hub/`) is an optional single-container server that receives built book bundles from CI
and serves them with sign-in (Azure AD / Entra ID, or no sign-in) and per-book access. A book
without a hub still builds to `file://` HTML exactly as before. Book-side setup (the
`collection` block, `redocs ci --hub`, `redocs publish`) is in
[`skill/redocs/references/collection-and-hub.md`](../skill/redocs/references/collection-and-hub.md).

## Shape

- One process and one volume (`/data`): `hub.db` (SQLite, WAL) and `books/` (unpacked versions).
  Run **one replica**; SQLite and the in-process maintenance timers assume a single writer.
- Listens on plain HTTP (`listen.port`, default 8080). Put TLS on a reverse proxy or ingress in
  front. By default the hub ignores `X-Forwarded-*` headers and uses the TCP peer as the client
  IP. Behind a proxy, set `trustProxy` in `hub.yaml` to the proxy's addresses (or a hop count) so
  the real client IP (used for the anonymous LLM quota) is seen; `trustProxy: true` trusts any
  sender, so use it only when the container port is unreachable except through the proxy.
  Otherwise a client can spoof its IP and reset its anonymous quota at will.
- Configuration is a YAML file (`REDOCS_HUB_CONFIG`, default in the image
  `/etc/redocs-hub/hub.yaml`). Secrets come only from environment variables.

## Build and run

Build from the repository root (the hub imports `skill/redocs/lib` at runtime):

```bash
docker build -f hub/Dockerfile -t redocs-hub .
docker run -d --name redocs-hub \
  -v hub-data:/data \
  -v "$PWD/hub.yaml:/etc/redocs-hub/hub.yaml:ro" \
  -e REDOCS_HUB_ENTRA_CLIENT_SECRET \
  -e REDOCS_HUB_COOKIE_SECRET \
  -p 8080:8080 redocs-hub
```

The image is `node:24-slim`, runs as the `node` user (uid 1000), declares `VOLUME /data` and a
`HEALTHCHECK` on `GET /healthz` (which checks the database). The healthcheck assumes the default
port 8080; if you change `listen.port`, override the healthcheck too. Migrations run at start;
`redocs-hub migrate` runs them alone.

Without Docker: `cd hub && npm ci && node bin/redocs-hub.mjs serve --config hub.yaml` (Node 24+;
`skill/redocs` needs its own `npm ci` too).

### Environment variables

| Variable | Needed | Purpose |
|---|---|---|
| `REDOCS_HUB_CONFIG` | no | Path to `hub.yaml` (the image sets it; `--config` overrides). |
| `REDOCS_HUB_ENTRA_CLIENT_SECRET` | `auth.mode: entra` | Client secret of the app registration. The name is configurable with `auth.entra.clientSecretEnv`. |
| `REDOCS_HUB_COOKIE_SECRET` | recommended | Signs session cookies. When unset a random one is generated per start, so every restart signs everyone out. |
| `REDOCS_HUB_ADMIN_TOKEN` | `auth.mode: none` | Bearer token for the admin API (there is no sign-in to identify admins). Without it the admin API is disabled. |
| `REDOCS_HUB_LLM_KEY` | with `llm` | Provider key for the shared Ask AI model. The name is configurable with `llm.apiKeyEnv`; when empty the LLM proxy is off. |

## Entra ID app registration

Create one app registration (single tenant) in the Entra admin center:

1. **Authentication → Web → Redirect URI**: `<publicUrl>/auth/callback`. If you use `booksHost`,
   add `<booksHost>/auth/callback` as well. Nothing else is needed: no API permissions beyond
   the default sign-in (the hub asks for `openid profile email`), no app roles, no group claims.
2. **Certificates & secrets**: create a client secret and pass it as
   `REDOCS_HUB_ENTRA_CLIENT_SECRET`.
3. Put the **Directory (tenant) ID** and **Application (client) ID** in `hub.yaml`.

Teams and admins are defined in `hub.yaml` by email, not by Entra groups, so changing who is in
a team never needs a directory change. Changes to `admins` and `teams` reload without a restart.

## `hub.yaml`

[`hub/hub.example.yaml`](../hub/hub.example.yaml) is the annotated reference; the schema is
[`hub/lib/config/hub-config.schema.json`](../hub/lib/config/hub-config.schema.json). The keys:

| Key | Meaning |
|---|---|
| `publicUrl` | The origin readers use. CI OIDC tokens must carry it as their audience. With `http:` session cookies lose the `Secure` flag (a startup warning says so). |
| `booksHost` | Optional second origin that serves `/b/*`, so book scripts never run on the hub origin. |
| `title` | Portal title (default `Documentation`). |
| `dataDir`, `listen.host`, `listen.port` | Storage and bind address (defaults `/data`, `0.0.0.0`, `8080`). |
| `trustProxy` | Which reverse proxies may set `X-Forwarded-For/-Host/-Proto`: `false` (default, headers ignored), a list of proxy IPs/CIDRs (e.g. `[10.0.0.0/8]`), a hop count, or `true` (any sender; only when the port is reachable through the proxy alone). Restart to change. |
| `auth.mode` | `entra` (default) or `none`. With `none` there is no sign-in: `public` and `org` books are readable by anyone, `restricted` books are not served, and the admin API uses `REDOCS_HUB_ADMIN_TOKEN`. |
| `auth.entra` | `tenantId`, `clientId`, `clientSecretEnv`, optional `authority` (default `https://login.microsoftonline.com/<tenantId>/v2.0`). |
| `admins` | Emails allowed to use `/admin` and the admin API. |
| `teams` | Team name -> member emails; books grant `restricted` access by team. |
| `ci.trustedIssuers` | CI OIDC issuers allowed to publish: `kind` (`github`/`gitlab`), `issuer`, optional `host`, and `namespaces` (only repositories under these owners/groups may publish). |
| `ci.latestRefs` | Refs that may move a book's `latest` alias for OIDC publishes. Default `[default-branch, "refs/tags/*"]`; `default-branch` is the first branch that moved `latest`, remembered per book (an admin repo transfer resets it). Tag publishes never move `latest` from the generated pipelines. |
| `autoRegister` | The first publish of an unknown book id binds that id to the publishing repository. |
| `limits` | `maxUploadBytes`, `maxUnpackedBytes`, `maxEntries` for uploaded bundles. |
| `retention` | `prPreviewDays` (default 30): `pr-<n>` aliases not updated for that long are deleted. `unaliasedVersionDays` (default 7): versions no alias points at are deleted; versions a `v<tag>` alias ever pointed at are kept. Runs a minute after start, then hourly. |
| `backup` | `dir` (default `<dataDir>/backups`), `intervalHours` (unset: no scheduled backups), `keep` (default 7). |
| `llm` | Optional shared model for Ask AI, below. |

Minimal hub without sign-in (an internal network, public and org books only):

```yaml
publicUrl: https://docs.internal.example
auth: { mode: none }
ci:
  trustedIssuers:
    - { kind: github, issuer: https://token.actions.githubusercontent.com, namespaces: [acme] }
```

## Shared model for Ask AI (`llm`)

When `llm` is set and its key variable is non-empty, the hub proxies `/api/llm/v1/messages`
(Anthropic), `/api/llm/v1/chat/completions` (OpenAI-compatible, including Azure OpenAI) and
`/api/llm/v1/models`, and every served book page gets one extra
`<script src="/_hub/host.js">` that tells the Ask AI panel to use it with the reader's session.

- Only signed-in readers may use it, unless `llm.anonymous.enabled` (then quota is per client IP,
  `tokensPerIpPerDay`). Publish and read tokens are not accepted by the proxy.
- `models` is an allowlist; the first is the default. Other models get `400 ERR_LLM_MODEL`.
- `quota.tokensPerUserPerDay` (default 200000, UTC days) is counted from provider usage reports
  in the `llm_usage` table; above it the proxy answers `429 ERR_LLM_QUOTA` with `Retry-After`.
- Prompts and answers are streamed through and never logged or stored.
- Readers can always switch to their own key in *Model settings*; requests then go from the
  browser straight to their endpoint, not through the hub.

## Backup and restore

```bash
docker exec redocs-hub node hub/bin/redocs-hub.mjs backup            # -> /data/backups/*.tar.gz
docker exec redocs-hub node hub/bin/redocs-hub.mjs backup --out /data/elsewhere
```

A backup is a consistent `VACUUM INTO` copy of `hub.db` plus `books/`, in one `.tar.gz`; it can
run while the hub serves. With `backup.intervalHours` the hub also takes backups itself and keeps
the newest `backup.keep`. Copy backups off the volume (they sit on the same disk by default).

Restore with the hub stopped, into an empty data directory (or `--force` to replace one):

```bash
docker run --rm -v hub-data:/data -v "$PWD/backups:/restore:ro" redocs-hub \
  node hub/bin/redocs-hub.mjs restore /restore/<file>.tar.gz --force
```

Restore runs the migrations, so a backup from an older hub version opens on a newer one.

## Operating

- `GET /healthz` returns `{"ok":true,"mode":"entra|none"}` when the database answers.
- `/admin` (hub admins) lists books, versions, aliases and the audit log; it can lock a book's access
  (overriding `book.json`) and transfer a book to another repository. Personal tokens are at `/me/tokens`; `redocs-hub token create` mints
  publish tokens (for repos without CI OIDC) and read tokens (for agents using `/mcp`).
- Readers: the portal at `/`, books at `/b/<id>/latest/`, search and query API under `/api/`,
  and MCP over HTTP at `/mcp` (anonymous callers see public books; a read token sees that user's).

## Local development stack

`docker compose -f hub/docker-compose.yml up --build` runs the hub with a fake Entra / CI OIDC
issuer (`hub/dev/`); the file's header lists the URLs and how to mint a CI token. It binds host
ports 8080, 9400 and 9401. It is for development only.
