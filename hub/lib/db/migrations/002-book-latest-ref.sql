-- The branch ref (refs/heads/<name>) that first moved `latest` for a book from CI OIDC. With the
-- default ci.latestRefs this is the book's default branch: later `latest` moves must come from the
-- same branch or a tag. NULL until learned; an admin repo transfer resets it.
ALTER TABLE books ADD COLUMN latest_ref TEXT;
