import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { buildBook } from '../../lib/command-build-book-site.mjs';
import { checkBookModel } from '../../lib/command-check-book.mjs';
import { editJson, starterBook, writeText } from '../helpers/make-temp-book.mjs';

const BODY = `# Trang

- ① Bấm [[Chiến dịch mới]].

> [!WARNING]
> Không gọi lại.

![Danh sách](asset:shot.png)

## Chọn [[Bot]]
`;

/** The starter book as a guide; its second page carries the guide syntax. */
function guideBook() {
  const dir = starterBook();
  let ids;
  editJson(path.join(dir, 'book.json'), (c) => {
    c.layout = 'guide';
    c.language = 'vi';
    c.milestones = [{ id: 'guide', label: 'Sản phẩm 2.4', status: 'current' }];
    c.audiences = [{ id: 'operator', label: 'Vận hành' }];
    ids = c.chapters.flatMap((x) => x.pages);
  });
  editJson(path.join(dir, 'pages', ids[1], 'page.json'), (p) => { p.audiences = ['operator']; delete p.variants; delete p.entities; });
  writeText(path.join(dir, 'pages', ids[1], 'index.md'), BODY);
  writeText(path.join(dir, 'assets/shot.png'), 'x');
  const site = path.join(dir, 'dist', 'guide');
  return { dir, site, page: () => readFileSync(path.join(site, `${ids[1]}.html`), 'utf8') };
}

test('a guide shows reader labels in the book language and none of the design tools', () => {
  const { dir, site, page } = guideBook();
  buildBook({ book: dir });
  const html = page();
  for (const gone of ['rd-milestones', 'rd-comments', 'data-rd-copy', 'rd-chat', 'rd-credit', 'rd-kind']) assert.ok(!html.includes(gone), gone);
  assert.match(html, /Áp dụng cho: Sản phẩm 2\.4/);
  assert.match(html, /Dành cho: Vận hành/);
  assert.match(html, /rel="prev"[^>]*><small>Trang trước/);
  assert.match(html, /rel="next"[^>]*><small>Trang sau/);
  assert.ok(!existsSync(path.join(site, 'catalog')));
  assert.ok(!existsSync(path.join(site, 'agent-index.js')));
});

test('guide Markdown renders screen labels, callouts and captioned figures', () => {
  const { dir, page } = guideBook();
  buildBook({ book: dir });
  const html = page();
  assert.match(html, /<span class="rd-ui">Chiến dịch mới<\/span>/);
  assert.match(html, /<li><span class="rd-step">1<\/span> Bấm/);
  assert.match(html, /rd-callout--warning" role="note"><p class="rd-callout__title">Cẩn thận<\/p>\s*<p>Không gọi lại\.<\/p>\s*<\/div>/);
  assert.match(html, /<figure class="rd-figure"><a href="[^"]*shot\.png"[^>]*><img [^>]*alt="Danh sách"[^>]*><\/a><figcaption>Danh sách<\/figcaption><\/figure>/);
  assert.match(html, /<h2 id="chon-bot">Chọn <span/);
});

test('other layouts keep the guide syntax as plain text', () => {
  const { dir, page } = guideBook();
  editJson(path.join(dir, 'book.json'), (c) => { delete c.layout; });
  buildBook({ book: dir });
  assert.match(page(), /\[\[Chiến dịch mới\]\]/);
  assert.match(page(), /rd-comments/);
  assert.ok(!page().includes('rd-callout'));
});

test('a page naming an undeclared audience is an error', () => {
  const { dir } = guideBook();
  editJson(path.join(dir, 'book.json'), (c) => { delete c.audiences; });
  const errors = checkBookModel(dir).diagnostics.filter((d) => d.severity === 'error');
  assert.ok(errors.some((d) => /Unknown audience 'operator'/.test(d.message)));
});
