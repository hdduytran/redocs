# System context

```redocs-embed
{"artifact": "hub-system-context", "caption": "ReDocs Hub: who talks to it and what it keeps", "height": 760}
```

- **Book repositories** on GitHub and GitLab build their site with ReDocs and commit it (`publish.dir`, usually `site/`). Their pipeline, written by `redocs ci --hub`, uploads a bundle to [[svc:hub-server]].
- **Readers** reach the hub through [[svc:reverse-proxy]]. They sign in with [[int:entra-id]], or read without sign-in when the book is `public` or the hub runs with `auth.mode: none`.
- **Agents** call the same query tools over `/api/query` and `/mcp` with a personal read token.
- The hub keeps everything on one volume: [[ds:hub-db]] and [[ds:book-store]], plus [[ds:backups]].
- Ask AI may go through the hub to [[int:llm-provider]] with the organization's key.

## Relation to ReDocs

The hub reuses the ReDocs engine instead of forking it: the bundle schema, the query engine (`redocs-query.js`), the MCP handler and the collection portal renderer all live in `skill/redocs/lib`. How books are written, checked and built is described in the [ReDocs System Design Book](https://hdduytran.github.io/redocs-book/).
