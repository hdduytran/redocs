# Codebase summary

Navigation only. Read the owning file for behaviour.

## Entry points

- CLI: [`skill/redocs/bin/redocs.mjs`](../skill/redocs/bin/redocs.mjs) — the command table and usage text are the authority for commands and flags.
- Agent contract: [`skill/redocs/SKILL.md`](../skill/redocs/SKILL.md), with branch documents in [`skill/redocs/references/`](../skill/redocs/references/).
- Hub CLI: [`hub/bin/redocs-hub.mjs`](../hub/bin/redocs-hub.mjs) (`serve`, `migrate`, `token create`, `backup`, `restore`); deployment in [`deployment-guide.md`](deployment-guide.md).
- Hub design book: [`hub-book/`](../hub-book/), a ReDocs book (built copy in `hub-book/site/`); rebuild with `redocs finalize hub-book`.
- Tests: the `test` script in [`package.json`](../package.json) runs [`skill/redocs/test/`](../skill/redocs/test/) and [`hub/test/`](../hub/test/); `test:skill` and `test:hub` run one side.

## Module groups (`skill/redocs/lib/`)

File names describe their role; start from the group that owns the change.

| Group | Files start with | Owns |
|---|---|---|
| Book model | `load-book-`, `validate-book-schemas`, `milestone-order-` | Reading a book, schema validation, milestone ordering and variant resolution |
| Rendering | `render-` | Markdown and HTML-fragment extensions, references, the page shell |
| Site output | `site-paths-`, `build-generated-pages`, `command-build-` | `dist/` layout, generated catalog/changes/compare pages, writing the site |
| Gate | `check-book-rules`, `command-check-`, `command-finalize-`, `chrome-cdp-`, `publish-site` | Check rules, finalize, the file:// browser check, and the committed publish folder (`publish.dir`): the source-hash stamp, `RD015` staleness, and copying `dist/` into it |
| Authoring | `command-init-`, `command-add-`, `command-promote-`, `command-ci-` | Commands that scaffold or edit a book, including the GitHub/GitLab release pipelines (`command-ci-pipelines`, also run at `init`) |
| Reviewing | `command-comment` | Comment threads in `comments/<page-id>.jsonl` (add, reply, resolve, list) |
| Agent query | `build-agent-index`, `query-book-index`, `command-query-`, `command-mcp-` | Per-milestone agent index, the query tools (engine in `assets/theme/redocs-query.js`), `redocs query`, `redocs mcp` |
| Upgrade | `redocs-version`, `upgrade-migrations`, `command-upgrade-` | Skill version (from `package.json`), per-release migration steps (prose in [`CHANGELOG.md`](../skill/redocs/CHANGELOG.md)), `redocs upgrade`, check `RD014` |
| Artifacts | `command-embed-`, `load-plugin-registry` | Embedding and the plugin contract |
| Packaging | `command-pack-` | The zip (prefers the committed `publish.dir`, else `dist/`), and `pack --bundle` for a hub |
| Collection | `collection/`, `collection-bundle-manifest`, `command-collection-build` | Catalog model, cross-book search index and entity graph, the portal renderer (shared with the hub), `redocs collection build` |
| Hub publishing | `command-publish-`, `ci-oidc-token-sources` | `redocs publish --hub`, CI OIDC token discovery, the generated `.redocs/hub-publish.sh` and hub CI jobs |
| Shared | `shared-helpers` | Diagnostics, safe paths, stable JSON, hashing, HTML escaping |

## Hub module groups (`hub/lib/`)

| Folder | Owns |
|---|---|
| `config/` | `hub.yaml` schema, loading with defaults, hot reload of `admins`/`teams` |
| `db/` | SQLite (`node:sqlite`, WAL), numbered SQL migrations, book/version/alias and session/token repositories |
| `auth/`, `access/` | Entra ID sign-in, request identity (session, read/publish tokens, admin token), per-book access decision |
| `ci-identity/` | CI OIDC token verification and the `ci.latestRefs` policy |
| `ingest/`, `storage/` | Bundle validation, safe zip extraction, content-addressed version folders |
| `http/` | Server assembly (`create-hub-server`), publish/admin/auth/book-serving routes, security headers, admin page |
| `portal/`, `query/`, `mcp/` | Collection portal per reader, per-version search/agent index cache, `/api/search`, `/api/query`, `/mcp` |
| `llm/` | LLM proxy with model allowlist and daily quota, `/_hub/host.js` and its injection into served pages |
| `maintenance/` | Retention of previews and unaliased versions, backup/restore, the in-process schedule |

Browser scripts for the hub's own pages are in [`hub/assets/`](../hub/assets/); the container is
[`hub/Dockerfile`](../hub/Dockerfile) and the dev stack with a fake issuer is
[`hub/docker-compose.yml`](../hub/docker-compose.yml) with [`hub/dev/`](../hub/dev/).

## Other owners

| Concern | Owner |
|---|---|
| Book, page, entity, receipt, plugin, comment, collection, bundle schemas | [`skill/redocs/schemas/`](../skill/redocs/schemas/) |
| Starter book used by `init` | [`skill/redocs/templates/book-starter/`](../skill/redocs/templates/book-starter/) |
| Reader theme (CSS variables, search, embeds, copy-for-AI, comments, Ask AI panel) | [`skill/redocs/assets/theme/`](../skill/redocs/assets/theme/) |
| Built-in plugins | [`skill/redocs/plugins/`](../skill/redocs/plugins/) |
| Check codes for authors | [`skill/redocs/references/check-codes.md`](../skill/redocs/references/check-codes.md) (kept in sync with `RULE_CODES` by a test) |
| Visual review helper | [`skill/redocs/scripts/screenshot-pages.mjs`](../skill/redocs/scripts/screenshot-pages.mjs) |
| file:// behaviour evidence | [`spikes/file-protocol/`](../spikes/file-protocol/) |
| Architecture, decisions and proposals with diagrams | [ReDocs design book](https://hdduytran.github.io/redocs-book/) |
