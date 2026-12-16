# Why ReDocs Hub exists

A [ReDocs](https://github.com/hdduytran/redocs) book is one Git repository per system, built to static HTML that opens over `file://`. That works well for one book. An organization with many systems ends up with many books spread over GitHub and GitLab, and nobody can see them as one collection.

ReDocs Hub is the answer: **one server that hosts every book of the organization as a collection**, fed automatically by each book's CI.

## What the hub gives

- **One place to read.** A portal lists every book the reader may read, grouped by team, tag and owner, with stale and version-drift badges.
- **Seamless publishing.** A book reaches the hub from its own CI on GitHub or GitLab with no long-lived secret (CI OIDC tokens). Pull and merge requests get a preview link.
- **Access per book.** Books are `public` (no sign-in), `org` (any signed-in reader) or `restricted` (listed teams and people). Sign-in is Azure AD (Entra ID), or the hub runs with no sign-in at all.
- **Cross-book answers.** Search, the agent query tools, MCP over HTTP and Ask AI work across every book the reader can read.
- **A shared model.** Ask AI can use the organization's key through the hub, with a daily quota per reader; readers can still bring their own key.

## What it is not

- It never builds books: it receives bundles that the book's own pipeline already built.
- It does not replace `file://` reading: a book still opens from a checkout or a zip without any server.
- It is deliberately small: one container, SQLite, one volume. See [the decision](page:decisions/simple-single-container).

## Related

- How ReDocs itself is designed: [ReDocs System Design Book](https://hdduytran.github.io/redocs-book/).
- Source code: [`hub/`](https://github.com/hdduytran/redocs/tree/main/hub) in the redocs repository.
