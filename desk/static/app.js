/**
 * The Djinn Desk page: panels, decision cards (cards.js), plan review with autosave, live edits, work log (work.js), human review (review.js),
 * team reports (team.js), Test Bay runs (bay.js), mailbox, docs, usage.
 *
 * Model:  Claude Opus 5.5, 2026-11-21
 * Status: driven by tests/desk-screens.mjs (Playwright, Chromium) on Linux
 *
 * @interacts  calls the Desk API with the token from the URL fragment; reads and writes
 *             localStorage for the theme only (wrapped, optional); sets document.title to carry the open card count.
 * @deps       ./dom.js, ./markdown.js, ./work.js, ./review.js, ./team.js, ./bay.js, ./cards.js, ./drafts.js (autosave queue);
 *             fetch and streams in the browser.
 * @complexity a render is O(S + F + n) over steps and files of the open plan and the
 *             characters of its plan text (rendered as Markdown).
 * @alloc      the last state, one draft review per plan being edited (with at most one save timer and one
 *             PUT in flight, drafts.js), and the sets of expanded file rows and opened comment boxes (one string each).
 */
import { h, clear, badge, STATES } from './dom.js';
import { md, inline, codeBlock } from './markdown.js';
import { createWorkView } from './work.js';
import { createReviewView } from './review.js';
import { createTeamView } from './team.js';
import { createBayView } from './bay.js';
import { createCardsView } from './cards.js';
import { createSaver, captureField, restoreField } from './drafts.js';

const token = new URLSearchParams(location.hash.slice(1)).get('token') || '';
const MS_PER_S = 1000;
const PANELS = [
  ['cards', 'Cards'], ['plans', 'Plans'], ['live', 'Live'], ['work', 'Work'], ['review', 'Review'], ['team', 'Team'], ['bay', 'Test Bay'], ['mail', 'Mailbox'], ['docs', 'Docs'], ['usage', 'Usage'], ['conventions', 'Conventions'],
];
const hashDoc = new URLSearchParams(location.hash.slice(1)).get('doc'); // open a doc straight from a link (desk show)
// The Desk lands on Cards when any card is open (owner's call, 2026-12-10), unless the link names a panel or a doc,
// or the person has already clicked a tab before the first count comes back.
const panelFromLink = !!hashDoc || /panel=\w+/.test(location.hash);
let landing = !panelFromLink;
const ui = { panel: hashDoc ? 'docs' : (location.hash.match(/panel=(\w+)/) || [])[1] || 'plans', plan: null, doc: hashDoc || null, inbox: null, state: null, mail: null,
  open: new Set(),        // file rows shown expanded: `${plan key}|${step id}|${path}`
  comments: new Set() };  // comment boxes opened while still empty
const drafts = new Map();      // plan key -> { key, review, revision, sha, timer, saving, pending, failed, conflict } (drafts.js)
const main = document.getElementById('main');
const rail = document.getElementById('rail');
const saveState = document.getElementById('save-state');
const workView = createWorkView({ api }); // keeps the Work filters while other tabs are open
const reviewView = createReviewView({ api }); // keeps the chosen worktree, folder and filter
const teamView = createTeamView({ api });
const BASE_TITLE = 'Djinn Desk';
// The Cards tab, first in the rail (plan open call 7). Its count is open questions, on the rail and in the tab title.
const cardsView = createCardsView({ api, onCount: (n) => {
  ui.cardsOpen = n;
  document.title = n ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
  if (landing) { landing = false; if (n && ui.panel !== 'cards') { go('cards'); return; } }
  drawRail();
} });
const bayView = createBayView({ api, openDoc: (file) => { ui.doc = file; ui.panel = 'docs'; draw(); } }); // keeps the chosen worktree, run, cell and test

