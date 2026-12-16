// The POSIX shell script `redocs ci --hub` commits as `.redocs/hub-publish.sh`. CI runs it instead
// of `redocs publish`, so pipelines need curl, zip and jq but neither Node nor the ReDocs skill.
// It does what publish does: zip the COMMITTED publish folder as `<id>-book/` with
// `<id>-book/redocs-bundle.json`, get a token, PUT the version, then PUT the alias.
//
// The manifest is derived with jq from the committed sources the site was built from: book.json,
// entities/**/*.json and `<publish>/_redocs/build.json` (sourceHash, redocsVersion). The program
// mirrors buildBundleManifest, and `source` is filled from the CI variables like `pack --bundle`.
// A test runs this script against a fake hub and compares its manifest with buildBundleManifest.

/** Repo-relative path of the script; the leading dot keeps it out of the book's sourceHash. */
export const HUB_SCRIPT_PATH = '.redocs/hub-publish.sh';

// jq program: the manifest from book.json ($book), the build stamp ($stamp) and the concatenated
// entity files ($ents, one array per file). Entity ids keep their first occurrence, as loadBook
// does. Must not contain single quotes (it is embedded in a single-quoted shell argument).
const DERIVE_MANIFEST = `$book[0] as $b | $stamp[0] as $s
  | ($b.collection // {}) as $c | (($c.access // {}).visibility // "org") as $v
  | (if ($b.description // "") != "" then $b.description elif ($b.subtitle // "") != "" then $b.subtitle else null end) as $summary
  | {schema: "redocs/bundle", id: $b.id, title: $b.title}
  + (if $summary then {summary: $summary} else {} end)
  + {redocsVersion: ($s.redocsVersion // $b.redocsVersion), sourceHash: $s.sourceHash,
     milestones: [$b.milestones[] | {id, current: (.status == "current")}],
     collection: ((if $c.team then {team: $c.team} else {} end)
       + (if (($c.tags // []) | length) > 0 then {tags: $c.tags} else {} end)
       + (if (($c.owners // []) | length) > 0 then {owners: $c.owners} else {} end)
       + {access: ({visibility: $v} + (if $v == "restricted" then {teams: ($c.access.teams // []), users: ($c.access.users // [])} else {} end))}),
     entities: ([$ents[] | arrays | .[] | objects | select((.id | type) == "string")]
       | unique_by(.id) | map({id, type, title: .name}))}`;

// jq program: add `source` (empty fields dropped, commit kept only when it is a hex sha).
const ADD_SOURCE = `. + {source: ({provider: $provider, host: $host, repo: $repo, ref: $ref, commit: $commit}
  | with_entries(select(.value != ""))
  | if (.commit // "" | test("^[0-9a-f]{7,64}$")) then . else del(.commit) end
  | if $pr != "" then .pr = ($pr | tonumber) else . end)}`;

/**
 * A POSIX single-quoted word. The hub URL path and the publish folder come from the command line
 * and book.json; a URL path may hold `$(...)` (not percent-encoded), which double quotes would run.
 */
export const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/**
 * @param {{bookId: string, publishRel: string, hubBase: string}} options hubBase from normalizeHubUrl
 * @returns {string} script text
 */
