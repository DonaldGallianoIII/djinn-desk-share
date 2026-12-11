/**
 * The Review tab: per watched worktree, which files a person has reviewed. Folders with
 * counts and a labeled bar, the files inside, and marks: one file, a folder (asks first,
 * with the count), or everything at this commit (a backlog someone has already read; a
 * note is required). A mark records what the page showed: the file's content for one file,
 * the commit for a folder or everything; the server refuses it if that changed meanwhile.
 * Undo appends an "unreviewed" line for the current version; nothing is ever removed.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: blind reviewed once (Opus, 2026-11-22), findings fixed; driven by qa/bot/review-screens.mjs (Playwright, Chromium) on Linux
 *
 * States are a word and a shape: HUMAN REVIEWED ✓, CHANGED SINCE REVIEW ↻, NOT REVIEWED ○.
 * Bar segments carry a hatch pattern each and a text legend with counts, so the bar reads
 * in grayscale. The agent's Status: header shows as "agent says", never as the state.
 *
 * @interacts  GET /api/review-tree and POST /api/review-mark with the page token; builds DOM
 *             under the main element it is given; asks window.confirm before a folder or
 *             everything mark.
 * @deps       ./dom.js.
 * @complexity a draw is O(F), F files in the worktree (5,645 on the largest repo); only the
 *             open folder's children are drawn.
 * @alloc      the last tree and the view's choices (worktree, folder, filter), held in the
 *             view's closure for the page's life.
 */
import { h, clear } from './dom.js';

const FILTERS = [['all', 'All files'], ['not_reviewed', 'Not reviewed'], ['changed', 'Changed since review']];
const ORDER = ['reviewed', 'changed', 'not_reviewed'];
const PERCENT = 100;
const FILES_SHOWN_MAX = 500;   // files drawn at once in one folder; the rest are counted, not drawn

function stateBadge(state, states) {
  const s = states[state] || { word: state, shape: '?' };
  return h('span', { class: `badge r-${state}`, title: s.word }, h('span', { class: 'shape', 'aria-hidden': 'true' }, s.shape), ` ${s.word}`);
}

/** A bar of three hatched segments plus a legend in words, so neither color nor the bar alone carries the counts. */
function countsBar(counts, states) {
  const total = ORDER.reduce((n, k) => n + counts[k], 0) || 1;
  return h('div', { class: 'rbar-wrap' },
    h('div', { class: 'rbar', role: 'img', 'aria-label': ORDER.map((k) => `${counts[k]} ${states[k].word.toLowerCase()}`).join(', ') },
      ORDER.filter((k) => counts[k]).map((k) => h('span', { class: `rseg r-${k}`, style: `width:${(counts[k] / total) * PERCENT}%` }))),
    h('span', { class: 'rlegend' }, ORDER.map((k) => h('span', { class: `rkey r-${k}` }, h('span', { class: 'swatch', 'aria-hidden': 'true' }), `${states[k].shape} ${counts[k]} ${states[k].word.toLowerCase()}`))));
}

function emptyCounts() { return { reviewed: 0, changed: 0, not_reviewed: 0 }; }

