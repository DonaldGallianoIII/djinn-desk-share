/**
 * The Test Bay tab: the latest test batch for a watched worktree. Biggest number first (failures),
 * then passed, skipped and the cost. A grid with the lanes as rows and test groups as columns, and
 * a merged tip row under the lanes. Click a cell for its tests; click a test for its dated history
 * and the files it touched, with which of them changed. Fix briefs open in the Docs panel.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; driven by tests/bay-tab.test.mjs (Playwright, Chromium, when found) on Linux
 *
 * Every state is a word and a glyph: PASS ✓, FAIL ✗, SKIP ↷, MERGE FAILURE ◆. The badges also
 * differ by border (solid, double, dashed), so the grid reads in greyscale; color is extra.
 * DOM building only (dom.js), no innerHTML.
 *
 * @interacts  GET /api/bay and GET /api/bay/test with the page token; builds DOM under the main
 *             element it is given; calls openDoc(file) to show a brief in the Docs panel.
 * @deps       ./dom.js.
 * @complexity a draw is O(L * G + T): lanes, test groups, tests in the open cell; a test detail is
 *             O(H + D): its dated lines (at most the server's cap) and the files it touched.
 * @alloc      the view's choices (worktree, run, cell, test) and the last response, held in the
 *             view's closure for the page's life.
 */
import { h, clear } from './dom.js';

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECOND_DECIMALS = 1;
const COST_DECIMALS = 2;
const COMMIT_SHORT = 7;
/** Badge classes from theme.css: solid border for pass, double for fail, dashed for skip, double for merge. */
const STATE_CLASS = { pass: 's-accept', fail: 's-deny', skip: 's-pending', merge: 's-conflict' };
const DEP_CLASS = { same: 's-pending', changed: 's-overlap', missing: 's-deny', new: 's-note' };
const MERGE_WORD = 'merged tip';
const TIP_WORD = 'tip';

function duration(ms) {
  const s = ms / MS_PER_SECOND;
  return s < SECONDS_PER_MINUTE ? `${s.toFixed(SECOND_DECIMALS)} s` : `${(s / SECONDS_PER_MINUTE).toFixed(SECOND_DECIMALS)} min`;
}
function when(isoTime) { return isoTime ? new Date(isoTime).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : 'unknown time'; }
function resultState(result) { return result === 'pass' ? 'pass' : result === 'fail' || result === 'error' ? 'fail' : 'skip'; }

/** A state badge: glyph and word always, the class adds color and a border style. */
function stateBadge(state, states, extra = '') {
  const s = states[state] || { word: state.toUpperCase(), shape: '?' };
  return h('span', { class: `badge ${STATE_CLASS[state] || ''} bay-${state}`, title: s.word }, h('span', { class: 'shape', 'aria-hidden': 'true' }, s.shape), ` ${s.word}${extra ? ` ${extra}` : ''}`);
}
function depBadge(state, depStates) {
  const s = depStates[state];
  return h('span', { class: `badge ${DEP_CLASS[state] || ''}`, title: s.word }, h('span', { class: 'shape', 'aria-hidden': 'true' }, s.shape), ` ${s.word}`);
}
function table(cls, head, body) {
  return h('div', { class: 'table-scroll' }, h('table', { class: `grid team bay ${cls}` }, h('thead', {}, h('tr', {}, head.map((x) => h('th', { text: x })))), h('tbody', {}, body)));
}
function cellCounts(c) {
  const parts = [];
  if (c.fail) parts.push(`${c.fail} failed`);
  if (c.pass) parts.push(`${c.pass} passed`);
  if (c.skip) parts.push(`${c.skip} skipped`);
  return parts.join(', ') || 'no tests';
}