export function hubPublishScript({ bookId, publishRel, hubBase }) {
  return `#!/bin/sh
# Publish this ReDocs book to the hub. Written by \`redocs ci --hub\`; CI runs it without Node.
# Usage: sh ${HUB_SCRIPT_PATH} <channel>     channel: latest | a tag like v1.2.0 | pr-<n>
# Needs curl, zip and jq. Token, first found: REDOCS_HUB_TOKEN (hub-issued publish token),
# REDOCS_HUB_ID_TOKEN (GitLab id_tokens), GitHub Actions OIDC (permissions: id-token: write).
set -eu
cd "$(dirname "$0")/.." # the book root, whatever the caller's working directory

BOOK_ID=${shellQuote(bookId)}
SITE=${shellQuote(publishRel)}
HUB_DEFAULT=${shellQuote(hubBase)}
HUB="\${REDOCS_HUB:-$HUB_DEFAULT}"
CHANNEL="\${1:?usage: sh ${HUB_SCRIPT_PATH} <channel>}"

fail() { echo "redocs hub: $*" >&2; exit 1; }
printf '%s' "$CHANNEL" | grep -Eq '^(latest|pr-[1-9][0-9]*|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$' \\
  || fail "channel must be latest, a tag like v1.2.0, or pr-<n> (got '$CHANNEL')"
for tool in curl zip jq; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is required"; done
if [ ! -f "$SITE/index.html" ] || [ ! -f "$SITE/_redocs/build.json" ]; then
  fail "$SITE/ is not a built book. Run 'redocs finalize .' and commit $SITE/."
fi
# zip follows symbolic links, so a committed link (to /proc/self/environ, a secret file...) would
# upload its target for every reader. The built site never contains links: refuse them.
link=$(find "$SITE" -type l | head -n 1)
[ -z "$link" ] || fail "$link is a symbolic link; the published site must hold regular files only"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Token: the OIDC audience is the hub origin.
audience=$(printf '%s' "$HUB" | sed -E 's#^([a-z]+://[^/]+).*#\\1#')
if [ -n "\${REDOCS_HUB_TOKEN:-}" ]; then
  token=$REDOCS_HUB_TOKEN
elif [ -n "\${REDOCS_HUB_ID_TOKEN:-}" ]; then
  token=$REDOCS_HUB_ID_TOKEN
elif [ -n "\${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]; then
  token=$(curl -sSf --retry 3 -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \\
    "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$(jq -rn --arg a "$audience" '$a | @uri')" | jq -r '.value // empty')
else
  fail "no token: set REDOCS_HUB_TOKEN, or run in GitHub Actions/GitLab CI with OIDC enabled"
fi
[ -n "$token" ] || fail "the CI provider returned no OIDC token"

# Where the bundle was built from (informational; the hub trusts the token).
pr=''
case "$CHANNEL" in pr-*) pr=\${CHANNEL#pr-} ;; esac
if [ "\${GITHUB_ACTIONS:-}" = true ]; then
  provider=github; host=$(printf '%s' "\${GITHUB_SERVER_URL:-https://github.com}" | sed -E 's#^[a-z]+://##; s#/.*$##')
  repo=\${GITHUB_REPOSITORY:-}; ref=\${GITHUB_HEAD_REF:-\${GITHUB_REF_NAME:-}}; commit=\${GITHUB_SHA:-}
elif [ "\${GITLAB_CI:-}" = true ]; then
  provider=gitlab; host=\${CI_SERVER_HOST:-}; repo=\${CI_PROJECT_PATH:-}
  ref=\${CI_MERGE_REQUEST_SOURCE_BRANCH_NAME:-\${CI_COMMIT_REF_NAME:-}}; commit=\${CI_COMMIT_SHA:-}
else
  provider=local; host=''; repo=''; ref=''; commit=$(git rev-parse HEAD 2>/dev/null || true)
fi

# Manifest: from book.json, entities/**/*.json and the build stamp of the committed site.
: > "$work/entities.json"
if [ -d entities ]; then
  find entities -type f -name '*.json' ! -path '*/.*' | LC_ALL=C sort | while IFS= read -r file; do
    cat "$file" >> "$work/entities.json"; echo >> "$work/entities.json"
  done
fi
jq -n --slurpfile book book.json --slurpfile stamp "$SITE/_redocs/build.json" --slurpfile ents "$work/entities.json" \
  '${DERIVE_MANIFEST}' > "$work/base.json"
jq --arg provider "$provider" --arg host "$host" --arg repo "$repo" --arg ref "$ref" --arg commit "$commit" --arg pr "$pr" \\
  '${ADD_SOURCE}' "$work/base.json" > "$work/manifest.json"
[ "$(jq -r .id "$work/manifest.json")" = "$BOOK_ID" ] || fail "book.json id is not $BOOK_ID; run 'redocs ci --hub ... --force' again"
hash=$(jq -r .sourceHash "$work/manifest.json")

# Bundle: <id>-book/ = the site + redocs-bundle.json, same layout as \`redocs pack --bundle\`.
folder="$BOOK_ID-book"
mkdir -p "$work/$folder"
cp -R "$SITE/." "$work/$folder/"
cp "$work/manifest.json" "$work/$folder/redocs-bundle.json"
(cd "$work" && zip -q -r -X bundle.zip "$folder")

api="$HUB/api/books/$BOOK_ID"
hub_put() { # <url> <curl args...>; retries network errors and 5xx, prints the HTTP status
  url=$1; shift
  curl -sS -o "$work/response" -w '%{http_code}' --connect-timeout 10 --retry 5 --retry-connrefused \\
    -X PUT -H "Authorization: Bearer $token" "$@" "$url"
}
code=$(hub_put "$api/versions/$(printf '%s' "$hash" | sed 's/:/%3A/g')" -H 'Content-Type: application/zip' --upload-file "$work/bundle.zip")
case "$code" in
  201) echo "Uploaded $BOOK_ID $hash" ;;
  200) echo "$BOOK_ID $hash is already on the hub" ;;
  *) cat "$work/response" >&2; echo >&2; fail "upload failed (HTTP $code)" ;;
esac
code=$(hub_put "$api/aliases/$CHANNEL" -H 'Content-Type: application/json' --data "{\\"sourceHash\\":\\"$hash\\"}")
case "$code" in
  2??) ;;
  *) cat "$work/response" >&2; echo >&2; fail "setting $CHANNEL failed (HTTP $code)" ;;
esac
url="$HUB/b/$BOOK_ID/$CHANNEL/"
echo "ReDocs: $CHANNEL -> $url"
if [ -n "\${GITHUB_OUTPUT:-}" ]; then echo "url=$url" >> "$GITHUB_OUTPUT"; fi
`;
}
