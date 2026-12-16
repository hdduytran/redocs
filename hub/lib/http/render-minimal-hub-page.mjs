// Plain server-rendered pages for the hub until the collection portal takes over `/`.
// Every interpolated value goes through escapeHtml(); scripts are external (CSP script-src 'self').

import { escapeHtml } from '../../../skill/redocs/lib/shared-helpers.mjs';

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#1b1f24}
header{display:flex;justify-content:space-between;align-items:baseline;gap:1rem;border-bottom:1px solid #d0d7de;margin-bottom:1rem}
a{color:#0b57d0}.muted{color:#57606a}.tag{font-size:.8rem;border:1px solid #d0d7de;border-radius:1rem;padding:0 .5rem;margin-left:.5rem}
ul{padding-left:1.2rem}code{background:#f6f8fa;padding:0 .25rem}table{border-collapse:collapse}td,th{padding:.25rem .5rem;border-bottom:1px solid #d0d7de;text-align:left}
@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}a{color:#79c0ff}.muted{color:#8b949e}code{background:#161b22}}`;

/**
 * @param {{title: string, viewer: {email: string}|null, mode: 'entra'|'none', body: string, scripts?: string[]}} page
 *   body is trusted HTML built by the caller with escapeHtml().
 */
export function renderHubPage({ title, viewer, mode, body, scripts = [] }) {
  let who = '<span class="muted">Open access (auth mode none)</span>';
  if (mode === 'entra') {
    who = viewer
      ? `${escapeHtml(viewer.email)} · <a href="/me/tokens">My tokens</a> · <a href="/auth/logout">Sign out</a>`
      : '<a href="/auth/login?next=%2F">Sign in</a>';
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><header><h1><a href="/">ReDocs hub</a></h1><nav>${who}</nav></header>
<main>${body}</main>
${scripts.map((src) => `<script src="${escapeHtml(src)}"></script>`).join('\n')}
</body></html>
`;
}

export { escapeHtml };