async function api(method, url, body) {
  // X-Desk-Via says the call came from this page (the card routes record it, so a send by a script reads differently).
  const res = await fetch(url, { method, headers: { 'X-Desk-Token': token, 'Content-Type': 'application/json', 'X-Desk-Via': 'page' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, data });
  return data;
}

/* ---------- theme ---------- */
function setTheme(t) {
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  try { if (t) localStorage.setItem('desk-theme', t); else localStorage.removeItem('desk-theme'); } catch { /* storage blocked */ }
  document.getElementById('theme-toggle').textContent = `Theme: ${t || 'system'}`;
}
try { setTheme(localStorage.getItem('desk-theme')); } catch { setTheme(null); }
document.getElementById('theme-toggle').addEventListener('click', () => {
  const cur = document.documentElement.dataset.theme;
  setTheme(cur === 'dark' ? 'light' : cur === 'light' ? null : 'dark');
});

/* ---------- shell ---------- */
function drawRail() {
  // A redraw replaces the buttons; keep keyboard focus on the same tab, or Tab restarts from the page body.
  const focusAt = [...rail.children].indexOf(document.activeElement);
  clear(rail);
  const s = ui.state;
  const counts = {
    plans: s ? `${s.plans.filter((p) => p.review && p.review.status !== 'done').length}${s.shared.length ? ' ▲' : ''}` : '',
    live: s ? String(new Set(s.activity.filter((e) => Date.now() - e.t < s.config.editingNowMs).map((e) => e.file)).size || '') : '',
    mail: ui.mail ? String(ui.mail.inboxes.reduce((a, b) => a + b.unread, 0) || '') : '',
    cards: ui.cardsOpen ? String(ui.cardsOpen) : '',
  };
  for (const [id, label] of PANELS) {
    rail.append(h('button', { type: 'button', 'aria-current': ui.panel === id ? 'page' : null, onclick: () => go(id) },
      h('span', { text: label }), h('span', { class: 'count', text: counts[id] || '' })));
  }
  if (focusAt >= 0 && rail.children[focusAt]) rail.children[focusAt].focus();
}
function drawStatus() {
  const bar = clear(document.getElementById('statusbar'));
  const s = ui.state;
  if (!s) return;
  bar.append(h('span', { text: `Watching ${s.repos.length} repo(s), ${s.lanes.length} worktree(s)` }));
  // Snappy S5: the first state can come before git has listed uncommitted files; CONFLICT marks follow.
  if (s.dirtyPending) bar.append(h('span', { class: 'muted', text: 'Checking uncommitted files; CONFLICT marks follow' }));
  bar.append(h('span', { text: `${s.plans.length} plan file(s)` }));
  if (ui.mail) bar.append(h('span', { text: `Listeners: ${ui.mail.inboxes.filter((b) => b.listening).length} LIVE` }));
  bar.append(h('span', { text: `Updated ${new Date().toLocaleTimeString()}` }));
  bar.append(h('span', { id: 'load-timing', class: 'muted', text: ui.timingText || '' }));
}

/** Milliseconds as words for the status bar: "840 ms" or "1.2 s". */
function msText(ms) { return ms < MS_PER_S ? `${Math.round(ms)} ms` : `${(ms / MS_PER_S).toFixed(1)} s`; }

/**
 * GET /api/state with its timings: fetch (network plus body), parse, and the server's own total from Server-Timing
 * (plan 2026-11-29-desk-state-snappy, S1). `cache: 'no-cache'` lets the browser revalidate with the ETag.
 */
async function fetchState() {
  const t0 = performance.now();
  const res = await fetch('/api/state', { headers: { 'X-Desk-Token': token }, cache: 'no-cache' });
  const text = await res.text();
  const t1 = performance.now();
  if (!res.ok) {
    let data = {};
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    throw Object.assign(new Error(data.error || res.statusText), { status: res.status, data });
  }
  const data = JSON.parse(text);
  const t2 = performance.now();
  const server = (res.headers.get('Server-Timing') || '').split(',')
    .reduce((n, part) => n + (Number((/dur=([\d.]+)/.exec(part) || [])[1]) || 0), 0);
  return { data, timing: { fetch: t1 - t0, parse: t2 - t1, server } };
}
function go(id) { landing = false; ui.panel = id; draw(); }

async function refresh() {
  let timing;
  try { ({ data: ui.state, timing } = await fetchState()); } catch (e) { showFatal(e); return; }
  if (ui.panel === 'mail' || !ui.mail) { try { ui.mail = await api('GET', '/api/mail'); } catch { ui.mail = null; } }
  if (ui.panel !== 'cards') cardsView.count();   // the Cards tab fetches its own queue when it draws
  const t0 = performance.now();
  draw();
  const drawMs = performance.now() - t0;
  ui.timingText = `State ${msText(timing.fetch)} (server ${msText(timing.server)}), parse ${msText(timing.parse)}, draw ${msText(drawMs)}`;
  const span = document.getElementById('load-timing');
  if (span) span.textContent = ui.timingText;
}
function showFatal(e) {
  clear(main).append(h('div', { class: 'error-box' }, badge('error'), ` ${e.status === 403 ? 'This page needs its token. Open Djinn Desk with /desk or djinn-desk open.' : e.message}`));
}
function draw() {
  drawRail();
  drawStatus();
  const fn = { cards: () => cardsView.draw(main), plans: drawPlans, live: drawLive, work: drawWork, review: drawReview, team: drawTeam, bay: () => bayView.draw(main), mail: drawMail, docs: () => drawDocs('docs'), usage: drawUsage, conventions: () => drawDocs('conventions') }[ui.panel];
  if (ui.panel === 'plans' && ui.plan && drafts.get(ui.plan)?.focusLock) return; // never redraw under the reviewer's typing
  fn();
}

/* ---------- plans ---------- */
// One PUT in flight per draft; edits during it go in one follow-up PUT with the new revision (drafts.js, P2 MEDIUM-2).
const saver = createSaver({
  put: (d) => api('PUT', '/api/review', { key: d.key, revision: d.revision, review: d.review }),
  delayMs: () => ui.state.config.autosaveDebounceMs,
  onSaved: (r) => { saveState.textContent = `Saved ${new Date(r.updated_at).toLocaleTimeString()}`; },
  onError: (e) => {
    saveState.textContent = e.status === 409
      ? 'Not saved: changed in another tab or by the agent. Your text is kept here: edit again to save it over that change, or reload the page to take theirs.'
      : `Not saved: ${e.message}`;
  },
});
function draftFor(p) {
  if (!drafts.has(p.key)) drafts.set(p.key, { key: p.key, review: structuredClone(p.review), revision: p.review.revision || 0, sha: p.sha, timer: null });
  const d = drafts.get(p.key);
  // Never replace text the server may not hold yet (a save waiting or in flight, or a 409 kept).
  if (!saver.busy(d) && (d.sha !== p.sha || (p.review.revision || 0) > d.revision)) {
    d.review = structuredClone(p.review); d.revision = p.review.revision || 0; d.sha = p.sha;
  }
  return d;
}
function scheduleSave(p) {
  saveState.textContent = 'Saving...';
  saver.schedule(drafts.get(p.key));
}
/** Save the reviewer's latest text before a mail goes out. False: it is not on the server, so do not mail. */
async function flushDraft(p) {
  const d = drafts.get(p.key);
  if (!d || (await saver.flush(d))) return true;
  saveState.textContent = d.conflict
    ? 'Not sent: the review changed in another tab or by the agent, and your latest text is not saved. It is kept here: edit again to save it over that change, then send.'
    : 'Not sent: your latest text could not be saved. It is kept here; try again.';
  return false;
}
function vote(current, onSet, pen) {
  const mk = (val, cls, label, shape) => h('button', { type: 'button', class: cls, 'aria-pressed': String(current === val), title: label, 'aria-label': label,
    onclick: () => onSet(current === val ? null : val) }, shape);
  return h('span', { class: 'vote' }, mk('accept', 'yes', 'Accept', '✓'), mk('deny', 'no', 'Deny', '✕'), pen || '');
}
function verdictBadge(v) { return badge(v === 'accept' ? 'accept' : v === 'deny' ? 'deny' : 'pending'); }
function commentBox(obj, p, label) {
  const ta = h('textarea', { class: 'comment', 'aria-label': label, placeholder: 'Comment (saves as you type)', value: obj.comment || '' });
  ta.addEventListener('focus', () => { drafts.get(p.key).focusLock = true; });
  ta.addEventListener('blur', () => { drafts.get(p.key).focusLock = false; });
  ta.addEventListener('input', () => { obj.comment = ta.value; scheduleSave(p); });
  return ta;
}
/**
 * A comment slot: a pen button that sits beside the check and the X, and a holder for the box.
 * The pen opens the box; pressed again, or clicking away, closes an empty box. A box with text
 * stays open and the pen shows it is filled (a dot beside the pen and aria-pressed, not color).
 */
function commentSlot(obj, p, label, key) {
  const holder = h('div', { class: 'comment-holder' });
  const pen = h('button', { type: 'button', class: 'pen', title: 'Comment', 'aria-label': `Comment: ${label}` });
  const paint = () => {
    const has = !!(obj.comment && obj.comment.trim());
    const open = !!holder.firstChild;
    pen.textContent = has ? '✎•' : '✎';
    pen.setAttribute('aria-pressed', String(open));
    pen.setAttribute('aria-expanded', String(open));
  };
  const close = () => { ui.comments.delete(key); holder.replaceChildren(); paint(); };
  const open = (focus) => {
    ui.comments.add(key);
    const ta = commentBox(obj, p, label);
    ta.addEventListener('blur', () => { if (!ta.value.trim()) setTimeout(() => { if (document.activeElement !== pen) close(); }, 0); });
    ta.addEventListener('input', paint);
    ta.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !ta.value.trim()) { close(); pen.focus(); } });
    holder.replaceChildren(ta);
    paint();
    if (focus) ta.focus();
  };
  pen.addEventListener('mousedown', (e) => e.preventDefault()); // keep the box focused so a pen press toggles cleanly
  pen.addEventListener('click', () => {
    if (!holder.firstChild) return open(true);
    const ta = holder.firstChild;
    if (ta.value.trim()) return ta.focus();
    close();
  });
  if (obj.comment || ui.comments.has(key)) open(false); else paint();
  return { pen, holder };
}
/** The overall comment keeps a labeled pen of its own (no check or X on a whole plan). */
function foldComment(obj, p, label, key) {
  const { pen, holder } = commentSlot(obj, p, label, key);
  return h('span', { class: 'fold-comment' }, pen, holder);
}