/** The Review view. `api(method, url, body)` is the page's JSON caller. Returns { draw(main, lanes) }. */
export function createReviewView({ api }) {
  const ui = { repo: null, folder: '', filter: 'all', note: '' };
  let seq = 0;

  /** `shown` says what the person was looking at: { head } for a folder or everything, { expect } for one file. */
  async function mark(main, lanes, paths, op, note, status, shown = {}) {
    try {
      const r = await api('POST', '/api/review-mark', { repo: ui.repo, paths, op, note, ...shown });
      status.textContent = `${op === 'reviewed' ? 'Marked reviewed' : 'Undone'}: ${r.marked} file(s).${r.skipped.length ? ` Skipped: ${r.skipped.join(', ')}` : ''}`;
      await draw(main, lanes, status.textContent);
    } catch (e) { status.textContent = `Not saved: ${e.message}`; }
  }

  async function draw(main, lanes, message = '') {
    const mine = ++seq;
    if (!ui.repo || !lanes.some((l) => l.worktree === ui.repo)) ui.repo = lanes.length ? lanes[0].worktree : null;
    if (!ui.repo) { clear(main).append(h('h1', { text: 'Review' }), h('div', { class: 'card', text: 'No watched repo yet. Open the Desk with /desk in a repo.' })); return; }
    let t;
    try { t = await api('GET', `/api/review-tree?repo=${encodeURIComponent(ui.repo)}`); } catch (e) {
      if (mine === seq) clear(main).append(h('h1', { text: 'Review' }), h('div', { class: 'error-box', text: e.message }));
      return;
    }
    if (mine !== seq) return;
    const status = h('span', { class: 'muted', 'aria-live': 'polite', text: message });
    const prefix = ui.folder ? `${ui.folder}/` : '';
    const here = t.files.filter((f) => f.path.startsWith(prefix));
    const hereCounts = ui.folder ? (t.folders.find((f) => f.path === ui.folder) || { counts: emptyCounts() }).counts : t.counts;
    const shown = here.filter((f) => ui.filter === 'all' || f.state === ui.filter);
    const childDirs = t.folders.filter((f) => f.path.startsWith(prefix) && !f.path.slice(prefix.length).includes('/') && f.path !== ui.folder);
    const files = shown.filter((f) => !f.path.slice(prefix.length).includes('/'));

    const repoPick = h('select', { 'aria-label': 'Worktree', onchange: (e) => { ui.repo = e.target.value; ui.folder = ''; draw(main, lanes); } },
      lanes.map((l) => h('option', { value: l.worktree, text: `${l.worktree.split(/[\\/]/).pop()} (${l.branch})`, selected: l.worktree === ui.repo })));
    const filterBtns = h('span', { class: 'vote rfilter', role: 'group', 'aria-label': 'Show' }, FILTERS.map(([k, label]) =>
      h('button', { type: 'button', 'aria-pressed': String(ui.filter === k), onclick: () => { ui.filter = k; draw(main, lanes); } }, `${ui.filter === k ? '● ' : '○ '}${label}`)));
    const crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Folder' }, h('button', { type: 'button', class: 'linkish', onclick: () => { ui.folder = ''; draw(main, lanes); } }, 'repo root'),
      ui.folder.split('/').filter(Boolean).map((part, i, all) => [' / ', h('button', { type: 'button', class: 'linkish', onclick: () => { ui.folder = all.slice(0, i + 1).join('/'); draw(main, lanes); } }, part)]));

    // Backlog: everything at this commit, with a required note.
    const noteBox = h('input', { class: 'grow', 'aria-label': 'What was read, and when (required)', placeholder: 'What was read, and when (required), for example: read during the November walks', value: ui.note,
      oninput: (e) => { ui.note = e.target.value; allBtn.disabled = !ui.note.trim(); } });
    const allBtn = h('button', { class: 'btn', type: 'button', disabled: !ui.note.trim(), onclick: () => {
      if (!window.confirm(`Mark all ${t.files.length} files in this worktree as human reviewed, at commit ${(t.head || '').slice(0, 10)}?`)) return;
      mark(main, lanes, ['.'], 'reviewed', ui.note, status, { head: t.head });
    } }, '✓ Mark everything at this commit as reviewed');

    clear(main).append(
      h('h1', { text: 'Review: what a person has read' }),
      h('div', { class: 'toolbar' }, repoPick, filterBtns, status),
      h('p', { class: 'muted', text: 'The record is .djinn/reviews.jsonl in the repo: commit it so the team shares it. An edit to a reviewed file turns it back to CHANGED SINCE REVIEW. "Agent says" is the Status line an agent wrote in the file, shown as its claim.' }),
      h('div', { class: 'card' }, h('strong', { text: 'Whole worktree: ' }), countsBar(t.counts, t.states),
        h('div', { class: 'toolbar backlog' }, noteBox, allBtn)),
      crumbs,
      h('div', { class: 'card' }, h('strong', { text: ui.folder ? `${ui.folder}/: ` : 'Repo root: ' }), countsBar(hereCounts, t.states)));

    const tb = h('tbody');
    for (const d of childDirs) {
      const n = d.counts.reviewed + d.counts.changed + d.counts.not_reviewed;
      tb.append(h('tr', {},
        h('td', {}, h('span', { class: 'shape-dir', 'aria-hidden': 'true' }, '▸'), ' ', h('button', { type: 'button', class: 'linkish mono', onclick: () => { ui.folder = d.path; draw(main, lanes); } }, `${d.path.slice(prefix.length)}/`)),
        h('td', {}, countsBar(d.counts, t.states)),
        h('td', {}, h('button', { class: 'btn small', type: 'button', onclick: () => {
          if (window.confirm(`Mark all ${n} files in ${d.path}/ as human reviewed, as they are at commit ${(t.head || '').slice(0, 10)}?`)) mark(main, lanes, [d.path], 'reviewed', '', status, { head: t.head });
        } }, `✓ Mark folder (${n})`))));
    }
    for (const f of files.slice(0, FILES_SHOWN_MAX)) {
      const byLine = f.by ? `${f.state === 'changed' ? 'last reviewed' : 'by'} ${f.by}, ${new Date(f.at).toLocaleDateString()}${f.reviewedAs ? `, as ${f.reviewedAs}` : ''}${f.note ? `: ${f.note}` : ''}` : '';
      tb.append(h('tr', {},
        h('td', {}, h('span', { class: 'mono', text: f.path.slice(prefix.length) }), f.claim ? h('span', { class: 'sub', text: `agent says: ${f.claim}` }) : ''),
        h('td', {}, stateBadge(f.state, t.states), byLine ? h('span', { class: 'sub', text: byLine }) : ''),
        h('td', {}, f.state === 'reviewed'
          ? h('button', { class: 'btn small', type: 'button', onclick: () => mark(main, lanes, [f.path], 'unreviewed', '', status) }, '↶ Undo')
          : h('button', { class: 'btn small', type: 'button', onclick: () => mark(main, lanes, [f.path], 'reviewed', '', status, { expect: { [f.path]: f.blob } }) }, '✓ Mark reviewed'))));
    }
    if (!childDirs.length && !files.length) main.append(h('div', { class: 'card', text: 'Nothing here matches this filter.' }));
    else main.append(h('table', { class: 'grid review' }, h('thead', {}, h('tr', {}, ['File or folder', 'State', ''].map((x) => h('th', { text: x })))), tb));
    if (files.length > FILES_SHOWN_MAX) main.append(h('p', { class: 'muted', text: `${files.length - FILES_SHOWN_MAX} more file(s) in this folder are not drawn. Use a filter or a subfolder.` }));
  }

  return { draw };
}
