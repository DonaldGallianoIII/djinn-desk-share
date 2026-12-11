/**
 * The Team tab: every person's published report from the shared team_folder, added up for
 * leadership. Biggest numbers first: headline totals, then people by active hours, then
 * each person's weeks, review coverage per repo, and reads per task kind across the team.
 * Two CSV downloads (hours by person and week; review coverage), built from what is shown.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed; driven by qa/bot/team-screens.mjs (Playwright, Chromium) on Linux
 *
 * Bars carry their number as text beside them; coverage bars use the Review tab's hatched
 * segments and a worded legend, so nothing is read from color alone.
 *
 * @interacts  GET /api/team with the page token; builds DOM under the main element it is
 *             given; saves one file per CSV download.
 * @deps       ./dom.js, ./team-csv.js; Blob and URL in the browser.
 * @complexity a draw is O(P + W + C + K): people, person-weeks, repos, task kinds.
 * @alloc      the drawn response, held by the buttons until the next draw; one object URL
 *             per download, revoked once the click is dispatched.
 */
import { h, clear } from './dom.js';
import { teamWeeksCsv, teamCoverageCsv } from './team-csv.js';

const MS_PER_HOUR = 3600000;
const THOUSAND = 1000;
const MILLION = 1000000;
const PERCENT = 100;
const HOUR_DECIMALS = 1;
const COST_DECIMALS = 2;
const COMMIT_SHORT = 7;
const AVG_DECIMALS = 1;   // averages in the kinds table
const TOKEN_DECIMALS = 1;
const BAR_MIN_PCT = 1;   // a non-zero value always shows a sliver of bar
const ORDER = ['reviewed', 'changed', 'not_reviewed'];

const hours = (ms) => `${(ms / MS_PER_HOUR).toFixed(HOUR_DECIMALS)} h`;
const money = (usd) => `$${usd.toFixed(COST_DECIMALS)}`;
function tokens(n) { return n < THOUSAND ? String(n) : n < MILLION ? `${(n / THOUSAND).toFixed(TOKEN_DECIMALS)}k` : `${(n / MILLION).toFixed(TOKEN_DECIMALS)}M`; }
function when(iso) { return iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : ''; }
function round1(x) { return String(Number(x.toFixed(AVG_DECIMALS))); }

/** A bar whose length is the value against the column's largest, with the value written beside it. */
function valueBar(value, max, label) {
  const pct = max > 0 ? Math.max(value > 0 ? BAR_MIN_PCT : 0, (value / max) * PERCENT) : 0;
  return h('span', { class: 'tbar-wrap' }, h('span', { class: 'tbar', 'aria-hidden': 'true' }, h('span', { class: 'tbar-fill', style: `width:${pct}%` })), h('span', { class: 'tbar-num', text: label }));
}

/** Review coverage: the Review tab's hatched three-part bar plus a legend in words with counts. */
function coverageBar(c, states) {
  const total = c.files || 1;
  const word = (k) => (states[k] || { word: k }).word.toLowerCase();
  const shape = (k) => (states[k] || { shape: '' }).shape;
  return h('div', { class: 'rbar-wrap' },
    h('div', { class: 'rbar', role: 'img', 'aria-label': ORDER.map((k) => `${c[k]} ${word(k)}`).join(', ') },
      ORDER.filter((k) => c[k]).map((k) => h('span', { class: `rseg r-${k}`, style: `width:${(c[k] / total) * PERCENT}%` }))),
    h('span', { class: 'rlegend' }, ORDER.map((k) => h('span', { class: `rkey r-${k}` }, h('span', { class: 'swatch', 'aria-hidden': 'true' }), `${shape(k)} ${c[k]} ${word(k)}`))));
}

function table(cls, head, body) {
  return h('div', { class: 'table-scroll' }, h('table', { class: `grid team ${cls}` }, h('thead', {}, h('tr', {}, head.map((x) => h('th', { text: x })))), h('tbody', {}, body)));
}

