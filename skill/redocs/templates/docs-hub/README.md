# Docs hub (static ReDocs collection)

A repository that publishes one portal over many ReDocs books, with no server: a catalog
(team, tag and owner filters, stale and version badges), team pages, entity pages and a search
across every book. Each book is copied to `b/<id>/latest/`.

1. Copy this folder into a new repository.
2. List the books in `collection.json`, one source each: `{ "dir": "<folder>" }`,
   `{ "zip": "<https URL or path of a pack/bundle zip>" }` or
   `{ "git": "<clone URL>", "ref": "main", "path": "<book folder>" }`. A git book must commit its
   published site (`"publish": { "dir": "site" }` in `book.json`, then `redocs finalize`).
3. Enable Pages: GitHub (Settings > Pages > Source: GitHub Actions) or GitLab (the `pages` job).
4. Build locally: `node <redocs>/skill/redocs/bin/redocs.mjs collection build collection.json --out public`
   and open `public/index.html`.

Only books with `collection.access.visibility` `public` or `org` (the default) are published;
`restricted` books are skipped with a warning, because a static site cannot check who reads it.
Use a ReDocs hub for per-book access.

## Who can read the portal

A static portal has no per-book access control: everyone who can open the site can read every
book in it. Put the whole site behind your organisation's sign-in:

- **Azure Static Web Apps** with Microsoft Entra ID authentication (a `staticwebapp.config.json`
  route rule that requires the `authenticated` role).
- **GitLab Pages access control** (Settings > General > Visibility > Pages: project members only).
- **GitHub Pages** on GitHub Enterprise Cloud with private Pages visibility.

## Private book repositories

- GitHub: add a secret `DOCS_READ_TOKEN` (fine-grained token or GitHub App token with read access
  to the book repositories); `GITHUB_TOKEN` can only read this repository.
- GitLab: allow this project in each book project's CI/CD job token settings; the pipeline then
  clones with `CI_JOB_TOKEN`.

## Updating when a book changes

The portal rebuilds nightly. A book pipeline can also ask for a rebuild right away: on GitHub
send a `repository_dispatch` event of type `redocs-book-updated`, on GitLab call the pipeline
trigger API (see the comments at the top of the workflow files).
