// Browser sessions and hub-issued bearer tokens. Secrets are random 32-byte values shown to the
// holder once; the database keeps only their sha256, so a leaked hub.db does not leak sessions.

import { createHash, randomBytes } from 'node:crypto';

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const TOKEN_PREFIX = { publish: 'rdh_pub_', read: 'rdh_read_' };
export const MAX_READ_TOKEN_DAYS = 365;

export const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');
const randomSecret = () => randomBytes(32).toString('base64url');
const now = () => new Date().toISOString();
const inDays = (days) => new Date(Date.now() + days * 86400000).toISOString();

/** Which kind of hub token a bearer value looks like, or null. */
export function hubTokenKind(value) {
  if (typeof value !== 'string') return null;
  for (const [kind, prefix] of Object.entries(TOKEN_PREFIX)) if (value.startsWith(prefix)) return kind;
  return null;
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createSessionAndTokenStore(db) {
  const q = {
    insertSession: db.prepare('INSERT INTO sessions (id_hash, email, oid, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)'),
    getSession: db.prepare('SELECT * FROM sessions WHERE id_hash = ? AND expires_at > ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE id_hash = ?'),
    purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    insertToken: db.prepare('INSERT INTO tokens (hash, kind, user, repo, scope, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    getToken: db.prepare('SELECT * FROM tokens WHERE hash = ? AND kind = ? AND (expires_at IS NULL OR expires_at > ?)'),
    touchToken: db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?'),
    listUserTokens: db.prepare("SELECT id, label, scope, created_at, expires_at, last_used_at FROM tokens WHERE kind = 'read' AND user = ? ORDER BY id DESC"),
    deleteUserToken: db.prepare("DELETE FROM tokens WHERE id = ? AND kind = 'read' AND user = ?"),
  };

  return {
    /**
     * Start a session for a signed-in user.
     * @returns {{cookieValue: string, expiresAt: Date}}
     */
    createSession({ email, oid = null, name = null }) {
      const cookieValue = randomSecret();
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
      q.insertSession.run(sha256Hex(cookieValue), email.toLowerCase(), oid, name, now(), expiresAt.toISOString());
      return { cookieValue, expiresAt };
    },

    /** The user behind a session cookie value, or null when unknown/expired. */
    getSessionUser(cookieValue) {
      if (!cookieValue) return null;
      const row = q.getSession.get(sha256Hex(cookieValue), now());
      return row ? { email: row.email, oid: row.oid, name: row.name, via: 'session' } : null;
    },

    deleteSession(cookieValue) {
      if (cookieValue) q.deleteSession.run(sha256Hex(cookieValue));
    },

    purgeExpiredSessions: () => q.purgeSessions.run(now()).changes,

    /**
     * Issue a token. The plain value is returned once and never stored.
     * @param {{kind: 'publish'|'read', user?: string, repo?: string, label?: string, days?: number|null}} spec
     */
    createToken({ kind, user = null, repo = null, label = null, days = null }) {
      const token = `${TOKEN_PREFIX[kind]}${randomSecret()}`;
      const expiresAt = days ? inDays(days) : null;
      const scope = kind === 'publish' ? 'publish' : 'read';
      const { lastInsertRowid } = q.insertToken.run(sha256Hex(token), kind, user?.toLowerCase() ?? null, repo, scope, label, now(), expiresAt);
      return { token, id: Number(lastInsertRowid), expiresAt };
    },

    /** Look up a live token of the expected kind; records last use. */
    verifyToken(token, kind) {
      if (hubTokenKind(token) !== kind) return null;
      const row = q.getToken.get(sha256Hex(token), kind, now());
      if (!row) return null;
      q.touchToken.run(now(), row.id);
      return { id: row.id, kind: row.kind, user: row.user, repo: row.repo, scope: row.scope, label: row.label };
    },

    listReadTokens: (email) => q.listUserTokens.all(email).map((r) => ({ id: r.id, label: r.label, scope: r.scope, createdAt: r.created_at, expiresAt: r.expires_at, lastUsedAt: r.last_used_at })),
    deleteReadToken: (email, id) => q.deleteUserToken.run(id, email).changes > 0,
  };
}

/** @typedef {ReturnType<typeof createSessionAndTokenStore>} SessionAndTokenStore */
