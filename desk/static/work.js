/**
 * The Work tab: one row per task (and per session that ran no task) from the work log,
 * with who, repo, plan step, start, stop, active and wall time, reads, tokens and estimated
 * cost; then reads by task kind (S11).
 * Filters by person, repo and date; Download CSV exports exactly the rows shown. Reload
 * fetches again; the page says the time its numbers are as of.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: blind reviewed once (Opus, 2026-11-22), findings fixed; driven by qa/bot/work-screens.mjs (Playwright, Chromium) on Linux
 *
 * Every state is a word and a drawn shape (SVG, so no font can drop it): OPEN hollow
 * circle, DONE filled circle, NO STOP octagon, PARKED two bars. Color only reinforces.
 *
 * @interacts  GET /api/work with the page token; builds DOM under the main element it is
 *             given; saves one file on Download CSV, built from the rows on screen.
 * @deps       ./dom.js, ./work-csv.js; Blob and URL in the browser.
 * @complexity a draw is O(R), R rows shown (a person's month is a few hundred).
 * @alloc      the filter values, held in the view's closure for the page's life; the drawn
 *             response, held by the buttons until the next draw; one object URL per download,
 *             revoked once the click is dispatched.
 */
import { h, clear } from './dom.js';
import { workCsv } from './work-csv.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MS_PER_MIN = 60000;
const MIN_PER_HOUR = 60;
const THOUSAND = 1000;
const MILLION = 1000000;
const COST_DECIMALS = 2;
const SHAPES = {
  open: [['circle', { cx: 8, cy: 8, r: 5.5, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }]],
  done: [['circle', { cx: 8, cy: 8, r: 6.5, fill: 'currentColor' }]],
  no_stop: [['polygon', { points: '5.2,0.5 10.8,0.5 15.5,5.2 15.5,10.8 10.8,15.5 5.2,15.5 0.5,10.8 0.5,5.2', fill: 'currentColor' }],
    ['rect', { x: 3.5, y: 6.75, width: 9, height: 2.5, class: 'cut' }]],
  parked: [['rect', { x: 3, y: 2, width: 3.5, height: 12, fill: 'currentColor' }], ['rect', { x: 9.5, y: 2, width: 3.5, height: 12, fill: 'currentColor' }]],
};

function shape(state) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'shape');
  for (const [tag, attrs] of SHAPES[state] || []) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return svg;
}

function stateBadge(state, states) {
  const word = (states[state] || {}).word || String(state).toUpperCase();
  return h('span', { class: `badge w-${state}`, title: word }, shape(state), ` ${word}`);
}

function duration(ms) {
  const min = Math.round(ms / MS_PER_MIN);
  if (ms > 0 && min === 0) return 'under 1 min';
  if (min < MIN_PER_HOUR) return `${min} min`;
  return `${Math.floor(min / MIN_PER_HOUR)} h ${String(min % MIN_PER_HOUR).padStart(2, '0')} min`;
}
function tokens(n) { return n < THOUSAND ? String(n) : n < MILLION ? `${(n / THOUSAND).toFixed(1)}k` : `${(n / MILLION).toFixed(1)}M`; }
function cost(usd, unpriced) { return `$${usd.toFixed(COST_DECIMALS)}${unpriced ? ` + ${unpriced} unpriced` : ''}`; }
function when(iso) { return iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : ''; }
/** A yyyy-mm-dd input value as local midnight, epoch ms; `nextDay` gives the midnight after it (the range end). */
function dayMs(value, nextDay = false) {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y, m - 1, d + (nextDay ? 1 : 0)).getTime();
}

/**
 * The Work view. `api(method, url)` is the page's JSON caller (it carries the page token).
 * Returns { draw(main) }. Filters live here, so they survive moving to another tab and back.
 */
