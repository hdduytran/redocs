# Decision: one container, SQLite, no groups

## Context

The hub must host many books for one organization, from GitHub and GitLab, with sign-in and per-book access, and be easy to run.

## Decision

- **One container, one volume.** Node 24 + Fastify, SQLite through the built-in `node:sqlite`, books on the filesystem. One replica.
- **Azure AD only identifies the reader.** Teams and admins are emails in `hub.yaml`; no group claims, no Microsoft Graph, no app roles.
- **No sign-in is a supported mode** (`auth.mode: none`) for internal networks.
- **CI pushes, the hub never builds.** No webhooks or GitHub App: the book's pipeline uploads a bundle it already built.
- **No infrastructure code.** No Terraform, Bicep, Helm, Postgres, object storage or external cache.

## Consequences

- One writer: scale is one process, enough for hundreds of books and thousands of readers.
- Losing the volume loses everything, so backups (`redocs-hub backup`, `backup.intervalHours`) are part of operating it.
- Membership changes are a `hub.yaml` edit, reloaded without restart.

## Rejected

Postgres + object storage + Helm (more to run than the problem needs); Azure AD groups via Graph (needs directory permissions); a hub that builds books from source (runs book code on the server).
