// Pipeline text for `redocs ci --hub <url>`: publish the committed site to a ReDocs hub from GitHub
// Actions and GitLab CI. Publishing runs `.redocs/hub-publish.sh` (curl + zip + jq, no Node).
//
//   default branch -> channel "latest"      tag v*  -> channel = the tag
//   PR / MR        -> channel "pr-<n>"      PR/MR closed -> DELETE the pr-<n> alias
//
// Auth is the job's OIDC token with audience = hub origin; a REDOCS_HUB_TOKEN secret/variable
// (hub-issued publish token) is honoured for hubs that cannot verify the CI provider.
// Cleanup jobs call curl inline because the PR/MR branch (and the script) may already be gone.

import { HUB_SCRIPT_PATH } from './command-publish-hub-shell-script.mjs';

/** Shell lines that DELETE an alias and accept 2xx/404 (already gone). Needs $token and $ALIAS_URL. */
const DELETE_ALIAS = `code=$(curl -sS -o /dev/null -w '%{http_code}' --connect-timeout 10 --retry 5 --retry-connrefused -X DELETE -H "Authorization: Bearer $token" "$ALIAS_URL")
case "$code" in 2??|404) echo "Preview removed (HTTP $code)" ;; *) echo "Hub answered HTTP $code" >&2; exit 1 ;; esac`;

const indent = (text, spaces) => text.split('\n').map((line) => (line ? ' '.repeat(spaces) + line : line)).join('\n');

/**
 * GitHub Actions workflow (.github/workflows/redocs-hub.yml).
 * @param {{bookId: string, hubBase: string, origin: string}} options
 */
export function githubHubWorkflow({ bookId, hubBase, origin }) {
  const cleanup = `token="\${REDOCS_HUB_TOKEN:-}"
if [ -z "$token" ]; then
  token=$(curl -sSf --retry 3 -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=${encodeURIComponent(origin)}" | jq -r '.value')
fi
${DELETE_ALIAS}`;
  return `# Publish the ReDocs book to ${hubBase}. Written by \`redocs ci --hub\`.
# Default branch -> ${hubBase}/b/${bookId}/latest/, tag v* -> /b/${bookId}/<tag>/,
# pull request -> /b/${bookId}/pr-<n>/ (link commented on the PR, removed when it closes).
# Auth: the job's OIDC token (audience ${origin}); no secret needed. Set the REDOCS_HUB_TOKEN
# secret only if the hub cannot verify GitHub's tokens. PRs from forks are not published.
name: ReDocs hub

on:
  push:
    branches: ['**'] # filtered to the default branch below
    tags: ['v*']
  pull_request:
    types: [opened, synchronize, reopened, closed]

permissions:
  contents: read
  id-token: write
  pull-requests: write

concurrency:
  group: redocs-hub-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: false

env:
  REDOCS_HUB_TOKEN: \${{ secrets.REDOCS_HUB_TOKEN }}

jobs:
  publish:
    if: github.event_name == 'push' && (github.ref == format('refs/heads/{0}', github.event.repository.default_branch) || startsWith(github.ref, 'refs/tags/v'))
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Publish to the hub
        env:
          CHANNEL: \${{ github.ref_type == 'tag' && github.ref_name || 'latest' }}
        run: sh ${HUB_SCRIPT_PATH} "$CHANNEL"

  preview:
    if: github.event_name == 'pull_request' && github.event.action != 'closed' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Publish the preview
        id: publish
        env:
          CHANNEL: pr-\${{ github.event.pull_request.number }}
        run: sh ${HUB_SCRIPT_PATH} "$CHANNEL"
      - name: Comment the preview link
        uses: actions/github-script@v7
        env:
          PREVIEW_URL: \${{ steps.publish.outputs.url }}
        with:
          script: |
            const marker = '<!-- redocs-hub-preview -->';
            const body = \`\${marker}\\nReDocs preview of this pull request: \${process.env.PREVIEW_URL}\`;
            const { owner, repo } = context.repo;
            const issue_number = context.issue.number;
            const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number });
            const existing = comments.find((c) => c.body && c.body.includes(marker));
            if (existing) await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
            else await github.rest.issues.createComment({ owner, repo, issue_number, body });

  preview-cleanup:
    if: github.event_name == 'pull_request' && github.event.action == 'closed' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - name: Remove the preview from the hub
        env:
          ALIAS_URL: ${hubBase}/api/books/${bookId}/aliases/pr-\${{ github.event.pull_request.number }}
        run: |
${indent(cleanup, 10)}
`;
}

/**
 * GitLab CI jobs appended to .gitlab-ci.yml (stage "publish"). The caller lists the stage.
 * @param {{bookId: string, hubBase: string, origin: string}} options
 */
export function gitlabHubJobs({ bookId, hubBase, origin }) {
  const cleanup = `token="\${REDOCS_HUB_TOKEN:-$REDOCS_HUB_ID_TOKEN}"
${DELETE_ALIAS}`;
  return `
# Publish to the ReDocs hub ${hubBase}: default branch -> latest, tag v* -> the tag,
# merge request -> pr-<iid> (shown as the review/<iid> environment, stopped when the MR closes).
# Auth: the job's OIDC id_token (aud ${origin}). Set a masked REDOCS_HUB_TOKEN variable
# (hub-issued publish token) instead if the hub cannot reach this GitLab's JWKS.
.redocs-hub:
  stage: publish
  image: alpine:3.20
  id_tokens:
    REDOCS_HUB_ID_TOKEN:
      aud: ${origin}
  before_script:
    - apk add --no-cache curl zip jq >/dev/null

redocs-hub-publish:
  extends: .redocs-hub
  rules:
    - if: '$CI_COMMIT_TAG =~ /^v/'
    - if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH'
  script:
    - sh ${HUB_SCRIPT_PATH} "\${CI_COMMIT_TAG:-latest}"

redocs-hub-preview:
  extends: .redocs-hub
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - sh ${HUB_SCRIPT_PATH} "pr-$CI_MERGE_REQUEST_IID"
  environment:
    name: review/$CI_MERGE_REQUEST_IID
    url: ${hubBase}/b/${bookId}/pr-$CI_MERGE_REQUEST_IID/
    on_stop: stop_preview

stop_preview:
  extends: .redocs-hub
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
      when: manual
  allow_failure: true
  variables:
    GIT_STRATEGY: none
    ALIAS_URL: ${hubBase}/api/books/${bookId}/aliases/pr-$CI_MERGE_REQUEST_IID
  before_script:
    - apk add --no-cache curl >/dev/null
  script:
    - |
${indent(cleanup, 6)}
  environment:
    name: review/$CI_MERGE_REQUEST_IID
    action: stop
`;
}