/** Stages of a plan. A format 1 plan has none, so its steps sit in one plain group. */
function stagesOf(b) { return b.stages || [{ id: '', title: 'Steps', run: null, why: null, steps: b.steps }]; }
const fileKey = (p, step, f) => `${p.key}|${step.id}|${f.path}`;
let domSeq = 0; // ids that tie a file row's toggle to its panel (aria-controls)
const RUN = { parallel: ['parallel', 'Runs in parallel'], series: ['series', 'Runs in series'] };

/** Open or shut one file row in place, and remember it for the next redraw. */
function setOpen(key, row, panel, open) {
  if (open) ui.open.add(key); else ui.open.delete(key);
  row.querySelector('.file-toggle').setAttribute('aria-expanded', String(open));
  row.querySelector('.chev').textContent = open ? '▾' : '▸';
  panel.hidden = !open;
}
function setAll(p, steps, open) {
  for (const st of steps) for (const f of st.files || []) { const k = fileKey(p, st, f); if (open) ui.open.add(k); else ui.open.delete(k); }
  drawPlans();
}
function expandTools(p, steps, what) {
  return h('span', { class: 'expand-tools' },
    h('button', { type: 'button', class: 'btn small', onclick: () => setAll(p, steps, true) }, h('span', { 'aria-hidden': 'true' }, '▾'), ` Expand all${what}`),
    h('button', { type: 'button', class: 'btn small', onclick: () => setAll(p, steps, false) }, h('span', { 'aria-hidden': 'true' }, '▸'), ` Collapse all${what}`));
}
function metaLine(label, value) { return value ? h('div', { class: 'meta' }, h('span', { class: 'meta-k', text: `${label}:` }), ' ', typeof value === 'string' ? inline(value) : value) : null; }

