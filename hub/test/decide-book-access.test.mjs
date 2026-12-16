// canRead matrix: visibility (public/org/restricted) x viewer (anonymous/user/team member/owner/
// admin) x auth mode (entra/none), plus owner-team and unknown-team rules and admin warnings.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessWarnings, canRead, isOwner, teamsOf } from '../lib/access/decide-book-access.mjs';

const ctx = (mode) => ({ mode, admins: ['root@acme.com'], teams: { payments: ['bob@acme.com', 'olga@acme.com'], finance: ['dave@acme.com'] } });

const viewers = {
  anonymous: null,
  user: { email: 'eve@acme.com' },
  team: { email: 'Bob@Acme.com' },
  owner: { email: 'olivia@acme.com' },
  admin: { email: 'root@acme.com' },
};

const books = {
  public: { access: { visibility: 'public' } },
  org: { access: { visibility: 'org' } },
  restricted: { access: { visibility: 'restricted', teams: ['payments'], users: ['carol@acme.com'] }, owners: ['olivia@acme.com'] },
};

// Expected result per [visibility][viewer] for each mode.
const EXPECTED = {
  entra: {
    public: { anonymous: true, user: true, team: true, owner: true, admin: true },
    org: { anonymous: false, user: true, team: true, owner: true, admin: true },
    restricted: { anonymous: false, user: false, team: true, owner: true, admin: true },
  },
  // In mode none nobody is identified, but canRead must still be safe if a viewer object leaks in.
  none: {
    public: { anonymous: true, user: true, team: true, owner: true, admin: true },
    org: { anonymous: true, user: true, team: true, owner: true, admin: true },
    restricted: { anonymous: false, user: false, team: false, owner: false, admin: false },
  },
};

for (const mode of ['entra', 'none']) {
  for (const visibility of Object.keys(books)) {
    for (const [who, viewer] of Object.entries(viewers)) {
      test(`canRead ${mode} / ${visibility} / ${who}`, () => {
        assert.equal(canRead(viewer, books[visibility], ctx(mode)), EXPECTED[mode][visibility][who]);
      });
    }
  }
}

test('restricted: listed user (case-insensitive) reads; owner via team:<name>; unknown team grants nothing', () => {
  const c = ctx('entra');
  assert.equal(canRead({ email: 'CAROL@acme.com' }, books.restricted, c), true);
  const viaOwnerTeam = { access: { visibility: 'restricted', teams: ['ghost'], users: [] }, owners: ['team:finance'] };
  assert.equal(canRead({ email: 'dave@acme.com' }, viaOwnerTeam, c), true);
  assert.equal(isOwner({ email: 'dave@acme.com' }, viaOwnerTeam, c), true);
  assert.equal(canRead({ email: 'bob@acme.com' }, viaOwnerTeam, c), false, 'team "ghost" is not in hub.yaml');
  assert.deepEqual(teamsOf({ email: 'bob@acme.com' }, c), ['payments']);
  assert.equal(canRead(null, { access: { visibility: 'unknown' } }, c), false);
  assert.equal(canRead(viewers.admin, { access: { visibility: 'unknown' } }, c), true, 'admins read everything in entra mode');
});

test('accessWarnings: public, unknown teams, restricted in mode none', () => {
  assert.match(accessWarnings(books.public, ctx('entra')).join('\n'), /public/);
  const unknown = { access: { visibility: 'restricted', teams: ['ghost'] }, owners: ['team:nobody'] };
  const warnings = accessWarnings(unknown, ctx('none')).join('\n');
  assert.match(warnings, /"ghost" is not defined/);
  assert.match(warnings, /"nobody" is not defined/);
  assert.match(warnings, /not served because auth.mode is none/);
  assert.deepEqual(accessWarnings(books.org, ctx('entra')), []);
});
