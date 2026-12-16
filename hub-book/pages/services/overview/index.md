# Services

| Component | Where | Role |
|---|---|---|
| [[svc:hub-server]] | `hub/` (Fastify, Node 24) | Ingests bundles, serves books and the portal, signs readers in, decides access, proxies the shared LLM, exposes `/api/*` and `/mcp`. |
| [[svc:redocs-cli]] | `skill/redocs/bin/redocs.mjs` | `pack --bundle`, `publish --hub`, `ci --hub` (writes the pipelines) and `collection build` (the static portal without a server). |
| [[svc:hub-publish-script]] | `.redocs/hub-publish.sh`, written by `redocs ci --hub` | Runs in CI with only `curl`, `zip` and `jq`: builds the bundle manifest, gets a token and uploads. |
| [[svc:reverse-proxy]] | operator's choice | Terminates TLS in front of the hub. The hub listens on plain HTTP. |

## Hub server modules

| Module | Folder | Responsibility |
|---|---|---|
| Config | `hub/lib/config/` | Loads and validates `hub.yaml`; `admins` and `teams` reload on change. |
| Database | `hub/lib/db/` | [[ds:hub-db]]: numbered migrations, a `VACUUM INTO` backup before each one. |
| Storage | `hub/lib/storage/` | [[ds:book-store]]: safe unzip into staging, then an atomic rename. |
| CI identity | `hub/lib/ci-identity/` | Verifies [[int:github-actions]] and [[int:gitlab-ci]] OIDC tokens and hub publish tokens. |
| Auth | `hub/lib/auth/` | [[int:entra-id]] sign-in (authorization code + PKCE), sessions, read tokens. |
| Access | `hub/lib/access/decide-book-access.mjs` | `canRead`, the **only** access decision. |
| Portal, query, MCP | `hub/lib/portal/`, `hub/lib/query/`, `hub/lib/mcp/` | Collection views, search and agent tools filtered by `canRead`. |
| LLM proxy | `hub/lib/llm/` | Shared model for Ask AI via [[int:llm-provider]], with quotas. |
| Maintenance | `hub/lib/maintenance/` | Retention and scheduled backups to [[ds:backups]]. |