/** The Test Bay view. `api(method, url)` is the page's JSON caller; `openDoc(file)` shows a .md in Docs. Returns { draw(main) }. */
export function createBayView({ api, openDoc }) {
  const ui = { repo: null, run: null, cell: null, test: null };
  let seq = 0;

  async function draw(main) {
    const mine = ++seq;
    let d;
    try {
      if (!ui.repo) {
        const list = await api('GET', '/api/bay');
        ui.repo = list.worktrees.length ? list.worktrees[0].worktree : null;
        if (!ui.repo) { if (mine === seq) drawEmpty(main); return; }
      }
      d = await api('GET', `/api/bay?repo=${encodeURIComponent(ui.repo)}${ui.run ? `&run=${encodeURIComponent(ui.run)}` : ''}`);
    } catch (e) {
      if (mine !== seq) return;
      if (e.status === 404 && (ui.repo || ui.run)) { ui.repo = null; ui.run = null; ui.cell = null; ui.test = null; draw(main); return; }
      clear(main).append(h('h1', { text: 'Test Bay' }), h('div', { class: 'error-box', text: e.message }));
      return;
    }
    if (mine !== seq) return;
    const title = h('h1', { text: 'Test Bay: the latest test batch' });
    const repoPick = h('select', { 'aria-label': 'Worktree', onchange: (e) => { ui.repo = e.target.value; ui.run = null; ui.cell = null; ui.test = null; draw(main); } },
      d.worktrees.map((w) => h('option', { value: w.worktree, text: `${w.worktree.split(/[\\/]/).pop()} (${w.branch})`, selected: w.worktree === ui.repo })));
    const runPick = d.runs.length ? h('select', { 'aria-label': 'Run', onchange: (e) => { ui.run = e.target.value; ui.cell = null; ui.test = null; draw(main); } },
      d.runs.map((r) => h('option', { value: r.id, text: `${r.id}: ${r.failures} failed, ${r.passed} passed (${r.runner}, ${when(r.startedAt)})`, selected: d.run && r.id === d.run.id }))) : '';
    const bar = h('div', { class: 'toolbar' }, repoPick, runPick, h('button', { class: 'btn', type: 'button', onclick: () => draw(main) }, '↻ Reload'));
    clear(main).append(title, bar);
    if (!d.run) {
      main.append(h('div', { class: 'card' }, h('p', { text: 'No test batch has run in this worktree yet.' }),
        h('p', { class: 'muted', text: 'The coordinator runs djinn-desk bay plan, asks you which runner, then djinn-desk bay run --runner <name> --yes. Each run lands in .djinn/bay/runs/ and shows here.' })));
      main.append(...skippedCard(d.skipped));
      return;
    }
    const run = d.run;
    const g = d.grid;
    const t = g.totals;
    const kpi = (cls, label, value, sub) => h('div', { class: `kpi ${cls}` }, h('span', { class: 'kpi-label', text: label }), h('span', { class: 'kpi-value', text: value }), sub ? h('span', { class: 'kpi-sub', text: sub }) : '');
    const cost = run.cost
      ? kpi('bay-cost', 'Cost', `$${run.cost.dollars.toFixed(COST_DECIMALS)}`, [run.cost.ratePerHour !== null ? `at $${run.cost.ratePerHour.toFixed(COST_DECIMALS)}/h` : '', run.cost.source ? `rate from ${run.cost.source}` : '', run.cost.instance || ''].filter(Boolean).join(', '))
      : kpi('bay-cost', 'Cost', '$0.00', `${run.runner}: no spend recorded`);
    main.append(h('div', { class: 'kpis' },
      kpi('bay-failures', `${t.failures ? '✗ ' : ''}Failures`, String(t.failures), t.mergeFailures ? `${t.mergeFailures} only on the merged tip (merge failure)` : 'none only on the merged tip'),
      kpi('bay-passed', '✓ Passed', String(t.passed), `of ${t.ran} result(s) in ${g.rows.length} row(s)`),
      kpi('bay-skipped', '↷ Skipped', String(t.skipped), 'unchanged since their last pass'),
      cost));
    if (g.mergeConflict) main.append(h('div', { class: 'card' }, h('span', { class: 'badge s-deny' }, h('span', { class: 'shape', 'aria-hidden': 'true' }, '✗'), ' MERGE CONFLICT'), ` Lane ${g.mergeConflict} does not merge onto the others, so the merged tip was not tested. That lane needs a rebase.`));
    main.append(h('p', { class: 'muted', text: `Run ${run.id} on ${run.runner}, started ${when(run.startedAt)}${run.finishedAt ? `, finished ${when(run.finishedAt)}` : ''}. Each lane is tested on its own branch, then the merged tip once. A failure only on the merged tip is a merge failure, not a lane's.${run.bad ? ` ${run.bad} result line(s) in the record did not fit and are not counted.` : ''}` }));

    if (!g.rows.length) main.append(h('div', { class: 'card muted', text: 'This run holds no results.' }));
    else {
      if (!ui.cell) {
        const firstFail = g.rows.flatMap((r) => g.groups.map((gr) => ({ row: r.label, group: gr, c: r.cells[gr] }))).find((x) => x.c.fail);
        if (firstFail) ui.cell = { row: firstFail.row, group: firstFail.group };
      }
      main.append(h('h2', { text: 'Lanes by test group, merged tip last' }), table('bay-grid', ['Lane', 'Branch', ...g.groups],
        g.rows.map((r) => h('tr', { class: r.kind === 'merge' ? 'bay-merge-row' : 'bay-lane-row' },
          h('td', {}, h('strong', { text: r.kind === 'merge' ? `◆ ${r.label}` : r.label })),
          h('td', {}, h('span', { class: 'mono', text: r.branch || '' }), r.commit ? h('span', { class: 'sub mono', text: r.commit.slice(0, COMMIT_SHORT) }) : ''),
          g.groups.map((gr) => {
            const c = r.cells[gr];
            const open = ui.cell && ui.cell.row === r.label && ui.cell.group === gr;
            const merge = c.mergeFailures ? `(${c.mergeFailures} merge)` : '';
            // The name starts with the visible text (state word, merge note, counts), so voice control can say what it sees.
            const shown = `${(d.states[c.state] || { word: String(c.state).toUpperCase() }).word}${merge ? ` ${merge}` : ''} ${cellCounts(c)}`;
            return h('td', { class: `bay-cell c-${c.state}` }, h('button', { type: 'button', class: 'btn small bay-pick', 'aria-pressed': String(!!open), 'aria-label': `${shown}, ${r.label}, ${gr}`,
              onclick: () => { ui.cell = { row: r.label, group: gr }; ui.test = null; draw(main); } },
            open ? h('span', { class: 'shape', 'aria-hidden': 'true' }, '▶ ') : '', stateBadge(c.state, d.states, merge), ' ', h('span', { class: 'sub', text: cellCounts(c) })));
          })))));
      const row = ui.cell && g.rows.find((r) => r.label === ui.cell.row);
      const cell = row && row.cells[ui.cell.group];
      if (cell) main.append(...cellDetail(main, row, ui.cell.group, cell, d.states));
    }
    if (run.briefs.length) {
      main.append(h('h2', { text: 'Fix briefs, one per lane with failures' }),
        h('ul', { class: 'bay-briefs' }, run.briefs.map((b) => h('li', {}, h('button', { type: 'button', class: 'linkish', onclick: () => openDoc(b.file) }, `${b.lane || MERGE_WORD}: `, h('span', { class: 'mono', text: b.rel }))))),
        h('p', { class: 'muted', text: 'Dispatch each from a checkout of its branch with /djinn:dispatch --no-tests --no-review; djinn-desk bay briefs prints the exact line. Test Bay reruns the tests.' }));
    }
    const detail = h('div', { class: 'bay-test-detail' });
    main.append(detail);
    if (ui.test) drawTest(detail, ui.test, d.states);
    main.append(...skippedCard(d.skipped));
  }

  function cellDetail(main, row, group, cell, states) {
    const where = row.kind === 'merge' ? `the ${MERGE_WORD}` : row.kind === 'tip' ? `the ${row.label}` : `lane ${row.label}`;
    const out = [h('h2', { text: `${group} on ${where}: ${cellCounts(cell)}` })];
    if (cell.tests.length) {
      out.push(table('bay-tests', ['Test', 'Result', 'Duration'], cell.tests.map((x) => h('tr', { class: ui.test === x.test ? 'bay-open' : null },
        h('td', {}, h('button', { type: 'button', class: 'linkish mono', 'aria-pressed': String(ui.test === x.test), onclick: () => { ui.test = x.test; draw(main); } }, x.test)),
        h('td', {}, stateBadge(resultState(x.result), states, x.result === 'error' ? '(error)' : ''), x.mergeFailure ? [' ', stateBadge('merge', states)] : ''),
        h('td', { class: 'num', text: duration(x.duration_ms) })))));
    }
    if (cell.notRun) out.push(h('p', { class: 'muted', text: `${cell.notRun} test(s) in ${group} did not run on ${where}: they count as SKIP here.` }));
    return out;
  }

  async function drawTest(host, test, states) {
    host.replaceChildren(h('p', { class: 'muted', text: `Loading ${test}...` }));
    let t;
    try { t = await api('GET', `/api/bay/test?repo=${encodeURIComponent(ui.repo)}&test=${encodeURIComponent(test)}`); } catch (e) {
      host.replaceChildren(h('div', { class: 'error-box', text: e.message }));
      return;
    }
    if (ui.test !== test) return;
    const changed = t.deps.filter((x) => x.now !== 'same').length;
    host.replaceChildren(
      h('h2', {}, 'Test ', h('span', { class: 'mono', text: test })),
      h('p', { class: 'muted', text: `${t.total} dated line(s) in the ledger${t.history.length < t.total ? `, newest ${t.history.length} shown` : ''}. Group ${t.group || 'unknown'}.` }),
      t.history.length ? table('bay-history', ['When', 'Result', 'Duration', 'Where', 'Runner', 'Commit'], t.history.map((e) => h('tr', {},
        h('td', { class: 'time', text: when(e.ran_at) }), h('td', {}, stateBadge(resultState(e.result), states, e.result === 'error' ? '(error)' : '')),
        h('td', { class: 'num', text: duration(e.duration_ms) }), h('td', { text: e.lane ? `lane ${e.lane}` : `${MERGE_WORD} or ${TIP_WORD}` }),
        h('td', { text: e.runner }), h('td', { class: 'mono', text: e.commit ? e.commit.slice(0, COMMIT_SHORT) : '' })))) : h('div', { class: 'card muted', text: 'No ledger line for this test yet.' }),
      h('h2', { text: `Files it touched: ${t.deps.length}, ${changed} not the same now` }),
      t.deps.length ? table('bay-deps', ['File', 'Now, against its last run', 'Last run, against the run before', 'sha256 at last run'], t.deps.map((x) => h('tr', {},
        h('td', { class: 'mono', text: x.path }), h('td', {}, depBadge(x.now, t.depStates)),
        h('td', {}, x.sincePrev ? depBadge(x.sincePrev, t.depStates) : h('span', { class: 'muted', text: 'no run before' })),
        h('td', { class: 'mono', text: x.hash }))))
        : h('div', { class: 'card muted', text: 'Its last run recorded no touched files, so it runs every batch as new.' }));
  }

  function drawEmpty(main) {
    clear(main).append(h('h1', { text: 'Test Bay' }), h('div', { class: 'card' },
      h('p', { text: 'No watched worktree has Test Bay data (a .djinn/bay folder) yet.' }),
      h('p', { class: 'muted', text: 'Copy templates/bay.json to .djinn/bay.json in the repo. The coordinator then runs djinn-desk bay plan and djinn-desk bay run; results land in .djinn/bay/ and show here.' })));
  }

  return { draw };
}

/** Run records not read, each with the reason: never dropped silently. */
function skippedCard(skipped) {
  if (!skipped || !skipped.length) return [];
  return [h('div', { class: 'card' }, h('p', {}, h('span', { class: 'badge s-overlap' }, h('span', { class: 'shape', 'aria-hidden': 'true' }, '▲'), ' SKIPPED'), ` ${skipped.length} run record(s) are not shown:`),
    h('ul', {}, skipped.map((s) => h('li', {}, h('span', { class: 'mono', text: s.file }), `: ${s.why}`))))];
}
