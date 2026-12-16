# Publish a book from CI

```redocs-embed
{"artifact": "hub-publish-sequence", "caption": "Publish: CI → hub (OIDC, no stored secret)", "height": 640}
```

## Steps

1. The author runs `redocs finalize` and commits the publish folder, as for any ReDocs book.
2. `redocs ci <book> --hub <url> --provider github|gitlab|both` once writes the pipelines and `.redocs/hub-publish.sh`.
3. On each push the pipeline runs the script. It builds `redocs-bundle.json` from `book.json`, `entities/` and `<publish>/_redocs/build.json`, and zips the site as `<id>-book/` (manifest next to `index.html`).
4. It gets a token in this order: `REDOCS_HUB_TOKEN` (hub publish token), the GitLab `id_tokens` value, then the GitHub Actions OIDC token, all with audience = hub origin.
5. `PUT /api/books/<id>/versions/<sourceHash>`: the hub checks the token's issuer, audience and namespace, binds or checks the book id against the repository, unzips safely and records the version. Uploading the same `sourceHash` again is a no-op (200).
6. `PUT /api/books/<id>/aliases/<channel>` points the alias at that version.

| Event | Alias |
|---|---|
| Push to the default branch | `latest` (only from refs in `ci.latestRefs`) |
| Tag `v*` | the tag name; it does not move `latest` |
| Pull / merge request | `pr-<n>`; GitHub gets a comment with the link, GitLab shows it as the review environment |
| PR / MR closed | the alias is deleted |

Without OIDC (for example a self-managed GitLab the hub cannot reach), an admin mints a publish token: `redocs-hub token create --publish --repo gitlab:<host>/<group>/<name>`.

`redocs publish <book> --hub <url>` does the same from a laptop or any CI with Node.
