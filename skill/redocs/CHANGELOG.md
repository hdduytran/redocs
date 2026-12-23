# Changelog

Each release below lists what changed in the skill and what `redocs upgrade` does to an
existing book. Step kinds:

- **auto**: applied by `redocs upgrade <book> --apply`.
- **owner**: needs the owner's words. It is reported and never written.
- **optional**: a new capability the book may adopt.

The machine-readable version is `lib/upgrade-migrations.mjs`. A test keeps the two in sync.

## 0.6.0 — 2026-12-23

### Added
- `book.json` `"layout": "guide"`: a book for the end users of a product (user guide, tutorials).
  Reader labels follow `language` (Vietnamese or English); the milestone bar, page kinds, comments,
  copy-for-AI, catalog and credit line are not shown; every page links to the previous and next
  one; the footer names the current milestone as the product version the guide applies to; the
  Ask AI panel is off unless `chat.enabled` is `true`.
- `book.json` `audiences` and `page.json` `audiences`: a role filter over the contents of a guide.
- Guide Markdown: `[[label]]` for text of the product's screens, `> [!NOTE]`, `> [!TIP]` and
  `> [!WARNING]` callouts, and a caption with a link to the full-size image for an image alone in
  a paragraph.

### Upgrade
- No steps. Books without `layout` render exactly as before.

## 0.5.0 — 2026-12-04

### Added
- Every built page ends with a short credit line linking to the ReDocs repository and to
  ReDocs Hub. They are plain `<a>` links, so the book still loads nothing remote (RD009).
- `book.json` `collection` block: `team`, `tags`, `owners` and `access` (`public`, `org` or
  `restricted` with `teams`/`users`; default `org`). A hub or static collection uses it to group
  and authorize the book. Check `RD016` flags a restricted book with nobody listed (error) and
  `teams`/`users` that a non-restricted book ignores (warning).
- `redocs pack <book> --bundle` adds `<id>-book/redocs-bundle.json` (schema
  `schemas/bundle.schema.json`): what a hub needs to catalog and authorize a built book.
- `redocs publish <book> --hub <url> [--channel latest|<tag>|pr-<n>]` uploads the bundle to a
  ReDocs hub. The token comes from `--token`, `REDOCS_HUB_TOKEN`, `REDOCS_HUB_ID_TOKEN` (GitLab
  `id_tokens`) or the GitHub Actions OIDC token, in that order.
- `redocs ci <book> --hub <url>` also writes a hub pipeline (`.github/workflows/redocs-hub.yml`,
  jobs in `.gitlab-ci.yml`) and `.redocs/hub-publish.sh`, a POSIX script that needs only `curl`,
  `zip` and `jq` on the runner: the default branch publishes `latest`, `v*` tags publish their
  tag, PRs/MRs publish a `pr-<n>` preview that is deleted when they close.
- `redocs collection build <collection.json> --out <dir>` builds a static portal (catalog, team
  and entity pages, cross-book search) for many `public`/`org` books;
  `templates/docs-hub/` is a ready repository for GitHub Pages or GitLab Pages.
- Ask AI served by a ReDocs hub: when the page carries `window.REDOCS_HOST.chat` (the hub's
  `/_hub/host.js`), the panel uses the organization's model through the hub with no key, and
  Model settings offer "Use my own key instead". Without a hub nothing changes.

