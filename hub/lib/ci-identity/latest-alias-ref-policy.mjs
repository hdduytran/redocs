// Which CI refs may move a book's `latest` alias (hub.yaml ci.latestRefs). Entries are full refs
// with `*` wildcards (refs/tags/*, refs/heads/release-*) or the keyword `default-branch`: the
// first branch that moves `latest` for a book is remembered and only that branch may move it
// again (forge OIDC tokens carry the ref, not the repository's default branch). Default:
// [default-branch, refs/tags/*]. Hub publish tokens carry no ref and are not restricted.

export const DEFAULT_BRANCH = 'default-branch';
export const DEFAULT_LATEST_REFS = Object.freeze([DEFAULT_BRANCH, 'refs/tags/*']);

/** Glob over a full ref: `*` matches any run of characters (including `/`). */
export function refMatches(pattern, ref) {
  const source = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(ref);
}

/**
 * Decide whether `ref` may move `latest` of `book`.
 * @param {string[]} patterns ci.latestRefs
 * @param {{latestRef: string|null}} book
 * @param {string|null} ref full ref from the CI token (refs/heads/main, refs/tags/v1, refs/pull/3/merge)
 * @returns {{ok: boolean, learn?: string}} learn = branch to remember as the book's default branch
 */
export function decideLatestRef(patterns, book, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('refs/')) return { ok: false };
  for (const pattern of patterns) {
    if (pattern === DEFAULT_BRANCH) {
      if (!ref.startsWith('refs/heads/')) continue;
      if (!book.latestRef) return { ok: true, learn: ref };
      if (book.latestRef === ref) return { ok: true };
    } else if (refMatches(pattern, ref)) {
      return { ok: true };
    }
  }
  return { ok: false };
}
