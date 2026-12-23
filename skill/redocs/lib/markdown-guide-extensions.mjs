// Markdown additions of the guide layout; in other layouts the same text renders as plain Markdown.
//   [[Chiến dịch mới]]             text of the product's screen
//   > [!NOTE] / [!TIP] / [!WARNING]  callout
//   ![caption](asset:x.webp)       alone in a paragraph: figure with caption, links to the full-size image

import { guideLabels, isGuide } from './guide-layout-options.mjs';
import { escapeHtml } from './shared-helpers.mjs';

const UI_LABEL = /^\[\[([^\]\n]+)\]\]/;
const CALLOUT = /^\[!(NOTE|TIP|WARNING)\]\s*/;

function uiLabelRule(state, silent) {
  if (!isGuide(state.env.ctx.book.config)) return false;
  const match = UI_LABEL.exec(state.src.slice(state.pos));
  if (!match) return false;
  if (!silent) state.push('redocs_ui_label', '', 0).content = match[1];
  state.pos += match[0].length;
  return true;
}

function calloutsAndFigures(state) {
  const { config } = state.env.ctx.book;
  if (!isGuide(config)) return;
  const labels = guideLabels(config);
  const open = [];
  state.tokens.forEach((token, i) => {
    if (token.type === 'blockquote_open') {
      const inline = state.tokens[i + 2];
      const match = inline?.type === 'inline' ? CALLOUT.exec(inline.children[0]?.content || '') : null;
      if (match) {
        const kind = match[1].toLowerCase();
        inline.children[0].content = inline.children[0].content.slice(match[0].length);
        if (!inline.children[0].content && inline.children[1]?.type === 'softbreak') inline.children.splice(0, 2);
        token.meta = { kind, title: labels[kind] };
      }
      open.push(token.meta);
    } else if (token.type === 'blockquote_close') {
      token.meta = open.pop();
    } else if (token.type === 'paragraph_open') {
      const inline = state.tokens[i + 1];
      if (inline.children?.length === 1 && inline.children[0].type === 'image') {
        inline.children[0].meta = { figure: labels.zoom };
        token.hidden = true;
        state.tokens[i + 2].hidden = true;
      }
    }
  });
}

/** ①…⑳ in text look like the numbers drawn on the pictures they explain. */
const STEP_NUMBERS = /[①-⑳]/g;
const stepNumber = (char) => `<span class="rd-step">${char.codePointAt(0) - 0x245f}</span>`;

export function useGuideExtensions(md) {
  md.inline.ruler.before('link', 'redocs_ui_label', uiLabelRule);
  md.core.ruler.push('redocs_guide_blocks', calloutsAndFigures);
  md.renderer.rules.redocs_ui_label = (tokens, idx) => `<span class="rd-ui">${escapeHtml(tokens[idx].content)}</span>`;
  md.renderer.rules.blockquote_open = (tokens, idx, options, _env, self) => {
    const { meta } = tokens[idx];
    return meta ? `<div class="rd-callout rd-callout--${meta.kind}" role="note"><p class="rd-callout__title">${escapeHtml(meta.title)}</p>\n` : self.renderToken(tokens, idx, options);
  };
  md.renderer.rules.blockquote_close = (tokens, idx, options, _env, self) => (tokens[idx].meta ? '</div>\n' : self.renderToken(tokens, idx, options));
  const text = md.renderer.rules.text;
  md.renderer.rules.text = (...args) => text(...args).replace(STEP_NUMBERS, stepNumber);
  const image = md.renderer.rules.image;
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const html = image(tokens, idx, options, env, self);
    const { meta, content } = tokens[idx];
    if (!meta?.figure) return html;
    return `<figure class="rd-figure"><a href="${escapeHtml(tokens[idx].attrGet('src'))}" target="_blank" title="${escapeHtml(meta.figure)}">${html}</a><figcaption>${escapeHtml(content)}</figcaption></figure>\n`;
  };
}