export function createWorkView({ api }) {
  const filters = { person: '', repo: '', from: '', to: '' };
  let seq = 0;

  function query() {
    const q = new URLSearchParams();
    if (filters.person) q.set('person', filters.person);
    if (filters.repo) q.set('repo', filters.repo);
    if (filters.from) q.set('from', String(dayMs(filters.from)));
    if (filters.to) q.set('to', String(dayMs(filters.to, true)));
    const s = q.toString();
    return s ? `?${s}` : '';
  }

  /** Download CSV: built from the rows on screen, so the file is exactly what is shown. */
  function download(data, status) {
    const url = URL.createObjectURL(new Blob([workCsv(data.rows, data.states, data.charsPerToken)], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', { href: url, download: `work-${new Date(data.at).toISOString().slice(0, 10)}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    status.textContent = `CSV saved: the ${data.rows.length} row(s) shown, with the token breakdown.`;
  }

  function select(label, key, values, allLabel, main) {
    return h('label', { class: 'field' }, h('span', { text: label }),
      h('select', { 'aria-label': label, onchange: (e) => { filters[key] = e.target.value; draw(main); } },
        h('option', { value: '', text: allLabel }),
        values.map((v) => h('option', { value: v, text: v, selected: filters[key] === v }))));
  }
  function dateInput(label, key, main) {
    return h('label', { class: 'field' }, h('span', { text: label }),
      h('input', { type: 'date', 'aria-label': label, value: filters[key], onchange: (e) => { filters[key] = e.target.value; draw(main); } }));
  }

  async function draw(main) {
    const mine = ++seq;
    let data;
    try { data = await api('GET', `/api/work${query()}`); } catch (e) {
      if (mine === seq) clear(main).append(h('h1', { text: 'Work' }), h('div', { class: 'error-box', text: e.message }));
      return;
    }
    if (mine !== seq) return; // a newer filter change is already drawing
    const status = h('span', { class: 'muted', 'aria-live': 'polite' });
    clear(main).append(
      h('h1', { text: 'Work: who worked on what, and for how long' }),
      h('div', { class: 'toolbar work-filters' },
        select('Person', 'person', data.people, 'All people', main),
        select('Repo', 'repo', data.repos, 'All repos', main),
        dateInput('From', 'from', main), dateInput('To', 'to', main),
        h('button', { class: 'btn', type: 'button', onclick: () => download(data, status) }, '⤓ Download CSV'),
        h('button', { class: 'btn', type: 'button', onclick: () => draw(main) }, '↻ Reload'), status),
      h('p', { class: 'muted', text: `As of ${when(new Date(data.at).toISOString())}. Active time leaves out every gap over ${data.idleGapMin} minutes between calls; wall time does not. When tasks overlap in one session, each minute and call goes to the task started last, so rows add up. Cost is public list price, an estimate. Times are this browser's local time.` }));
    if (!data.total) {
      main.append(h('div', { class: 'card' }, h('p', { text: 'No work logged yet.' }),
        h('p', { class: 'muted', text: 'Sessions log themselves through the Desk plugin hooks. A worker marks a task with djinn-desk work start <task-id> before its first edit and djinn-desk work done <task-id> when it reports done.' })));
      return;
    }
    const rows = data.rows;
    const sum = (f) => rows.reduce((a, r) => a + f(r), 0);
    main.append(h('div', { class: 'card work-summary' },
      h('strong', { text: `${rows.length} row(s)` }), rows.length !== data.total ? ` of ${data.total}` : '',
      `. Active ${duration(sum((r) => r.activeMs))}. Wall ${duration(sum((r) => r.wallMs))}. `,
      `${tokens(sum((r) => r.tokens.output))} output tokens. Est. ${cost(sum((r) => r.costUsd), sum((r) => r.unpricedCalls))}.`));
    if (!rows.length) { main.append(h('div', { class: 'card', text: 'No rows match these filters.' })); return; }
    const head = ['State', 'Task or session', 'Who', 'Repo', 'Start', 'Stop', 'Active (wall)', 'Reads', 'Tokens out', 'Est. cost'];
    const tb = h('tbody');
    for (const r of rows) {
      tb.append(h('tr', {},
        h('td', {}, stateBadge(r.state, data.states)),
        h('td', { class: 'task' }, r.kind === 'task'
          ? [h('span', { class: 'mono', text: r.id }), r.step ? h('span', { class: 'sub', title: r.plan || null, text: `step ${r.step}` }) : '',
            r.overlapped ? h('span', { class: 'sub', text: `⇉ shared with another task; open ${duration(r.openMs)}` }) : '']
          : [h('span', { class: 'mono', text: `session ${r.id.slice(0, 8)}` }), h('span', { class: 'sub', text: r.outside ? 'time outside its tasks' : 'no task marked' })]),
        h('td', {}, h('span', { text: r.user || 'unknown person' }), h('span', { class: 'sub', text: r.who || 'no agent name' })), h('td', { text: r.repo || '' }),
        h('td', { class: 'time', text: when(r.start) }), h('td', { class: 'time', text: r.stop ? when(r.stop) : 'running' }),
        h('td', { class: 'num' }, duration(r.activeMs), h('span', { class: 'sub', text: `of ${duration(r.wallMs)} wall` })),
        h('td', { class: 'reads' }, readsCell(r.reads)),
        h('td', { class: 'num', text: tokens(r.tokens.output) }), h('td', { class: 'num' }, cost(r.costUsd, 0), r.unpricedCalls ? h('span', { class: 'sub', text: `${r.unpricedCalls} call(s) unpriced` }) : '')));
    }
    main.append(h('div', { class: 'table-scroll' }, h('table', { class: 'grid work' }, h('thead', {}, h('tr', {}, head.map((x) => h('th', { text: x })))), tb)));
    if (data.kinds.length) main.append(...kindsTable(data.kinds, data.charsPerToken));
  }

  return { draw };
}

/** The Reads cell: counts in words, and a disclosure with the top files (paths only) and how often each was read. */
function readsCell(rd) {
  if (!rd.count) return h('span', { class: 'muted', text: 'none' });
  return h('details', {},
    h('summary', {}, `${rd.count} read(s), ${rd.files} file(s)`),
    h('span', { class: 'sub', text: `${rd.repeats} repeat(s), about ${tokens(rd.approxTokens)} tokens of text${rd.nonText ? `; ${rd.nonText} image or PDF read(s), not in that count` : ''}` }),
    rd.top.length ? h('ol', { class: 'topfiles' }, rd.top.map(([f, n]) => h('li', {}, h('span', { class: 'mono', text: f }), ` ×${n}`))) : '');
}

/** By task kind: averages over the task rows shown, and the files read in the most tasks of each kind. */
function kindsTable(kinds, charsPerToken) {
  const round = (x) => (Math.round(x * 10) / 10).toString();
  const tb = h('tbody');
  for (const k of kinds) {
    tb.append(h('tr', {},
      h('td', { class: 'mono', text: k.kind }), h('td', { class: 'num', text: String(k.tasks) }),
      h('td', { class: 'num', text: round(k.avgReads) }), h('td', { class: 'num', text: round(k.avgFiles) }), h('td', { class: 'num', text: tokens(Math.round(k.avgApproxTokens)) }),
      h('td', {}, k.common.length ? h('ol', { class: 'topfiles' }, k.common.map((c) => h('li', {}, h('span', { class: 'mono', text: c.path }), ` read in ${c.tasks} of ${k.tasks} task(s) (${Math.round(c.share * 100)}%)`))) : 'none')));
  }
  return [h('h2', { text: 'Reads by task kind' }),
    h('p', { class: 'muted', text: `A kind is the plan id, else the task id before its last ":" or "/". Tokens read are approximate: result characters / ${charsPerToken}. Paths only; no file contents are kept.` }),
    h('div', { class: 'table-scroll' }, h('table', { class: 'grid kinds' }, h('thead', {}, h('tr', {}, ['Kind', 'Tasks', 'Avg reads', 'Avg files', 'Avg tokens read', 'Files read in the most tasks'].map((x) => h('th', { text: x })))), tb))];
}
