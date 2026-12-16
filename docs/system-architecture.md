# System architecture

ReDocs is a Node CLI that the agent calls; the skill has no long-running process. The optional
**ReDocs hub** ([`hub/`](../hub/)) is a separate server, one container with one data volume, that
serves many books behind sign-in; books never depend on it. The full picture,
with diagrams, is in the [ReDocs design book](https://hdduytran.github.io/redocs-book/)
(chapters *Overview* and *Decisions*). This file keeps the boundaries and decisions a contributor
must not break.

## Boundaries

| Boundary | Rule | Owner |
|---|---|---|
| Book repository ↔ skill | The skill never stores book state; a book is plain files a later agent can read. | [`lib/load-book-from-directory.mjs`](../skill/redocs/lib/load-book-from-directory.mjs) |
| Loading ↔ judging | The loader and renderers never throw for content problems; they record diagnostics and references. Only `check` decides what is an error. | [`lib/check-book-rules.mjs`](../skill/redocs/lib/check-book-rules.mjs) |
| Check ↔ build | Both consume the same in-memory render, so what was validated is what gets written. | [`lib/render-book-pages.mjs`](../skill/redocs/lib/render-book-pages.mjs) |
| Engine ↔ tools | Diagram and wireframe tools run behind a plugin adapter and are never forked. | [`lib/load-plugin-registry.mjs`](../skill/redocs/lib/load-plugin-registry.mjs), [`plugins/`](../skill/redocs/plugins/) |
| Output ↔ network | Generated HTML loads nothing remote and calls no `fetch()`. The one exception is the Ask AI panel, shown by default and removed with `book.json` `"chat": {"enabled": false}`: only `_redocs/redocs-chat-agent.js` may call the network, only the LLM endpoint the reader configures (or, when a hub supplies `window.REDOCS_HOST.chat`, the hub's same-origin `/api/llm/v1` with the reader's session), and only after they press Send. A reader's own key always goes straight to the reader's endpoint. | `RD009` in the check rules, build and chat tests |
| Query engine ↔ surfaces | One engine (`assets/theme/redocs-query.js`, a classic script so it loads over `file://`) serves `redocs query`, `redocs mcp` and the in-book chat. The tools are read-only and never call an LLM. | [`lib/query-book-index.mjs`](../skill/redocs/lib/query-book-index.mjs), [`lib/build-agent-index.mjs`](../skill/redocs/lib/build-agent-index.mjs) |
| Hub ↔ book | A hub (or static collection) receives built bundles (`<id>-book.zip` + `redocs-bundle.json`) and never builds book sources. The book declares grouping and access in `book.json` `collection`; the hub decides who reads it. A book needs no hub: without one it still opens over `file://` and chat stays reader-configured. | [`lib/collection-bundle-manifest.mjs`](../skill/redocs/lib/collection-bundle-manifest.mjs), [`schemas/bundle.schema.json`](../skill/redocs/schemas/bundle.schema.json), `RD016` |
| Paths | All output URLs come from one layout definition and are relative. | [`lib/site-paths-and-urls.mjs`](../skill/redocs/lib/site-paths-and-urls.mjs) |
| Hub ↔ skill | The hub imports the skill's libraries (`../skill/redocs/lib`: manifest validation, collection core, query engine, MCP method handling) instead of forking them; the skill never imports the hub. | [`hub/lib/`](../hub/lib/) |
| Hub access | `canRead(viewer, book)` is the only access decision. Book pages, portal, search, query API, MCP and the portal chat all start from the reader's view built with it, and answer "no access" exactly like "does not exist" (404 / `Unknown book`). | [`hub/lib/access/decide-book-access.mjs`](../hub/lib/access/decide-book-access.mjs), [`hub/lib/portal/collection-reader-view.mjs`](../hub/lib/portal/collection-reader-view.mjs) |
| Hub ↔ served book HTML | Book files are served as built. The only change: when `llm` is configured, one `<script src="/_hub/host.js">` before the chat scripts (and the ETag says so). | [`hub/lib/llm/host-defaults-script.mjs`](../hub/lib/llm/host-defaults-script.mjs) |

## Decision ledger

| Decision | Why | Rejected alternative |
|---|---|---|
| Own small builder | Static site generators load search indexes with `fetch()`, which Chrome blocks under `file://`. The skill also needs a gate it controls. | Astro Starlight, Docusaurus, MkDocs |
| One full page tree per milestone | The URL states the milestone, no JavaScript is needed to read the right content, and every link is a real file `check` can verify. | One tree with JS switching content |
| Runtime data through `<script src>` | It is the one data channel that works under `file://` (verified in the spike). | JSON over `fetch()` |
| Iframe + `postMessage` height for embeds | The parent cannot read an iframe's document under `file://`, but the iframe can report its height. | Reading `contentDocument`; fixed heights only |
| Receipts carry the spec's sha256 | A diagram older than its spec is detected without re-rendering. | Re-rendering on every build (archify runs its own browser gate, which is slow) |
| A failed render keeps the previous output | A book never loses a working diagram because of a bad edit. | Deleting output on failure |
| Plugin notices are relayed, not stored | Receipts stay stable across renders. | Storing the archify update notice in the receipt |
| Browser gate over CDP `--remote-debugging-pipe` with no relaxed file flags | It must see exactly what a reader double-clicking `index.html` sees, without ports or WebSocket. | Puppeteer/Playwright dependency; `--allow-file-access-from-files` |
| Book-defined plugins need `--allow-book-plugins` | They run code from the book repository. | Loading any plugin a book declares |
| Strict entity checks only on milestone variants | Shared pages (vision, proposals) legitimately mention future or removed components. | Checking every page against every milestone |
| Warn on page sources a page never renders | Found in dogfooding: an `index.md` silently shadowed an `index.html`. | Picking a file silently |
| Vectorless retrieval: structure map + BM25 + entity graph, navigated by the model with tools | The book already has explicit structure (chapters, sections, entities, milestones). Indexes are deterministic, work offline and need no embedding service. | RAG with embeddings / vector DB |
| MCP server without an SDK | Only four methods are needed, and it keeps the dependency list at three. | `@modelcontextprotocol/sdk` |
| Chat tool loop runs in the page with the reader's own key or local model | No ReDocs server, and the static/file:// model is kept. | A hosted proxy (Lambda/Bedrock); embedding a shared key in the book |
| Book upgrades are code migrations (`upgrade-migrations.mjs`) mirrored by `CHANGELOG.md`, kept in sync by a test; plan by default, apply only idempotent auto steps on a clean Git tree | Upgrades must be repeatable and reviewable as one diff. Owner-led content is never invented. | Parsing the Markdown changelog at runtime; re-scaffolding the book from the template |
| Published site is a committed copy of `dist/`, kept in sync by `finalize` and detected stale by a source hash (`RD015`) | The built book must travel with the repo so a reader opens it from a checkout, without anyone running rsync; a hash stamp makes "committed new content but forgot to rebuild" a check failure, not a silent drift. | Hand-run rsync in `AGENTS.md`; `build --out site` (its `rmSync` fights the browser gate that runs on `dist/`) |
| Release CI zips the committed publish folder, not a CI build | The publish folder is already built and committed, so the pipeline needs no Node or ReDocs and cannot drift from what was reviewed; a guard fails the release if the folder is missing. | Running `redocs finalize` in CI (adds a Node + Chrome toolchain and a second build of already-built output) |
| A hub ingests built bundles and never builds | The publish folder is already built, checked and reviewed; building on the server would add a toolchain, plugins running repo code, and drift from what was reviewed. `sourceHash` from the build stamp is the version id. | Hub clones the repo and runs `redocs build` |
| Access is declared in `book.json` `collection.access` and decided by the hub | The book travels with its intent (public / org / restricted) through any CI; only the hub knows who is signed in and in which team. | Access lists kept only in hub admin UI; mirroring GitHub/GitLab repo permissions |
| Team membership lives in the hub config (`hub.yaml`, team -> emails), not Azure AD groups | No Microsoft Graph permission or group admin is needed, and changing a team never needs a book edit. | Azure AD group claims / Graph lookups |
| Hub state is one SQLite file (`node:sqlite`, WAL) plus immutable version folders in one volume; one replica | No database server, no native module; versions keyed by `sourceHash` never change, so they are cached forever and copied live for backups (`VACUUM INTO` + tar). | Postgres, object storage, several replicas |
| The hub MCP endpoint reuses the stdio server's method handling (`handleMcpRequest`) over HTTP POST, JSON responses only | One protocol implementation for `redocs mcp` and `/mcp`; agents need only an URL and a personal token. | `@modelcontextprotocol/sdk`; SSE streams for a read-only tool set |
| Shared LLM through a hub proxy with the key server-side, a model allowlist and a per-user daily token quota; prompts are never logged | Readers get Ask AI with no key while the organization controls cost; anonymous use is off unless enabled (quota per IP). The reader can always switch to their own key, which bypasses the hub. | Shipping a shared key to browsers; no shared model at all |
| `latest` moves only from `ci.latestRefs` (default: the branch that first moved it, and tags) | Forge OIDC tokens carry the ref but not the repository's default branch, so the hub learns it on first use; a feature branch or PR cannot replace what readers see. | Trusting any CI ref; calling forge APIs for the default branch |