function drawPlans() {
  const s = ui.state;
  const scrollY = main.scrollTop; // a redraw (a vote, a poll) must not throw the reader back to the top
  clear(main);
  main.append(h('h1', { text: 'Plans' }));
  if (!s.plans.length) {
    main.append(h('div', { class: 'card' }, h('p', { text: 'No plans yet. An agent saves a plan as docs/plans/<date>-<slug>.md with a plan-files block; it shows here within a few seconds.' }),
      h('p', { class: 'muted', text: `Watching: ${s.repos.join(', ') || 'no repo yet. Run /desk inside a repo.'}` })));
    return;
  }
  // Open the plan that most needs eyes first: one with marks, else the first open one.
  if (!ui.plan || !s.plans.some((p) => p.key === ui.plan)) ui.plan = (s.plans.find((p) => p.block && p.review.status !== 'done' && Object.keys(p.marks).length) || s.plans[0]).key;
  const list = h('div', { class: 'list', role: 'list' });
  for (const p of s.plans) {
    const nOver = Object.values(p.marks).filter((m) => m.overlap.length).length;
    const nConf = Object.values(p.marks).filter((m) => m.conflict.length).length;
    const nIntO = Object.values(p.marks).filter((m) => (m.inplan || []).some((o) => o.kind === 'overlap')).length;
    const nIntC = Object.values(p.marks).filter((m) => (m.inplan || []).some((o) => o.kind === 'conflict')).length;
    const st = p.errors.length && !p.block ? badge('error') : p.review.status === 'sent' ? badge('sent') : p.review.status === 'done' ? badge('done') : p.stale ? badge('stale') : badge('pending', 'REVIEW');
    // The card is two parts: the plan's name picks it; each mark badge is its own button that jumps to the first file with that mark.
    const counts = { 'int-conflict': nIntC, 'int-overlap': nIntO, conflict: nConf, overlap: nOver };
    list.append(h('div', { class: 'plan-card', role: 'listitem', 'aria-current': String(p.key === ui.plan) },
      h('button', { type: 'button', class: 'pick', 'aria-current': String(p.key === ui.plan), onclick: () => { ui.plan = p.key; drawPlans(); } },
        h('div', {}, p.block ? p.block.plan_id.split('/').pop() : p.name),
        h('span', { class: 'sub' }, `${p.repoName} · ${p.block ? p.block.agent : 'no agent'} `)),
      h('span', { class: 'sub' }, st, ' ', ...MARK_KINDS.filter((k) => counts[k]).flatMap((k) => [h('button', { type: 'button', class: 'mark-jump', 'data-kind': k,
        title: `Go to the first file with ${STATES[k][1]} in this plan`, onclick: () => jumpToMark(p, k) }, badge(k, String(counts[k]))), ' ']),
      !nOver && !nConf && !nIntO && !nIntC && p.block ? ' no shared files' : '')));
  }
  const left = h('div', {}, h('h2', { text: 'Open plans' }), list);
  if (s.shared.length) {
    left.append(h('h2', { text: 'Shared files' }));
    for (const sh of s.shared) {
      const key = `shared|${sh.repo}|${sh.file}`;
      const open = ui.open.has(key);
      const id = `shared-${++domSeq}`;
      const nPlans = new Set(sh.plans.map((o) => o.plan_id)).size;
      left.append(h('div', { class: 'card' },
        h('button', { type: 'button', class: 'file-toggle', 'aria-expanded': String(open), 'aria-controls': id,
          onclick: () => { if (open) ui.open.delete(key); else ui.open.add(key); drawPlans(); } },
        h('span', { class: 'chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }), h('span', { class: 'path', text: sh.file })),
        h('div', { class: 'sub' }, badge('overlap', String(sh.plans.length)), ` ${nPlans} plans`),
        open ? h('div', { class: 'srcs', id }, byPlan(sh.plans)) : null));
    }
  }
  const p = s.plans.find((x) => x.key === ui.plan);
  left.append(watchedRepos(s));
  main.append(h('div', { class: 'split' }, left, drawPlanDetail(p)));
  if (s.shared.length) main.append(drawMatrix(s));
  main.scrollTop = scrollY;
}

function drawPlanDetail(p) {
  const box = h('div', { class: 'plan-doc' });
  if (!p.block) {
    box.append(h('div', { class: 'error-box' }, h('strong', {}, badge('error'), ` ${p.name}: the plan-files block cannot be read`),
      h('ul', {}, p.errors.map((e) => h('li', { text: e }))), h('p', { class: 'muted', text: 'Fix the block in the plan file. The format is in docs/PLAN-FORMAT.md.' })));
    return box;
  }
  const d = draftFor(p);
  const r = d.review;
  const b = p.block;
  const overall = { get comment() { return r.overall_comment; }, set comment(v) { r.overall_comment = v; } };
  box.append(h('div', { class: 'card' },
    h('div', { class: 'toolbar' },
      h('strong', { text: b.plan_id }), p.stale ? badge('stale', `ROUND ${r.round}`) : h('span', { class: 'muted', text: `Round ${r.round || 1}` }),
      r.status === 'sent' ? badge('sent') : r.status === 'approved' ? badge('accept', 'PLAN') : r.status === 'rejected' ? badge('deny', 'PLAN') : '',
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', type: 'button', onclick: () => { ui.panel = 'docs'; ui.doc = p.file; draw(); } }, 'Read the plan file'),
      h('button', { class: 'btn ghost', type: 'button', title: 'Send your step and file marks without deciding the whole plan', onclick: () => sendReview(p) }, '➤ Send marks only'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => closePlan(p) }, 'Close plan')),
    decisionBar(p, r),
    h('div', { class: 'muted' }, `Agent ${b.agent}, mailbox ${b.mailbox}`, b.branch ? `, branch ${b.branch}` : '', ` · ${p.worktree}`),
    (p.copies || []).length ? h('div', { class: 'muted', title: p.copies.map((c) => c.worktree).join('\n') },
      `The same plan, same text and review state, is also in ${p.copies.length} other worktree${p.copies.length === 1 ? '' : 's'}: `
      + p.copies.map((c) => c.worktree.split(/[\\/]/).pop()).join(', ')) : null,
    p.changed ? h('div', { class: 'prev' }, 'The plan text changed since you started marking it. Your marks were kept where the step id and file path still match.') : null,
    h('div', { class: 'overall' }, h('span', { class: 'muted', text: 'Overall comment' }), ' ', foldComment(overall, p, 'Overall comment', `${p.key}|overall`))));

  if (b.goal) box.append(h('section', { class: 'plan-part', 'aria-label': 'Goal' }, h('h2', { text: 'Goal' }), md(b.goal)));
  if (b.non_goals && b.non_goals.length) box.append(h('section', { class: 'plan-part', 'aria-label': 'Non-goals' }, h('h2', { text: 'Non-goals' }), h('ul', {}, b.non_goals.map((x) => h('li', {}, inline(x))))));
  if (!b.stages) box.append(h('p', { class: 'muted', text: 'Format 1 plan: step titles and file paths only. "Read the plan file" shows the full text.' }));

  const stages = stagesOf(b);
  box.append(h('div', { class: 'toolbar plan-tools' }, h('span', { class: 'muted', text: `${stages.length} stage(s), ${b.steps.length} step(s), ${b.steps.reduce((a, st) => a + (st.files || []).length, 0)} file(s)` }),
    h('span', { class: 'spacer' }), expandTools(p, b.steps, '')));

  for (const [si, stage] of stages.entries()) {
    const sec = h('section', { class: 'stage', 'aria-label': stage.id ? `Stage ${stage.id}` : 'Steps' });
    if (stage.id) {
      const [state, word] = RUN[stage.run] || ['pending', stage.run];
      sec.append(h('div', { class: 'stage-head' },
        h('h2', {}, h('span', { class: 'mono stage-id', text: stage.id }), ` ${stage.title}`),
        h('span', { title: word }, badge(state)),
        h('span', { class: 'spacer' }), expandTools(p, stage.steps, ' in this stage')),
      h('div', { class: 'stage-why' }, h('span', { class: 'meta-k', text: 'Why:' }), ' ', inline(stage.why || '')),
      stage.agents && stage.agents.length ? metaLine('Agents', stage.agents.join(', ')) : '');
    } else if (si === 0) sec.append(h('div', { class: 'stage-head' }, h('h2', { text: 'Steps' })));
    for (const step of stage.steps) sec.append(drawStep(p, r, step));
    box.append(sec);
  }
  return box;
}

function drawStep(p, r, step) {
  const rs = r.steps[step.id] || (r.steps[step.id] = { verdict: null, comment: '', files: {} });
  const el = h('section', { class: `step v-${rs.verdict || 'pending'}`, 'aria-label': `Step ${step.id}`, 'data-step': step.id, tabindex: '-1' });
  const sc = commentSlot(rs, p, `Comment on step ${step.id}`, `${p.key}|${step.id}`);
  el.append(h('div', { class: 'step-head' }, h('span', { class: 'mono', text: step.id }), h('span', { class: 'title', text: step.title }),
    verdictBadge(rs.verdict), vote(rs.verdict, (v) => { rs.verdict = v; scheduleSave(p); drawPlans(); }, sc.pen)));
  el.append(sc.holder);
  const deps = step.depends_on && step.depends_on.length ? step.depends_on.join(', ') : step.stage ? 'nothing' : null;
  el.append(h('div', { class: 'metas' }, metaLine('Test', step.test), metaLine('Size', step.size), metaLine('Agent', step.agent || step.lane), metaLine('Depends on', deps)));
  if (step.summary) el.append(md(step.summary));
  if (rs.previous_comment) el.append(h('div', { class: 'prev' }, `Last round (${rs.previous_verdict || 'note'}): ${rs.previous_comment}`));
  const files = h('div', { class: 'files', role: 'list', 'aria-label': `Files in step ${step.id}` });
  for (const f of step.files || []) files.append(drawFile(p, rs, step, f));
  el.append(files);
  return el;
}

/** The four marks in the order a file row shows them: inside the plan first, worst first. */
const MARK_KINDS = ['int-conflict', 'int-overlap', 'conflict', 'overlap'];

/** One mark's entries for a file: the in-plan ones split by kind, the external lists as they come. */
function markEntries(mark, kind) {
  if (!mark) return [];
  if (kind.startsWith('int-')) return (mark.inplan || []).filter((o) => `int-${o.kind}` === kind);
  return mark[kind] || [];
}

/** The words beside an in-plan mark: what to do about it. */
function intWords(o) {
  if (o.kind === 'overlap') return `coordinate via ${o.via}: ${o.how}`;
  if (o.reason === 'destructive') return 'one step deletes or renames this file: run them in series';
  return 'also writes this at the same time: run in series or add a coordinate entry';
}

/**
 * Open a plan at the first file (in plan order) that carries mark `kind`, open that mark's sources, and focus its badge.
 * @complexity O(S * F) over the plan's steps and files (tens each)
 */
function jumpToMark(p, kind) {
  ui.plan = p.key;
  let hit = null;
  for (const st of stagesOf(p.block || { steps: [] })) {
    for (const step of st.steps) {
      for (const f of step.files || []) {
        if (!hit && markEntries(p.marks[`${step.id}|${f.path}`], kind).length) hit = fileKey(p, step, f);
      }
    }
  }
  if (hit) ui.open.add(`${hit}|m|${kind}`);
  drawPlans();
  if (!hit) return;
  const row = [...main.querySelectorAll('.plan-doc [data-file-key]')].find((el) => el.getAttribute('data-file-key') === hit);
  if (!row) return;
  row.scrollIntoView({ block: 'center' });
  const btn = row.querySelector(`.mark-toggle[data-kind="${kind}"]`);
  if (btn) btn.focus({ preventScroll: true });
}

/** Open the plan with this id and bring one of its steps into view. */
function jumpTo(planId, stepId) {
  const target = (ui.state.plans || []).find((x) => x.block && x.block.plan_id === planId);
  if (!target) return;
  ui.plan = target.key;
  drawPlans();
  const el = main.querySelector(`.plan-doc [data-step="${CSS.escape(stepId)}"]`);
  if (el) { el.scrollIntoView({ block: 'start' }); el.focus({ preventScroll: true }); }
}
const stepLink = (planId, stepId) => h('button', { type: 'button', class: 'link', title: `Open ${planId.split('/').pop()} at step ${stepId}`, onclick: () => jumpTo(planId, stepId) }, stepId);

/** EX-OVERLAP entries grouped by plan: one line per plan, its steps as links. */
function byPlan(entries) {
  const groups = new Map();
  for (const o of entries) {
    if (!groups.has(o.plan_id)) groups.set(o.plan_id, { agent: o.agent, steps: [] });
    const g = groups.get(o.plan_id);
    if (!g.steps.includes(o.step)) g.steps.push(o.step);
  }
  return [...groups.entries()].map(([id, g]) => h('div', { class: 'src' }, h('span', { text: `${id.split('/').pop()} (${g.agent}): ` }),
    ...g.steps.flatMap((st, i) => (i ? [' ', stepLink(id, st)] : [stepLink(id, st)]))));
}

/** The lines under an opened mark, each pointing at where the trouble comes from. */
function markLines(p, kind, entries) {
  if (kind === 'overlap') return byPlan(entries);
  if (kind === 'conflict') {
    return entries.map((c) => h('div', { class: 'src' }, c.kind === 'editing'
      ? [`${c.agent} edited it ${ago(c.at)} `, h('button', { type: 'button', class: 'link', onclick: () => go('live') }, 'see Live')]
      : `uncommitted in ${c.worktree.split(/[\\/]/).pop()} (${c.branch})`));
  }
  return entries.map((o) => h('div', { class: 'src' }, stepLink(p.block.plan_id, o.step), ` (${o.agent}) ${intWords(o)}`));
}

/** A mark badge that opens and shuts its list of sources, remembered across redraws like a file row. */
function markToggle(key, kind, count, controls) {
  const open = ui.open.has(key);
  return h('button', { type: 'button', class: 'mark-toggle', 'data-kind': kind, 'aria-expanded': String(open), 'aria-controls': controls, title: open ? 'Hide where this comes from' : 'Show where this comes from',
    onclick: () => { if (open) ui.open.delete(key); else ui.open.add(key); drawPlans(); } },
  badge(kind, String(count)), h('span', { class: 'chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }));
}

function drawFile(p, rs, step, f) {
  const rf = rs.files[f.path] || (rs.files[f.path] = { verdict: null, comment: '' });
  const mark = p.marks[`${step.id}|${f.path}`];
  const key = fileKey(p, step, f);
  const open = ui.open.has(key);
  const id = `file-detail-${++domSeq}`;
  const toggle = h('button', { type: 'button', class: 'file-toggle', 'aria-expanded': String(open), 'aria-controls': id, title: 'Show what changes in this file' },
    h('span', { class: 'chev', 'aria-hidden': 'true', text: open ? '▾' : '▸' }),
    h('span', { class: 'path', text: f.path + (f.to ? ` → ${f.to}` : '') }), h('span', { class: 'action', text: f.action }));
  const fc = commentSlot(rf, p, `Comment on ${f.path}`, `${key}|c`);
  const marksId = `file-marks-${++domSeq}`;
  const kinds = MARK_KINDS.map((k) => [k, markEntries(mark, k)]).filter(([, e]) => e.length);
  const markButtons = kinds.map(([k, e]) => markToggle(`${key}|m|${k}`, k, e.length, marksId));
  const row = h('div', { class: 'file-row' },
    rf.verdict == null && rs.verdict === 'accept' ? badge('accept', 'WITH STEP') : verdictBadge(rf.verdict), toggle,
    ...markButtons,
    vote(rf.verdict, (v) => { rf.verdict = v; scheduleSave(p); drawPlans(); }, fc.pen));
  const shown = kinds.filter(([k]) => ui.open.has(`${key}|m|${k}`));
  if (shown.length) {
    row.append(h('div', { class: 'marks', id: marksId },
      shown.map(([k, e]) => h('div', { class: 'mark-group' }, badge(k), h('div', { class: 'srcs' }, markLines(p, k, e))))));
  }
  const panel = h('div', { class: 'file-detail', id, hidden: !open },
    f.change ? md(f.change) : h('p', { class: 'muted', text: 'No change text: this plan is format 1, which lists files only.' }),
    f.sketch ? codeBlock(f.sketch.code, f.sketch.lang) : null,
    rf.previous_comment ? h('div', { class: 'prev' }, `Last round (${rf.previous_verdict || 'note'}): ${rf.previous_comment}`) : null);
  // The whole row opens the file, not only the chevron; the buttons inside keep their own job.
  row.addEventListener('click', (e) => { if (!e.target.closest('button, a, textarea, input')) setOpen(key, wrap, panel, !ui.open.has(key)); });
  toggle.addEventListener('click', () => setOpen(key, wrap, panel, !ui.open.has(key)));
  const wrap = h('div', { class: `file v-${rf.verdict || 'pending'}`, role: 'listitem', 'data-file-key': key }, row, panel,
    h('div', { class: 'file-comment' }, fc.holder));
  return wrap;
}

/**
 * The watched repos, folded, each with a Stop watching button (snappy S7). Stopping asks first and says that nothing
 * on disk is deleted; `djinn-desk open --repo DIR` watches it again.
 */
function watchedRepos(s) {
  const box = h('details', { class: 'card' }, h('summary', { text: `Watched repos (${s.repos.length})` }));
  for (const r of s.repos) {
    box.append(h('div', { class: 'sub' }, h('span', { class: 'path', text: r }), ' ',
      h('button', { type: 'button', class: 'btn ghost', onclick: () => stopWatching(r) }, 'Stop watching')));
  }
  return box;
}

async function stopWatching(repo) {
  if (!confirm(`Stop watching ${repo}?\n\nIts plans and worktrees leave the Desk. Nothing on disk is deleted. djinn-desk open --repo ${repo} watches it again.`)) return;
  try { await api('POST', '/api/repos/remove', { path: repo }); } catch (e) { showFatal(e); return; }
  refresh();
}

function drawMatrix(s) {
  const open = s.plans.filter((p) => p.block && p.review.status !== 'done');
  const files = s.shared.map((x) => x.file);
  const t = h('table', { class: 'grid matrix' }, h('thead', {}, h('tr', {}, h('th', { text: 'Plan' }), files.map((f) => h('th', { class: 'mono', text: f })))));
  const body = h('tbody');
  for (const p of open) {
    body.append(h('tr', {}, h('td', { text: p.block.plan_id.split('/').pop() }), files.map((f) => {
      const steps = p.block.steps.filter((st) => (st.files || []).some((x) => x.path === f)).map((st) => st.id);
      return h('td', { class: 'cell' }, steps.length ? h('span', {}, '▲ ', steps.join(', ')) : h('span', { class: 'muted', text: '·' }));
    })));
  }
  t.append(body);
  return h('div', {}, h('h2', { text: 'Overlap matrix (▲ = this plan touches the shared file)' }), t);
}

/**
 * The whole-plan decision (2026-11-21): a big Approve button, and beside it "Don't do this plan", which opens a
 * box for what to change or why. Either one saves, mails the agent, and marks the plan. Word and shape, never color alone.
 */
function decisionBar(p, r) {
  const key = `${p.key}|reject`;
  const bar = h('div', { class: 'decision' });
  const approve = h('button', { class: 'btn decide yes', type: 'button', 'aria-pressed': String(r.status === 'approved'),
    onclick: () => decide(p, 'approve', '') }, '✓ Approve plan');
  const reject = h('button', { class: 'btn decide no', type: 'button', 'aria-pressed': String(r.status === 'rejected'), 'aria-expanded': String(ui.comments.has(key)) },
    "✕ Don't do this plan");
  const box = h('div', { class: 'reject-box', hidden: !ui.comments.has(key) });
  const ta = h('textarea', { class: 'comment', 'aria-label': 'What should change, or why not', placeholder: 'What should change, or why not? (saved as you type)', value: r.decision_reason_draft || r.decision_reason || '' });
  ta.addEventListener('input', () => { r.decision_reason_draft = ta.value; scheduleSave(p); });
  const send = h('button', { class: 'btn decide no', type: 'button', onclick: () => {
    if (!ta.value.trim()) { saveState.textContent = 'Say what to change or why first.'; ta.focus(); return; }
    decide(p, 'reject', ta.value);
  } }, "Send: don't do this plan");
  const cancel = h('button', { class: 'btn ghost', type: 'button', onclick: () => { ui.comments.delete(key); box.hidden = true; reject.setAttribute('aria-expanded', 'false'); } }, 'Cancel');
  box.append(ta, h('div', { class: 'toolbar' }, send, cancel));
  reject.addEventListener('click', () => { ui.comments.add(key); box.hidden = false; reject.setAttribute('aria-expanded', 'true'); ta.focus(); });
  if (r.status === 'approved') bar.append(h('div', { class: 'decided' }, badge('accept', 'PLAN'), ` Approved ${r.decided_at ? new Date(r.decided_at).toLocaleString() : ''}. The agent was told to start.`));
  if (r.status === 'rejected') bar.append(h('div', { class: 'decided' }, badge('deny', 'PLAN'), ` Not approved: ${r.decision_reason || ''}`));
  bar.append(h('div', { class: 'toolbar' }, approve, reject), box);
  return bar;
}
async function decide(p, decision, reason) {
  if (!(await flushDraft(p))) return;
  try {
    const r = await api('POST', '/api/review/decide', { key: p.key, decision, reason });
    saveState.textContent = r.sent ? (decision === 'approve' ? `Approved. Mailed ${p.block.mailbox}.` : `Not approved. Mailed ${p.block.mailbox}.`) : `Saved, but the mail failed: ${r.error}`;
    ui.comments.delete(`${p.key}|reject`);
    drafts.delete(p.key);
  } catch (e) { saveState.textContent = `Not sent: ${e.message}`; }
  refresh();
}
async function sendReview(p) {
  if (!(await flushDraft(p))) return;
  try {
    const r = await api('POST', '/api/review/send', { key: p.key });
    saveState.textContent = r.sent ? `Sent to mailbox ${p.block.mailbox}` : `Saved, but the mail failed: ${r.error}`;
    drafts.delete(p.key);
  } catch (e) { saveState.textContent = `Not sent: ${e.message}`; }
  refresh();
}
async function closePlan(p) {
  try { await api('POST', '/api/review/close', { key: p.key }); drafts.delete(p.key); } catch (e) { saveState.textContent = e.message; }
  refresh();
}
function ago(t) { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; }

/* ---------- live ---------- */
function drawLive() {
  const s = ui.state;
  clear(main).append(h('h1', { text: 'Live: who is editing what' }));
  const latest = new Map();
  for (const e of s.activity) latest.set(e.file, e);
  const rows = [...latest.values()].sort((a, b) => b.t - a.t);
  if (!rows.length) { main.append(h('div', { class: 'card', text: 'No edits recorded yet. Edits made by Claude in any session show here as they happen.' })); return; }
  const tb = h('tbody');
  for (const e of rows.slice(0, 200)) {
    const now = Date.now() - e.t < s.config.editingNowMs;   // the page's clock: a 304 keeps an older state.now (snappy S4)
    tb.append(h('tr', {}, h('td', {}, badge(now ? 'editing' : 'edited')), h('td', { class: 'mono', text: e.rel || e.file }),
      h('td', { text: e.worktree ? e.worktree.split(/[\\/]/).pop() : '' }), h('td', { text: e.agent }), h('td', { text: e.tool }), h('td', { text: ago(e.t) })));
  }
  main.append(h('table', { class: 'grid' }, h('thead', {}, h('tr', {}, ['State', 'File', 'Worktree', 'Agent', 'Tool', 'When'].map((x) => h('th', { text: x })))), tb));
}

/* ---------- work ---------- */
function drawWork() { workView.draw(main); }
function drawReview() {
  // A live update never redraws under someone typing the backlog note.
  const typing = document.activeElement && main.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
  if (!typing) reviewView.draw(main, ui.state.lanes);
}

function drawTeam() { teamView.draw(main); }

/* ---------- mailbox ---------- */
// The compose fields now on screen. Every live event redraws this tab, so the next draw carries over what is typed
// in them: the message, an edited To, and the focus and caret (P2 MEDIUM-8). Plans and Review guard the same way.
let mailForm = null;
async function drawMail() {
  const active = document.activeElement;
  const keep = mailForm && { to: captureField(mailForm.to, active), text: captureField(mailForm.text, active), toEdited: mailForm.toEdited };
  clear(main).append(h('h1', { text: 'Mailbox' }));
  const m = ui.mail;
  if (!m) { main.append(h('div', { class: 'error-box', text: 'The mailbox could not be read. Run djinn-desk doctor.' })); return; }
  if (!ui.inbox && m.inboxes.length) ui.inbox = m.inboxes[0].name;
  const list = h('div', { class: 'list' });
  for (const b of m.inboxes) {
    list.append(h('button', { type: 'button', 'aria-current': String(b.name === ui.inbox), onclick: () => { ui.inbox = b.name; drawMail(); } },
      h('div', { text: b.name }), h('span', { class: 'sub' }, badge(b.listening ? 'live' : 'offline'), ` ${b.unread} unread, ${b.read} read`)));
  }
  const box = m.inboxes.find((b) => b.name === ui.inbox);
  const right = h('div', {});
  if (box) {
    right.append(h('h2', { text: `To ${box.name}` }));
    if (box.status) right.append(h('div', { class: 'card' }, h('pre', { class: 'mono', text: box.status })));
    for (const msg of [...box.messages].reverse()) {
      right.append(h('div', { class: 'msg' }, h('div', {}, badge(msg.state === 'unread' ? 'unread' : 'read'), ` ${msg.header}`), h('pre', { text: msg.body })));
    }
  }
  const to = h('input', { 'aria-label': 'To mailbox', placeholder: 'to (mailbox name)', value: ui.inbox || '' });
  const text = h('textarea', { class: 'comment', 'aria-label': 'Message', placeholder: 'Message' });
  // An untouched To follows the chosen inbox; once typed in, it keeps what was typed.
  const form = { to, text, toEdited: !!(keep && keep.toEdited) };
  to.addEventListener('input', () => { form.toEdited = true; });
  right.append(h('h2', { text: 'Send' }), h('div', { class: 'compose' }, to, text, h('div', {}, h('button', { class: 'btn primary', type: 'button', onclick: async () => {
    try { await api('POST', '/api/mail', { to: to.value.trim(), text: text.value }); text.value = ''; saveState.textContent = `Sent to ${to.value.trim()}`; } catch (e) { saveState.textContent = `Not sent: ${e.message}`; }
    refresh();
  } }, '➤ Send'))));
  main.append(h('p', { class: 'muted', text: `Mailbox folder: ${m.root}` }), h('div', { class: 'split' }, h('div', {}, h('h2', { text: 'Inboxes' }), m.inboxes.length ? list : h('p', { class: 'muted', text: 'No inboxes yet.' })), right));
  if (keep) {
    restoreField(text, keep.text);
    restoreField(to, form.toEdited ? keep.to : { ...keep.to, value: to.value });
  }
  mailForm = form;
}

/* ---------- docs and conventions ---------- */
/**
 * Render a doc's HTML into a shadow root (its own styles stay inside, the Desk's stay out), with scripts, frames and
 * inline handlers stripped, .md links opening in the Desk, and a Copy button on every block and every heading
 * (2026-11-21 ask: "always be able to copy blocks"). Copies carry text/html and text/plain (tables as TSV).
 * @complexity O(N) for N elements in the doc
 */
function showDoc(host, html, docPath) {
  const dom = new DOMParser().parseFromString(linkDocs(html, docPath), 'text/html');
  for (const el of dom.querySelectorAll('script, iframe, object, embed')) el.remove();
  for (const el of dom.querySelectorAll('*')) {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name) || (/^(href|src)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) el.removeAttribute(a.name);
    }
  }
  const root = host.shadowRoot || host.attachShadow({ mode: 'open' });
  root.replaceChildren();
  // The renderer styles body and :root; inside a shadow root those become the doc's own box and the host.
  for (const st of dom.querySelectorAll('style')) {
    root.append(h('style', { text: st.textContent.replace(/(^|[\s,}])html(?=[\s,{.:#[])/g, '$1:host').replace(/:root\b/g, ':host').replace(/(^|[\s,}])body(?=[\s,{.:#[])/g, '$1.doc-body') }));
  }
  root.append(h('style', { text: COPY_CSS }));
  const body = h('div', { class: 'doc-body' });
  for (const n of [...dom.body.childNodes]) body.append(document.importNode(n, true));
  root.append(body);
  for (const a of root.querySelectorAll('a[target="_top"]')) {
    a.addEventListener('click', (e) => { e.preventDefault(); location.hash = a.getAttribute('href').split('#')[1]; });
  }
  addCopyButtons(body);
}
/** Copy button styles: always present (faint until hover or focus; fully shown on touch screens), word plus symbol. */
const COPY_CSS = `
.copy-wrap { position: relative; }
.copy-btn { position: absolute; top: 2px; right: 2px; font: 600 12px/1 system-ui, sans-serif; padding: 4px 7px;
  border: 1px solid #8a8f98; border-radius: 6px; background: rgba(255,255,255,.94); color: #1d2430; cursor: pointer;
  opacity: .5; transition: opacity .12s; z-index: 2; white-space: nowrap; }
.copy-wrap:hover > .copy-btn, .copy-btn:focus-visible { opacity: 1; }
.copy-btn:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
.copy-btn.done { opacity: 1; border-style: double; border-width: 3px; }
@media (hover: none) { .copy-btn { opacity: 1; } }
@media (prefers-color-scheme: dark) { .copy-btn { background: rgba(30,34,42,.94); color: #e8ecf2; border-color: #6b7280; } }
h1.copy-wrap, h2.copy-wrap, h3.copy-wrap, h4.copy-wrap { padding-right: 8.5em; }
p.copy-wrap, li.copy-wrap, blockquote.copy-wrap { padding-right: 4.8em; }
div.copy-wrap { padding-top: 26px; }
div.copy-wrap > .copy-btn { top: 0; }
.copy-btn svg { vertical-align: -2px; }
@media print { .copy-btn { display: none; } }
`;
function tableTsv(t) {
  return [...t.rows].map((r) => [...r.cells].map((c) => (c.innerText || c.textContent).replace(/\s+/g, ' ').trim()).join('\t')).join('\n');
}
function stripButtons(n) { const c = n.cloneNode(true); for (const b of c.querySelectorAll('.copy-btn')) b.remove(); return c; }
async function copyNodes(nodes, btn) {
  const clean = nodes.map(stripButtons);
  const plain = clean.map((c) => c.tagName === 'TABLE' ? tableTsv(c) : (c.querySelector && c.querySelector('table') && c.children.length === 1 ? tableTsv(c.querySelector('table')) : (c.innerText || c.textContent || '').trim())).join('\n\n');
  const holder = document.createElement('div'); for (const c of clean) holder.append(c);
  const htmlText = new XMLSerializer().serializeToString(holder); // serialize our own clean clone; nothing is written into the page
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([htmlText], { type: 'text/html' }), 'text/plain': new Blob([plain], { type: 'text/plain' }) })]);
  } catch { await navigator.clipboard.writeText(plain); }
  const lab = btn.querySelector('.copy-label'); const was = lab.textContent;
  lab.textContent = ' ✓ Copied'; btn.classList.add('done');
  setTimeout(() => { lab.textContent = was; btn.classList.remove('done'); }, 1500);
}
/** Two overlapping squares, drawn (no font glyph, which some fonts lack). */
function copyIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('width', '12'); svg.setAttribute('height', '12'); svg.setAttribute('aria-hidden', 'true');
  for (const [x, y] of [[1, 4], [5, 1]]) {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', String(x)); r.setAttribute('y', String(y)); r.setAttribute('width', '10'); r.setAttribute('height', '11');
    r.setAttribute('rx', '1.5'); r.setAttribute('fill', 'none'); r.setAttribute('stroke', 'currentColor'); r.setAttribute('stroke-width', '1.6');
    svg.append(r);
  }
  return svg;
}
function copyButton(label, title, getNodes) {
  const b = h('button', { type: 'button', class: 'copy-btn', title, 'aria-label': title,
    onclick: (e) => { e.stopPropagation(); copyNodes(getNodes(), e.currentTarget); } }, copyIcon(), h('span', { class: 'copy-label', text: ` ${label}` }));
  return b;
}
function addCopyButtons(body) {
  // Blocks: paragraphs, top-level list items, quotes; code and tables get a wrapper so the button can sit on them.
  for (const el of body.querySelectorAll('p, blockquote, li')) {
    if (el.closest('table, nav, .toc, [role="navigation"]') || (el.parentElement && el.parentElement.closest('li, blockquote'))) continue;
    if (el.tagName === 'LI' && el.children.length === 1 && el.children[0].tagName === 'A' && el.textContent.trim() === el.children[0].textContent.trim()) continue; // a bare link item
    el.classList.add('copy-wrap'); el.append(copyButton('Copy', 'Copy this block', () => [el]));
  }
  for (const el of body.querySelectorAll('pre, table')) {
    const wrap = h('div', { class: 'copy-wrap' }); el.replaceWith(wrap); wrap.append(el);
    wrap.append(copyButton('Copy', el.tagName === 'TABLE' ? 'Copy this table (pastes as rows and columns)' : 'Copy this code', () => [el]));
  }
  // Headings copy their whole section: up to the next heading of the same or a higher level.
  for (const hd of body.querySelectorAll('h1, h2, h3, h4')) {
    if (hd.closest('nav, .toc, [role="navigation"]')) continue;
    const level = Number(hd.tagName[1]);
    hd.classList.add('copy-wrap');
    hd.append(copyButton('Copy section', 'Copy this whole section', () => {
      const out = [hd]; let n = hd.nextElementSibling;
      while (n && !(/^H[1-6]$/.test(n.tagName) && Number(n.tagName[1]) <= level)) { out.push(n); n = n.nextElementSibling; }
      return out;
    }));
  }
}

/**
 * Links in a rendered doc that point at another .md file become Desk links (#token=..&doc=<absolute path>, target
 * _top), so an index page can open its reports. Other links are left alone. Parsed with DOMParser, no innerHTML.
 */
function linkDocs(html, docPath) {
  const dom = new DOMParser().parseFromString(html, 'text/html');
  const dir = docPath.replace(/[\\/][^\\/]*$/, '');
  for (const a of dom.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (!href || /^[a-z]+:/i.test(href) || href.startsWith('#') || !/\.md(#.*)?$/i.test(href)) continue;
    const parts = (href.startsWith('/') ? href : `${dir}/${href}`).replace(/#.*$/, '').split('/');
    const out = [];
    for (const seg of parts) { if (seg === '..') out.pop(); else if (seg !== '.' && seg !== '') out.push(seg); }
    a.setAttribute('href', `${location.pathname}#token=${encodeURIComponent(token)}&doc=${encodeURIComponent('/' + out.join('/'))}`);
    a.setAttribute('target', '_top');
  }
  return '<!doctype html>' + dom.documentElement.outerHTML;
}
// A Desk link (#...&doc=) opened from inside a doc, or typed in: show that doc.
window.addEventListener('hashchange', () => {
  const d = new URLSearchParams(location.hash.slice(1)).get('doc');
  if (d && d !== ui.doc) { ui.doc = d; ui.panel = 'docs'; draw(); }
});

async function drawDocs(kind) {
  clear(main).append(h('h1', { text: kind === 'docs' ? 'Docs' : 'Conventions' }));
  // The open doc renders first; the file list (every .md in every watched worktree, slow on big repos) fills in after.
  const list = h('div', { class: 'list' }, h('p', { class: 'muted', text: 'Loading the file list...' }));
  const frame = h('div', { class: 'doc-host', role: 'document', 'aria-label': 'Rendered document' });
  const right = h('div', {}, ui.doc ? frame : h('div', { class: 'card', text: 'Pick a file on the left. Every block has a Copy button; every heading copies its whole section.' }));
  main.append(h('div', { class: 'split' }, h('div', {}, list), right));
  const shown = ui.doc;
  if (ui.doc) {
    api('GET', `/api/render?file=${encodeURIComponent(ui.doc)}`)
      .then((r) => { if (ui.doc === shown) showDoc(frame, r.html, shown); })
      .catch((e) => right.replaceChildren(h('div', { class: 'error-box', text: e.message })));
  }
  let data;
  try { data = await api('GET', kind === 'docs' ? '/api/docs' : '/api/conventions'); } catch (e) { list.replaceChildren(h('div', { class: 'error-box', text: e.message })); return; }
  if (ui.doc !== shown || !main.contains(list)) return; // the user moved on while the list loaded
  list.replaceChildren();
  for (const g of data.groups) {
    list.append(h('h2', { text: g.title }));
    for (const f of g.files) {
      list.append(h('button', { type: 'button', 'aria-current': String(ui.doc === f.file), onclick: () => { ui.doc = f.file; drawDocs(kind); } }, h('span', { class: 'mono', text: f.rel })));
    }
  }
}

/* ---------- usage ---------- */
async function drawUsage(refreshNow = false) {
  clear(main).append(h('h1', { text: 'Usage' }), h('div', { class: 'toolbar' },
    h('button', { class: 'btn', type: 'button', onclick: () => drawUsage(true) }, 'Collect again'),
    h('span', { class: 'muted', text: 'Estimates at public list price, from this machine\'s transcripts. Nothing leaves the machine.' })));
  const frame = h('iframe', { class: 'doc', sandbox: '', title: 'Usage dashboard' });
  main.append(frame);
  try { const r = await api('GET', `/api/usage${refreshNow ? '?refresh=1' : ''}`); frame.srcdoc = r.html; } catch (e) { frame.replaceWith(h('div', { class: 'error-box', text: e.message })); }
}

/* ---------- live updates ---------- */
async function stream() {
  for (;;) {
    try {
      const res = await fetch('/api/events', { headers: { 'X-Desk-Token': token } });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = dec.decode(value);
        if (!chunk.includes('data:')) continue;
        // A card arrived or was sent: the Cards tab reloads its queue (keeping a note being typed); elsewhere only the count.
        if (chunk.includes('"kind":"cards"')) { if (ui.panel === 'cards') cardsView.load(); else cardsView.count(); }
        if (['plans', 'live', 'mail', 'review'].includes(ui.panel)) refresh();
      }
    } catch { /* server gone; retry */ }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

refresh().then(() => { if (ui.panel === 'mail') drawMail(); });
stream();
