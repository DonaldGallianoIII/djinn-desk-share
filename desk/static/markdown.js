/**
 * A small Markdown renderer for plan text (summaries, change notes, the goal). Builds DOM
 * nodes with dom.js; never uses innerHTML, so plan text cannot inject markup.
 *
 * Model:  Claude Opus 5.5, 2026-11-21
 * Status: driven by qa/bot/desk-screens.mjs (Playwright, Chromium) on Linux
 *
 * Covers what plans use: paragraphs, headings, bullet and numbered lists, pipe tables,
 * fenced code, and inline `code`, **bold**, *italic*, [links](https://...). Anything else
 * shows as plain text. Links open only for http and https.
 *
 * @interacts  none; returns nodes.
 * @deps       ./dom.js.
 * @complexity O(n) in the characters of the text.
 * @alloc      the nodes it returns.
 */
import { h } from './dom.js';

const INLINE_RE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\([^)\s]+\))/g;
const LIST_RE = /^\s*([-*]|\d+\.)\s+(.*)$/;
const FENCE_RE = /^```\s*([\w+-]*)\s*$/;
/** Headings inside a step are small: "#" becomes h3, so they never outrank the step title. */
const HEADING_OFFSET = 2;
const MAX_HEADING = 6;

/** Inline spans of one line of text. */
export function inline(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (m[1]) out.push(h('code', { text: t.slice(1, -1) }));
    else if (m[2]) out.push(h('strong', {}, inline(t.slice(2, -2))));
    else if (m[3]) out.push(h('em', {}, inline(t.slice(1, -1))));
    else {
      const [, label, url] = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t);
      out.push(/^https?:\/\//i.test(url) ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, inline(label)) : h('span', {}, inline(label)));
    }
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/**
 * A code block: monospace, scrolls sideways, one line per row. In a diff (lang "diff"), the
 * leading + or - stays visible as the signal and the row also gets a class for color.
 */
export function codeBlock(code, lang = '') {
  const lines = String(code).replace(/\n$/, '').split('\n');
  const isDiff = lang === 'diff';
  const body = h('code', {}, lines.map((l) => {
    const kind = isDiff && l.startsWith('+') ? 'add' : isDiff && l.startsWith('-') ? 'del' : '';
    return h('span', { class: `ln${kind ? ' ' + kind : ''}` }, l || ' ');
  }));
  return h('div', { class: 'sketch' }, lang ? h('div', { class: 'sketch-lang', text: lang }) : null, h('pre', { tabindex: '0' }, body));
}

function table(rows) {
  const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const head = cells(rows[0]);
  const body = rows.slice(2).map(cells);
  return h('div', { class: 'md-table' }, h('table', { class: 'grid' },
    h('thead', {}, h('tr', {}, head.map((c) => h('th', {}, inline(c))))),
    h('tbody', {}, body.map((r) => h('tr', {}, r.map((c) => h('td', {}, inline(c))))))));
}

/** Render Markdown text into a div.md. */
export function md(src) {
  const box = h('div', { class: 'md' });
  const lines = String(src || '').split('\n');
  let para = [];
  let list = null;
  const flushPara = () => { if (para.length) box.append(h('p', {}, inline(para.join(' ')))); para = []; };
  const flushList = () => { if (list) box.append(list.el); list = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      flushPara(); flushList();
      const code = [];
      for (i++; i < lines.length && !/^```\s*$/.test(lines[i]); i++) code.push(lines[i]);
      box.append(codeBlock(code.join('\n'), fence[1]));
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    const head = /^(#{1,6})\s+(.*)$/.exec(line);
    if (head) { flushPara(); flushList(); box.append(h(`h${Math.min(head[1].length + HEADING_OFFSET, MAX_HEADING)}`, {}, inline(head[2]))); continue; }
    if (line.trim().startsWith('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flushPara(); flushList();
      const rows = [];
      for (; i < lines.length && lines[i].trim().startsWith('|'); i++) rows.push(lines[i]);
      i--;
      box.append(table(rows));
      continue;
    }
    const item = LIST_RE.exec(line);
    if (item) {
      flushPara();
      const ordered = /\d/.test(item[1]);
      if (!list || list.ordered !== ordered) { flushList(); list = { ordered, el: h(ordered ? 'ol' : 'ul') }; }
      list.el.append(h('li', {}, inline(item[2])));
      continue;
    }
    if (list && /^\s+\S/.test(line)) { list.el.lastChild.append(' ', ...inline(line.trim())); continue; }
    flushList();
    para.push(line.trim());
  }
  flushPara(); flushList();
  return box;
}
