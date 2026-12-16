# Collections and the ReDocs hub

Many books can be served together: by a **static collection** (a portal built from
`collection.json`, no server) or by a **ReDocs hub** (one container with sign-in and per-book
access). A book needs nothing to take part; the `collection` block in `book.json` is optional and
only describes how the book is grouped and who may read it. Without a hub nothing changes: the
book still opens over `file://`.

## The `collection` block

```json
"collection": {
  "team": "payments",
  "tags": ["billing", "core"],
  "owners": ["alice@acme.com", "team:payments-leads"],
  "access": { "visibility": "restricted", "teams": ["payments", "finance"], "users": ["bob@acme.com"] }
}
```

| Field | Meaning |
|---|---|
| `team` | Owning team; the catalog groups books by it. |
| `tags` | Free-form labels for filtering the catalog. |
| `owners` | Who answers for the book: emails, or `team:<name>` for a hub team. |
| `access.visibility` | `public`, `org` (default) or `restricted`, see below. |
| `access.teams` | Hub team names (lowercase slug). Only used with `restricted`. |
| `access.users` | Emails/UPNs. Only used with `restricted`. |

| Visibility | Who can read it on a hub |
|---|---|
| `public` | Anyone, without signing in. Set it only on purpose: the hub lists every public book on its admin page. |
| `org` (default) | Any signed-in user. When the hub runs `auth.mode: none`, anyone. |
| `restricted` | Only members of the listed `teams` and the listed `users`. A hub with `auth.mode: none` does not serve restricted books. |

Team names are defined in the hub's `hub.yaml` (team -> member emails), not in Azure AD groups, so
changing who is in a team never needs a book edit. Access is **declared** in `book.json` and
**decided** by the hub; a static collection has no per-book access control and only includes
`public` and `org` books.

`check` validates the block: `RD001` for a wrong shape, `RD016` when `restricted` lists nobody
(error) or when `teams`/`users` are set on a `public`/`org` book (warning, a hub ignores them).

## Bundle format

A hub never builds a book; it receives a **bundle**: `<id>-book.zip` (the same layout as `pack`)
with `redocs-bundle.json` in the site root, `<id>-book/redocs-bundle.json` next to `index.html`
(schema: `schemas/bundle.schema.json`). `redocs pack <book> --bundle` writes it; a hub also
accepts the manifest at the zip root.

```json
{
  "schema": "redocs/bundle",
  "id": "payments",
  "title": "Payments platform",
  "summary": "How money moves",
  "redocsVersion": "0.5.0",
  "sourceHash": "sha256:…",
  "milestones": [{ "id": "v1", "current": true }, { "id": "target", "current": false }],
  "collection": { "team": "payments", "access": { "visibility": "org" } },
  "source": { "provider": "github", "host": "github.com", "repo": "acme/payments", "ref": "main", "commit": "…", "pr": 42 },
  "entities": [{ "id": "svc:billing", "type": "service", "title": "Billing" }]
}
```

- `sourceHash` comes from the built site's `_redocs/build.json` and is the version id: the same
  sources always give the same hash.
- `collection` is always written with defaults filled in (`visibility` defaults to `org`;
  `teams`/`users` appear only for `restricted`).
- `source` is informational; `pr` marks a pull/merge request preview.
- The manifest is derived by `buildBundleManifest(book, { source })` in
  `lib/collection-bundle-manifest.mjs`; `validateBundleManifest` checks one read from a zip.

## Static collection file

`collection.json` (schema: `schemas/collection.schema.json`) lists the books of a static portal.
Each entry names exactly one source:

```json
{
  "schema": "redocs/collection",
  "title": "Acme architecture",
  "books": [
    { "dir": "../payments-book" },
    { "zip": "https://example.com/releases/orders-book.zip" },
    { "git": "https://github.com/acme/search.git", "ref": "main", "path": "docs/book" }
  ]
}
```

## Static collection build

```bash
redocs collection build collection.json --out public
```

- Every source is fetched (`{dir}` a book folder or built site, `{zip}` a local path or an
  https URL, `{git}` a shallow fetch of `ref` that needs the committed `publish.dir`).
- Only `public` and `org` books are kept: a static site cannot enforce per-book access, so
  `restricted` books are skipped with a warning before their text is indexed.
- Layout: the portal pages (`index.html`, `teams/`, `entities/`, `search.html`) at the root, each
  book copied to `b/<id>/latest/`, and `collection-search-index.js` for cross-book search. It all
  opens over `file://` and deploys to any static host.
- **stale**: the published site was built from older sources than the book (the same test as
  `RD015`); known for `{dir}` and `{git}` sources, never for zips. **ReDocs drift**: the book was
  built with an older ReDocs than the newest book in the collection. Both show as badges.
- A broken source is reported in the receipt and fails the command (exit 1); the other books are
  still written. `--out` must be empty or an earlier output (it holds `_redocs/collection.json`).
- [`templates/docs-hub/`](../templates/docs-hub/) is a ready repository (GitHub Actions or GitLab
  CI to Pages) with a guide to put the site behind sign-in.

## ReDocs hub

A hub (`hub/` in the ReDocs repository, one container) receives bundles from CI and serves them
with sign-in (Azure AD / Entra ID, or `auth.mode: none`) and per-book access. A book takes part by:

1. a `collection` block in `book.json` (above);
2. `redocs ci . --hub https://docs.acme.dev`, which writes `.github/workflows/redocs-hub.yml`
   and/or jobs in `.gitlab-ci.yml`, plus `.redocs/hub-publish.sh`. The runner needs only `curl`,
   `zip` and `jq`: no Node and no secret, the job's OIDC token proves which repository it is.
   The default branch publishes `latest`, a `v*` tag publishes its tag (and leaves `latest`
   alone), a PR/MR publishes `pr-<n>` and the preview is deleted when it closes.
3. or by hand: `redocs publish . --hub <url> [--channel latest|<tag>|pr-<n>]` with a token from
   `--token`, `REDOCS_HUB_TOKEN` (a hub publish token), `REDOCS_HUB_ID_TOKEN` (GitLab) or the
   GitHub Actions OIDC token.

Readers open `https://<hub>/b/<id>/latest/`; the hub portal at `/` lists, searches and asks
across the books the reader may read, and agents use `https://<hub>/mcp` with a personal token.
Deployment and `hub.yaml` are described in the repository's `docs/deployment-guide.md`.

## Host defaults (provided by a hub)

A page served by a hub that offers a shared model loads `/_hub/host.js`, which sets
`window.REDOCS_HOST = { "chat": { "provider": "anthropic|openai-compatible", "endpoint": "/api/llm/v1", "model": "...", "auth": "cookie" } }`
for readers allowed to use it (otherwise `{}`). The hub inserts that one `<script>` tag before
the chat scripts and changes nothing else in the page. The Ask AI panel then resolves its
settings as **reader > host > `book.json` `chat` > defaults**:

- with `auth: "cookie"` the panel calls the hub's same-origin proxy with the reader's session
  (`credentials: "same-origin"`) and asks for no key; *Model settings* says the organization's
  key is in use and offers **Use my own key instead**;
- with the reader's own key the host is ignored entirely: requests go from the browser straight
  to the endpoint the reader entered, never through the hub.

Without a hub the variable does not exist and the panel behaves exactly as before (reader's own
key or local model).
