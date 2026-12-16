// Books, versions, aliases and the audit log. All SQL for the catalog lives here so routes and
// ingest speak in plain objects. Access shown to canRead() is the row's access_json, which
// follows the manifest of the version `latest` points to unless an admin locked it.

import { normalizeCollection } from '../../../skill/redocs/lib/collection-bundle-manifest.mjs';
import { inTransaction } from './open-sqlite-database.mjs';

const now = () => new Date().toISOString();

/** Fields a book takes from a bundle manifest. */
export function bookFieldsFromManifest(manifest) {
  const collection = normalizeCollection(manifest.collection);
  return {
    title: manifest.title,
    team: collection.team || null,
    access: collection.access,
    owners: (collection.owners || []).map((o) => o.toLowerCase()),
  };
}

function toBook(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    team: row.team,
    repo: row.repo,
    access: JSON.parse(row.access_json),
    owners: JSON.parse(row.owners_json),
    accessLocked: row.access_locked === 1,
    latestRef: row.latest_ref ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toVersion(row) {
  if (!row) return null;
  return { bookId: row.book_id, sourceHash: row.source_hash, manifest: JSON.parse(row.manifest_json), publishedBy: row.published_by, bytes: row.bytes, createdAt: row.created_at };
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function createBookCatalog(db) {
  const q = {
    getBook: db.prepare('SELECT * FROM books WHERE id = ?'),
    listBooks: db.prepare('SELECT * FROM books ORDER BY id'),
    insertBook: db.prepare('INSERT INTO books (id, title, team, repo, access_json, owners_json, access_locked, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)'),
    updateMeta: db.prepare('UPDATE books SET title = ?, team = ?, owners_json = ?, updated_at = ? WHERE id = ?'),
    updateAccess: db.prepare('UPDATE books SET access_json = ?, access_locked = ?, updated_at = ? WHERE id = ?'),
    updateRepo: db.prepare('UPDATE books SET repo = ?, latest_ref = NULL, updated_at = ? WHERE id = ?'),
    updateLatestRef: db.prepare('UPDATE books SET latest_ref = ? WHERE id = ?'),
    listAllAliases: db.prepare('SELECT book_id, name, source_hash, updated_at FROM aliases ORDER BY book_id, name'),
    everTagged: db.prepare("SELECT 1 FROM audit WHERE book_id = ? AND action = 'alias.set' AND json_extract(detail, '$.sourceHash') = ? AND json_extract(detail, '$.name') LIKE 'v%' LIMIT 1"),
    listUnaliasedVersions: db.prepare('SELECT v.* FROM versions v WHERE v.created_at < ? AND NOT EXISTS (SELECT 1 FROM aliases a WHERE a.book_id = v.book_id AND a.source_hash = v.source_hash) ORDER BY v.book_id, v.created_at'),
    getVersion: db.prepare('SELECT * FROM versions WHERE book_id = ? AND source_hash = ?'),
    listVersions: db.prepare('SELECT * FROM versions WHERE book_id = ? ORDER BY created_at DESC, source_hash'),
    insertVersion: db.prepare('INSERT INTO versions (book_id, source_hash, manifest_json, published_by, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    deleteVersion: db.prepare('DELETE FROM versions WHERE book_id = ? AND source_hash = ?'),
    resolveAlias: db.prepare('SELECT source_hash FROM aliases WHERE book_id = ? AND name = ?'),
    listAliases: db.prepare('SELECT name, source_hash, updated_at FROM aliases WHERE book_id = ? ORDER BY name'),
    aliasesForVersion: db.prepare('SELECT name FROM aliases WHERE book_id = ? AND source_hash = ? ORDER BY name'),
    upsertAlias: db.prepare('INSERT INTO aliases (book_id, name, source_hash, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (book_id, name) DO UPDATE SET source_hash = excluded.source_hash, updated_at = excluded.updated_at'),
    deleteAlias: db.prepare('DELETE FROM aliases WHERE book_id = ? AND name = ?'),
    insertAudit: db.prepare('INSERT INTO audit (at, actor, action, book_id, detail) VALUES (?, ?, ?, ?, ?)'),
    listAudit: db.prepare('SELECT * FROM audit WHERE (?1 IS NULL OR book_id = ?1) ORDER BY id DESC LIMIT ?2'),
  };

  const audit = (actor, action, bookId, detail = {}) => q.insertAudit.run(now(), actor, action, bookId ?? null, JSON.stringify(detail));

  /** Set access (and lock flag); audit only when the effective access changed. */
  function writeAccess(book, access, locked, actor, reason) {
    q.updateAccess.run(JSON.stringify(access), locked ? 1 : 0, now(), book.id);
    if (JSON.stringify(access) !== JSON.stringify(book.access) || locked !== book.accessLocked) {
      audit(actor, 'access.change', book.id, { from: book.access, to: access, locked, reason });
    }
  }

  /** Register a book id to a repo; access starts from the given manifest (or org). */
  function registerBook({ id, repo, manifest, actor }) {
    const fields = manifest ? bookFieldsFromManifest(manifest) : { title: id, team: null, access: normalizeCollection().access, owners: [] };
    const at = now();
    q.insertBook.run(id, fields.title, fields.team, repo, JSON.stringify(fields.access), JSON.stringify(fields.owners), at, at);
    audit(actor, 'book.register', id, { repo, access: fields.access });
    return toBook(q.getBook.get(id));
  }

  return {
    audit,
    getBook: (id) => toBook(q.getBook.get(id)),
    listBooks: () => q.listBooks.all().map(toBook),
    getVersion: (id, hash) => toVersion(q.getVersion.get(id, hash)),
    listVersions: (id) => q.listVersions.all(id).map(toVersion),
    resolveAlias: (id, name) => q.resolveAlias.get(id, name)?.source_hash ?? null,
    listAliases: (id) => q.listAliases.all(id).map((r) => ({ name: r.name, sourceHash: r.source_hash, updatedAt: r.updated_at })),
    aliasesForVersion: (id, hash) => q.aliasesForVersion.all(id, hash).map((r) => r.name),

    registerBook,

    /** Record an extracted version; registers the book first when `register` is given. */
    addVersion({ id, hash, manifest, publishedBy, bytes, register }) {
      return inTransaction(db, () => {
        if (register) registerBook({ id, repo: register.repo, manifest, actor: publishedBy });
        q.insertVersion.run(id, hash, JSON.stringify(manifest), publishedBy, bytes, now());
        audit(publishedBy, 'version.publish', id, { sourceHash: hash, bytes, source: manifest.source || null });
      });
    },

    /** Point an alias at a version. Moving `latest` refreshes title/team/owners and (unless locked) access. */
    setAlias({ id, name, hash, actor }) {
      return inTransaction(db, () => {
        q.upsertAlias.run(id, name, hash, now());
        audit(actor, 'alias.set', id, { name, sourceHash: hash });
        if (name !== 'latest') return;
        const book = toBook(q.getBook.get(id));
        const fields = bookFieldsFromManifest(toVersion(q.getVersion.get(id, hash)).manifest);
        q.updateMeta.run(fields.title, fields.team, JSON.stringify(fields.owners), now(), id);
        if (!book.accessLocked) writeAccess(book, fields.access, false, actor, 'latest manifest');
      });
    },

    deleteAlias({ id, name, actor }) {
      const removed = q.deleteAlias.run(id, name).changes > 0;
      if (removed) audit(actor, 'alias.delete', id, { name });
      return removed;
    },

    deleteVersion({ id, hash, actor }) {
      const removed = q.deleteVersion.run(id, hash).changes > 0;
      if (removed) audit(actor, 'version.delete', id, { sourceHash: hash });
      return removed;
    },

    /** Admin override: lock to `access`, or unlock (access follows `latest` again). */
    setAccessLock({ id, locked, access, actor }) {
      return inTransaction(db, () => {
        const book = toBook(q.getBook.get(id));
        if (locked) return writeAccess(book, access, true, actor, 'admin lock');
        const latest = q.resolveAlias.get(id, 'latest')?.source_hash;
        const next = latest ? bookFieldsFromManifest(toVersion(q.getVersion.get(id, latest)).manifest).access : book.access;
        writeAccess(book, next, false, actor, 'admin unlock');
      });
    },

    /** Remember the branch that moves `latest` (ci.latestRefs `default-branch`). */
    setLatestRef({ id, ref, actor }) {
      q.updateLatestRef.run(ref, id);
      audit(actor, 'book.latest-ref', id, { ref });
    },

    /** Every alias of every book: [{bookId, name, sourceHash, updatedAt}]. */
    listAllAliases: () => q.listAllAliases.all().map((r) => ({ bookId: r.book_id, name: r.name, sourceHash: r.source_hash, updatedAt: r.updated_at })),

    /** True when a v<tag> alias ever pointed at this version (from the audit log). */
    versionEverTagged: (id, hash) => Boolean(q.everTagged.get(id, hash)),

    /** Versions no alias points at, created before `beforeIso`. */
    listUnaliasedVersions: (beforeIso) => q.listUnaliasedVersions.all(beforeIso).map(toVersion),

    transferRepo({ id, repo, actor }) {
      const book = toBook(q.getBook.get(id));
      q.updateRepo.run(repo, now(), id);
      audit(actor, 'book.transfer', id, { from: book.repo, to: repo });
    },

    listAudit: ({ bookId = null, limit = 100 } = {}) => q.listAudit.all(bookId, limit).map((r) => ({ id: r.id, at: r.at, actor: r.actor, action: r.action, bookId: r.book_id, detail: JSON.parse(r.detail) })),
  };
}

/** @typedef {ReturnType<typeof createBookCatalog>} BookCatalog */
