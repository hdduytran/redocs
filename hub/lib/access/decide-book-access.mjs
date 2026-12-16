// The only place that decides whether a viewer may read a book. Every surface (book pages,
// portal, search, query API, MCP, chat tools) must ask canRead() and treat "no" as 404.
// Pure: no I/O, so the whole matrix is unit-tested and hub.yaml edits apply on the next call.

/**
 * @typedef {{email: string}|null} Viewer  null = anonymous (and always null in auth mode none)
 * @typedef {{access: {visibility: 'public'|'org'|'restricted', teams?: string[], users?: string[]}, owners?: string[]}} BookAccess
 * @typedef {{mode: 'entra'|'none', admins: string[], teams: Record<string, string[]>}} AccessContext
 *   admins/teams come from the live hub.yaml; emails are lowercased.
 */

/** True when the viewer is a hub admin (by email in hub.yaml `admins`). */
export function isAdmin(user, ctx) {
  return Boolean(user?.email) && ctx.admins.includes(user.email.toLowerCase());
}

/** Team names (from hub.yaml) the viewer belongs to. */
export function teamsOf(user, ctx) {
  if (!user?.email) return [];
  const email = user.email.toLowerCase();
  return Object.entries(ctx.teams).filter(([, members]) => members.includes(email)).map(([name]) => name);
}

/** True when the viewer is listed in the book's owners, directly or via `team:<name>`. */
export function isOwner(user, book, ctx) {
  if (!user?.email) return false;
  const email = user.email.toLowerCase();
  const teams = teamsOf(user, ctx);
  return (book.owners || []).some((owner) => {
    const value = owner.toLowerCase();
    return value.startsWith('team:') ? teams.includes(value.slice(5)) : value === email;
  });
}

/**
 * May `user` read `book`?
 * - auth mode none: restricted books are never served (nobody can be identified).
 * - admin: yes.
 * - public: everyone, signed in or not.
 * - org: signed-in users; everyone when auth mode is none.
 * - restricted: never anonymous; listed users, members of listed teams, or owners.
 *   Team names missing from hub.yaml grant nothing.
 * @param {Viewer} user
 * @param {BookAccess} book
 * @param {AccessContext} ctx
 * @returns {boolean}
 */
export function canRead(user, book, ctx) {
  const visibility = book?.access?.visibility;
  if (ctx.mode === 'none' && visibility === 'restricted') return false;
  if (isAdmin(user, ctx)) return true;
  if (visibility === 'public') return true;
  if (visibility === 'org') return ctx.mode === 'none' || Boolean(user?.email);
  if (visibility !== 'restricted' || !user?.email) return false;
  const email = user.email.toLowerCase();
  if ((book.access.users || []).some((u) => u.toLowerCase() === email)) return true;
  const teams = teamsOf(user, ctx);
  if ((book.access.teams || []).some((t) => teams.includes(t))) return true;
  return isOwner(user, book, ctx);
}

/**
 * Problems an admin should see for a book under the current config: public books (listed on
 * purpose), unknown team names, and restricted books hidden in auth mode none.
 * @returns {string[]}
 */
export function accessWarnings(book, ctx) {
  const out = [];
  const { visibility, teams = [] } = book.access;
  if (visibility === 'public') out.push('public: readable by anyone without signing in');
  if (visibility === 'restricted' && ctx.mode === 'none') out.push('restricted: not served because auth.mode is none');
  const ownerTeams = (book.owners || []).filter((o) => o.startsWith('team:')).map((o) => o.slice(5));
  for (const team of [...teams, ...ownerTeams]) {
    if (!Object.hasOwn(ctx.teams, team)) out.push(`team "${team}" is not defined in hub.yaml and grants nothing`);
  }
  return out;
}
