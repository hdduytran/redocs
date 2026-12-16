-- Initial hub schema. Times are ISO-8601 UTC strings. Emails are stored lowercased.

-- One row per book id. repo binds the id to the CI identity allowed to publish it
-- (github:owner/name, github:<ghes-host>/owner/name or gitlab:<host>/group/name).
-- access_json / owners_json / title / team mirror the manifest of the version `latest` points to,
-- unless access_locked = 1 (an admin override).
CREATE TABLE books (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  team          TEXT,
  repo          TEXT NOT NULL,
  access_json   TEXT NOT NULL,
  owners_json   TEXT NOT NULL DEFAULT '[]',
  access_locked INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- Immutable built sites; files live in <dataDir>/books/<id>/sha256-<hex>/.
CREATE TABLE versions (
  book_id       TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  source_hash   TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  published_by  TEXT NOT NULL,
  bytes         INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (book_id, source_hash)
);

-- Movable names: latest, v<tag>, pr-<n>.
CREATE TABLE aliases (
  book_id     TEXT NOT NULL,
  name        TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (book_id, name),
  FOREIGN KEY (book_id, source_hash) REFERENCES versions(book_id, source_hash) ON DELETE CASCADE
);

-- Browser sessions; only the sha256 of the cookie value is stored.
CREATE TABLE sessions (
  id_hash    TEXT PRIMARY KEY,
  email      TEXT NOT NULL,
  oid        TEXT,
  name       TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX sessions_expires ON sessions(expires_at);

-- Hub-issued bearer tokens; only the sha256 is stored.
-- kind 'publish': CI fallback bound to repo. kind 'read': personal token bound to user (email).
CREATE TABLE tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  hash         TEXT NOT NULL UNIQUE,
  kind         TEXT NOT NULL CHECK (kind IN ('publish', 'read')),
  user         TEXT,
  repo         TEXT,
  scope        TEXT NOT NULL,
  label        TEXT,
  created_at   TEXT NOT NULL,
  expires_at   TEXT,
  last_used_at TEXT
);

-- Shared LLM proxy usage per user (or ip:<addr>) per UTC day.
CREATE TABLE llm_usage (
  user   TEXT NOT NULL,
  day    TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user, day)
);

CREATE TABLE audit (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL,
  actor   TEXT NOT NULL,
  action  TEXT NOT NULL,
  book_id TEXT,
  detail  TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_book ON audit(book_id, id);