### Fixed
- A streaming answer no longer ends with a stray newline (markdown-it output is trimmed like the
  built-in renderer's).

### Upgrade steps
- optional `collection-for-hub`: add a `collection` block to `book.json` to publish to a hub or a
  static collection, then run `redocs ci . --hub <url>`.
- Every upgrade stamps `"redocsVersion"` in `book.json`.

## 0.4.0 — 2026-11-10

### Changed
- The Ask AI panel is now shown by default. A book needs no `chat` entry: every build ships the
  agent index, the chat scripts and the panel. Readers still bring their own model and key, and
  nothing is sent until they press Send.
- To remove it, set `"chat": {"enabled": false}` in `book.json`. The build then writes no agent
  index, no chat scripts and no panel markup.
- `chat.enabled` now defaults to `true` (it was `false`).

### Upgrade steps
- optional `chat-default-shown`: existing books will show the Ask AI panel after the next
  `redocs finalize`. Set `"chat": {"enabled": false}` first if the book must not offer it.
- Every upgrade stamps `"redocsVersion"` in `book.json`.

## 0.3.0 — 2026-10-20

### Added
- Committed published site: `book.json` `publish.dir` (e.g. `"publish": {"dir": "site"}`) names a
  folder that travels with the repo as a pre-built copy of the book. When set, `redocs finalize`
  copies `dist/` into it after the build and the file:// browser check pass, so no one runs rsync
  by hand. Omit `publish` to keep the old behaviour (`dist/` only, git-ignored).
- `dist/_redocs/build.json`: a deterministic stamp of the source hash the site was built from.
- Check `RD015`: the published site is missing, or stale because the sources changed after it was
  built (warning), so a commit never ships a published site nobody rebuilt.
- `redocs pack` zips the committed publish folder when one is configured, else `dist/`.
- Finalize receipt records `build.dist` as a book-relative path (no absolute machine path), so it
  is safe to pack and to commit inside the published site.
- New books scaffold a reader-facing `README.md`, a `"publish": {"dir": "site"}` in `book.json`,
  and a "Published site" section in `AGENTS.md`.
- `redocs ci <book> [--provider github|gitlab|both]` writes a release pipeline that, on a version
  tag (`v*`), zips the committed publish folder and attaches it to the GitHub/GitLab release. New
  books get both pipelines at `init`. The pipeline needs no Node or ReDocs on CI — it zips the
  already-built `site/` and fails fast if that folder is missing.

### Upgrade steps
- auto `publish-site`: add `"publish": {"dir": "site"}` to `book.json`, create a reader `README.md`
  (only if absent), and add the "Published site" section to `AGENTS.md`. Reported as optional in
  the plan because it adopts a new capability, but written by `--apply` since every part is
  idempotent and non-destructive. After it, `redocs finalize` replaces the hand-run rsync step.
- auto `ci-pipelines`: add `.github/workflows/redocs-release.yml` and `.gitlab-ci.yml` (each only
  when absent) so a version tag releases the book zip. Owner-authored pipelines are never
  overwritten.

## 0.2.0 — 2026-10-19

### Added
- Agent query tools over a per-milestone index (chapter map, h1–h3 sections, entity graph,
  change sets): `book_map`, `book_outline`, `book_search` (BM25, accent-insensitive),
  `book_read`, `book_entity`, `book_changes`, `book_citations`.
- `redocs query <book> <tool>` runs them from the terminal; `redocs mcp <book>` serves them over
  stdio for MCP clients.
- Opt-in Ask AI panel (`book.json` `chat`). The reader brings their own model: Anthropic or an
  OpenAI-compatible server such as vLLM or Ollama. The panel streams replies, offers a
  `/v1/models` picker, docks to the side and is resizable, and keeps conversation history in the
  browser.
- `redocs upgrade` and the `book.json` field `redocsVersion`. New books are stamped with it.
- Check `RD014`: the book is older than the skill (warning) or newer (error).

### Upgrade steps
- auto `agents-md-commands`: add `redocs query` / `redocs mcp` and `redocs upgrade` to the
  commands table in `AGENTS.md`. If the owner reshaped the table, the rows are appended under a
  new heading instead.
- owner `page-summaries`: pages without a one-line `summary` in `page.json` are listed.
  `book_map`, search and the Ask AI panel show the summary first, so ask the owner for one.
  Without it, the first paragraph is used.
- optional `enable-chat`: add the Ask AI panel with `"chat": {"enabled": true}` in `book.json` (superseded in 0.4.0, where the panel is on by default).
- Every upgrade stamps `"redocsVersion"` in `book.json`.

## 0.1.0 — 2026-10-18

First release: book model and schemas, `init` / `add-*` / `promote`, the check gate (RD000–RD013),
static build that works over `file://`, milestones and variants with compare/changes pages,
plugin contract with archify and HTML artifacts, comments-as-source and copy-for-AI.

### Upgrade steps
None. A book without `redocsVersion` is treated as 0.1.0.
