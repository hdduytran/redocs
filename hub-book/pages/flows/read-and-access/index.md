# Read a book: sign-in and access

Every route that returns book content or book-derived data (`/b/*`, the portal, `/api/search`, `/api/query`, `/mcp`) asks one function, `canRead(user, book)`.

## Visibility

| `collection.access.visibility` in `book.json` | `auth.mode: entra` | `auth.mode: none` |
|---|---|---|
| `public` | anyone, no sign-in | anyone |
| `org` (default) | any signed-in reader | anyone |
| `restricted` | listed `users`, members of listed `teams`, owners, admins | never served |

Teams and admins are defined by email in `hub.yaml`, not by Azure AD groups. An admin can lock a book's access in `/admin`, overriding `book.json`. Access comes from the version `latest` points to, so a PR preview cannot widen it.

## Responses

- No access → **404**, the same as a book that does not exist.
- Anonymous reader on an `org` or `restricted` book in `entra` mode → redirect to `/auth/login?next=…`; after sign-in, still no access → 404.
- Version URLs (`/b/<id>/sha256:…/`) are cached as immutable; alias URLs (`/b/<id>/latest/`) are revalidated with an ETag.

## Sign-in

[[int:entra-id]] with authorization code + PKCE, scope `openid profile email`. The session lives in [[ds:hub-db]]; the cookie is `HttpOnly`, `SameSite=Lax` and `Secure` on HTTPS. Agents use personal read tokens created at `/me/tokens`.

> TODO(owner): Book scripts run on the hub origin unless `booksHost` is set, and all books share that origin. Decide whether `entra` mode must require `booksHost`, and whether per-book origins are needed (security review findings D1, D2).