/** The Team view. `api(method, url)` is the page's JSON caller. Returns { draw(main) }. */
export function createTeamView({ api }) {
  let seq = 0;

  function save(text, name, status, what) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    status.textContent = `CSV saved: ${what}.`;
  }

  async function draw(main) {
    const mine = ++seq;
    let d;
    try { d = await api('GET', '/api/team'); } catch (e) {
      if (mine === seq) clear(main).append(h('h1', { text: 'Team' }), h('div', { class: 'error-box', text: e.message }));
      return;
    }
    if (mine !== seq) return;
    const title = h('h1', { text: 'Team: hours, tokens, tasks and review coverage' });
    if (!d.folder) {
      clear(main).append(title, h('div', { class: 'card' },
        h('p', { text: 'No team folder is set, so there are no reports to add up.' }),
        h('p', { class: 'muted', text: 'Pick a shared folder everyone can write (a shared drive). Run the installer again and give it when asked, or add "team_folder": "<folder>" to config.json in the Desk home folder. Then each person runs: djinn-desk report --publish' })));
      return;
    }
    const day = new Date(d.at).toISOString().slice(0, 10);
    const status = h('span', { class: 'muted', 'aria-live': 'polite' });
    const bar = h('div', { class: 'toolbar' },
      d.weeks && d.weeks.length ? h('button', { class: 'btn', type: 'button', onclick: () => save(teamWeeksCsv(d.weeks), `team-hours-${day}.csv`, status, `${d.weeks.length} person-week row(s)`) }, '⤓ Download hours CSV') : '',
      d.coverage && d.coverage.length ? h('button', { class: 'btn', type: 'button', onclick: () => save(teamCoverageCsv(d.coverage), `team-review-coverage-${day}.csv`, status, `${d.coverage.length} repo(s)`) }, '⤓ Download coverage CSV') : '',
      h('button', { class: 'btn', type: 'button', onclick: () => draw(main) }, '↻ Reload'), status);
    clear(main).append(title, bar);
    if (d.error) { main.append(h('div', { class: 'error-box', text: `${d.folder}: ${d.error}` })); return; }
    main.append(h('p', { class: 'muted', text: `As of ${when(new Date(d.at).toISOString())}. ${d.totals.reports} report(s) from ${d.folder}. Where reports overlap, the newest copy of each task counts once. A task counts in the week it started; weeks start Monday (UTC). Active time leaves out idle gaps; cost is public list price, an estimate.` }));
    if (!d.totals.reports) {
      main.append(h('div', { class: 'card' }, h('p', { text: 'No reports in the team folder yet.' }), h('p', { class: 'muted', text: 'Each person runs djinn-desk report --publish (weekly is enough). The file lands here as <person>-<machine>-<date>.json.' })));
      main.append(...skippedCard(d.skipped));
      return;
    }
    const t = d.totals;
    const kpi = (label, value, sub) => h('div', { class: 'kpi' }, h('span', { class: 'kpi-label', text: label }), h('span', { class: 'kpi-value', text: value }), sub ? h('span', { class: 'kpi-sub', text: sub }) : '');
    main.append(h('div', { class: 'kpis' },
      kpi('Active hours', hours(t.activeMs), `${hours(t.wallMs)} wall`),
      kpi('Est. cost', money(t.costUsd), t.unpricedCalls ? `plus ${t.unpricedCalls} unpriced call(s)` : 'list price'),
      kpi('Output tokens', tokens(t.tokens.output), `${tokens(t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite)} input incl. cache`),
      kpi('Tasks done', String(t.tasksDone), `of ${t.tasks} task(s)`),
      kpi('People', String(t.people), `${t.machines} machine(s)`)));

    const maxH = Math.max(...d.people.map((p) => p.activeMs), 0);
    const maxC = Math.max(...d.people.map((p) => p.costUsd), 0);
    main.append(h('h2', { text: 'By person, most active hours first' }), table('people',
      ['Person', 'Active hours', 'Est. cost', 'Tasks done', 'Output tokens', 'Wall hours', 'Weeks', 'Machines'],
      d.people.map((p) => h('tr', {},
        h('td', { text: p.person }), h('td', {}, valueBar(p.activeMs, maxH, hours(p.activeMs))),
        h('td', {}, valueBar(p.costUsd, maxC, money(p.costUsd)), p.unpricedCalls ? h('span', { class: 'sub', text: `${p.unpricedCalls} call(s) unpriced` }) : ''),
        h('td', { class: 'num', text: `${p.tasksDone} of ${p.tasks}` }), h('td', { class: 'num', text: tokens(p.tokens.output) }),
        h('td', { class: 'num', text: hours(p.wallMs) }), h('td', { class: 'num', text: String(p.weeks) }), h('td', { text: p.machines.join(', ') })))));

    const maxW = Math.max(...d.weeks.map((w) => w.activeMs), 0);
    main.append(h('h2', { text: 'By person and week, newest week first' }), table('weeks',
      ['Week of', 'Person', 'Active hours', 'Tasks done', 'Output tokens', 'Est. cost'],
      d.weeks.map((w) => h('tr', {},
        h('td', { class: 'time', text: w.week }), h('td', { text: w.person }), h('td', {}, valueBar(w.activeMs, maxW, hours(w.activeMs))),
        h('td', { class: 'num', text: `${w.tasksDone} of ${w.tasks}` }), h('td', { class: 'num', text: tokens(w.tokens.output) }), h('td', { class: 'num', text: money(w.costUsd) })))));

    main.append(h('h2', { text: 'Human review coverage by repo, biggest repo first' }));
    if (!d.coverage.length) main.append(h('div', { class: 'card muted', text: 'No report carries review coverage yet. A report covers the repos its Desk watches.' }));
    else {
      main.append(h('p', { class: 'muted', text: 'Each repo shows the newest report that covers it: the review ledger at that person\'s commit.' }), table('coverage',
        ['Repo', 'Human reviewed', 'Files', 'Coverage', 'Reported by'],
        d.coverage.map((c) => h('tr', {},
          h('td', { class: 'mono', text: c.repo }), h('td', { class: 'num pct', text: `${c.files ? Math.round((c.reviewed / c.files) * PERCENT) : 0}%` }),
          h('td', { class: 'num', text: String(c.files) }), h('td', {}, coverageBar(c, d.reviewStates)),
          h('td', {}, h('span', { text: c.reportedBy }), h('span', { class: 'sub', text: `${when(c.reportedAt)}${c.branch ? `, ${c.branch}` : ''}${c.head ? ` at ${c.head.slice(0, COMMIT_SHORT)}` : ''}` }))))));
    }

    if (d.kinds.length) {
      main.append(h('h2', { text: 'Reads by task kind, whole team' }),
        h('p', { class: 'muted', text: `What agents read before and while doing each kind of task. A kind is the plan id, else the task id before its last ":" or "/". Tokens read are approximate: result characters / ${d.charsPerToken}. Paths only; no file contents.` }),
        table('kinds', ['Kind', 'Tasks', 'Avg reads', 'Avg files', 'Avg tokens read', 'Files read in the most tasks'],
          d.kinds.map((k) => h('tr', {},
            h('td', { class: 'mono', text: k.kind }), h('td', { class: 'num', text: String(k.tasks) }), h('td', { class: 'num', text: round1(k.avgReads) }),
            h('td', { class: 'num', text: round1(k.avgFiles) }), h('td', { class: 'num', text: tokens(Math.round(k.avgApproxTokens)) }),
            h('td', {}, k.common.length ? h('ol', { class: 'topfiles' }, k.common.map((c) => h('li', {}, h('span', { class: 'mono', text: c.path }), ` read in ${c.tasks} of ${k.tasks} task(s) (${Math.round(c.share * PERCENT)}%)`))) : 'none')))));
    }

    main.append(h('h2', { text: 'Reports read' }), table('reports', ['Person', 'Machine', 'Published', 'Covers', 'Rows', 'File'],
      d.reports.map((r) => h('tr', {}, h('td', { text: r.person }), h('td', { text: r.machine }), h('td', { class: 'time', text: when(r.generatedAt) }),
        h('td', { class: 'time', text: r.range ? `${r.range.from.slice(0, 10)} to ${r.range.to.slice(0, 10)}` : '' }), h('td', { class: 'num', text: String(r.rows) }), h('td', { class: 'mono', text: r.file })))));
    main.append(...skippedCard(d.skipped));
  }

  return { draw };
}

/** Files in the folder that were not added up, each with the reason: never dropped silently. */
function skippedCard(skipped) {
  if (!skipped || !skipped.length) return [];
  return [h('div', { class: 'card' }, h('p', {}, h('span', { class: 'badge s-overlap' }, h('span', { class: 'shape', 'aria-hidden': 'true' }, '▲'), ' SKIPPED'), ` ${skipped.length} file(s) in the team folder are not counted:`),
    h('ul', {}, skipped.map((s) => h('li', {}, h('span', { class: 'mono', text: s.file }), `: ${s.why}`))))];
}
