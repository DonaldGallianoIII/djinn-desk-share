/**
 * The Test Bay tab's numbers (plan 2026-11-28-test-bay, S7): the run records `djinn-desk bay run`
 * writes, turned into a grid of lanes by test group, plus one test's dated history and the files it
 * touched, with which of them changed.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-tab.test.mjs on Linux
 *
 * A run record is `<worktree>/.djinn/bay/runs/<id>.json` (written by the bay command, S6). Fields read:
 *   id, started_at, finished_at, runner
 *   lanes    [{ lane, branch, commit }]          the lanes this batch tested, in order
 *   merge    { branch, commit } or null          the merged tip, tested once after the lanes
 *   results  [{ test, group, lane, result, duration_ms }]; lane null is the merged tip; result is a
 *            ledger result (pass, fail, error, skipped). A lane entry may instead carry its own
 *            `results` (and `merge.results` the tip's): both shapes read the same.
 *   skipped  [{ test, group, reason }] or a count: tests the selection left out as unchanged
 *   cost     { dollars, rate_per_hour, instance, source } or null (local and ssh cost nothing here)
 *   briefs   [{ lane, file }]: fix briefs, file relative to the worktree
 * Anything else is ignored. A result that does not fit is dropped and counted in `bad`.
 *
 * The bay command writes format bay-run/1 (desk/bay/cli.mjs), a different shape: targets [{ id, kind
 * lane|merge|tip, lane, ref, commit }], tests [{ test, group, lane, kind, result, duration_ms,
 * merge_failure, message }], merge { ok, conflict_lane }, totals.not_selected, runner_record (spot: dollars,
 * hourly_rate, instance, rate_source), stopped_at; briefs live in .djinn/bay/briefs/<id>/<target id>/fixes/*.md
 * (one dispatch-shaped folder per target, plain files only, never links). fromBayRun maps it onto the shape
 * above, and carries merge.ok false as merge_conflict (the lane that did not merge, so no merged tip ran). Until the dogfood run on 2026-11-28 the tab read only the shape above, so
 * every real record showed 0 passed, 0 failed and no grid. A run with no lanes has one target, the tip:
 * its row is kind "tip", never the merged tip, and its failures are never merge failures.
 *
 * Rules:
 *  - A cell is one lane (or the merged tip) and one test group. FAIL when any test there failed or
 *    errored, else PASS when any passed, else SKIP. The counts always travel with the state.
 *  - A test that fails on the merged tip but on no lane is a **merge failure**, never a lane's.
 *  - Files are read with size and count caps (BAY_VIEW); a symlinked or oversized record is listed as
 *    skipped with the reason, never dropped silently.
 *
 * @interacts  reads <worktree>/.djinn/bay/runs/*.json and the ledger (../bay/ledger.mjs); lists
 *             <worktree>/.djinn/bay/briefs/<id>/<target id>/fixes/ (fromBayRun); hashes the worktree files a
 *             test touched (testDetail). Writes nothing.
 * @deps       node:fs, node:path, ../bay/ledger.mjs.
 * @complexity readRuns O(R log R) for the sort plus the bytes of R records (R at most BAY_VIEW.runsMax);
 *             runSummary O(T);
 *             runGrid O(T + L * G), T results in the run, L lanes, G groups; testDetail O(E + D * S),
 *             E ledger lines, D files the test touched, S their sizes.
 * @alloc      per call: the parsed records, the grid and the detail; nothing kept between calls.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readLedger, ledgerFile, historyFor, hashFile, repoRel, LEDGER_RESULTS } from '../bay/ledger.mjs';

export const BAY_VIEW = {
  runFormat: 'bay-run/1',          // what `djinn-desk bay run` writes (desk/bay/cli.mjs BAY_CLI.format)
  runsDir: path.join('.djinn', 'bay', 'runs'),
  briefsDir: path.join('.djinn', 'bay', 'briefs'),
  briefFixesDir: 'fixes',          // briefs/<id>/<target id>/fixes/*.md, the folder /djinn:dispatch reads
  shortSha: 7,
  bayDir: path.join('.djinn', 'bay'),
  runsMax: 200,                    // newest run records read (by file modified time)
  runMaxBytes: 20_000_000,         // a bigger record is skipped, not parsed
  historyMax: 100,                 // newest dated lines sent for one test
  hashShort: 12,                   // characters of a sha256 shown
  bytesPerMb: 1e6,
};

/** Cell states, each a word and a glyph; the page adds color only as extra. */
export const BAY_STATES = {
  pass: { word: 'PASS', shape: '✓' },
  fail: { word: 'FAIL', shape: '✗' },
  skip: { word: 'SKIP', shape: '↷' },
  merge: { word: 'MERGE FAILURE', shape: '◆' },
};
/** What a file the test touched looks like now against its last run, and against the run before. */
export const DEP_STATES = {
  same: { word: 'SAME', shape: '=' },
  changed: { word: 'CHANGED', shape: '↻' },
  missing: { word: 'GONE', shape: '?' },
  new: { word: 'NEW', shape: '+' },
};

const FAILED = new Set(['fail', 'error']);
const MERGE_ROW = '(merged tip)';

function str(v) { return typeof v === 'string' && v ? v : null; }
function num(v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0; }
function iso(v) { return typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null; }

/** The worktrees (of those given) that hold Test Bay data: a .djinn/bay folder. */
export function bayWorktrees(worktrees) {
  return worktrees.filter((w) => { try { return fs.statSync(path.join(w, BAY_VIEW.bayDir)).isDirectory(); } catch { return false; } });
}

function normResult(r, lane) {
  if (!r || typeof r !== 'object') return null;
  const test = str(r.test);
  if (!test || !LEDGER_RESULTS.includes(r.result)) return null;
  const out = { test, group: str(r.group) || 'default', lane, result: r.result, duration_ms: num(r.duration_ms) };
  if (typeof r.merge_failure === 'boolean') out.mergeFailure = r.merge_failure;
  return out;
}

const SAFE_NAME = /^[\w.-]+$/;
function isPlainFile(p) { try { const st = fs.lstatSync(p); return st.isFile() && !st.isSymbolicLink(); } catch { return false; } }

/**
 * The fix briefs `bay briefs <id>` wrote: `.djinn/bay/briefs/<id>/<target id>/fixes/*.md`, plain files only
 * (a link could point outside the worktree), each with the lane of its target (null for the merged tip).
 * Kept in step with the writer by tests/bay-cli.test.mjs (the tab reads real records). Sorted by path.
 */
function listBriefs(top, id, targets) {
  const out = [];
  if (!SAFE_NAME.test(id)) return out;
  const runDir = path.join(BAY_VIEW.briefsDir, id);
  let names = [];
  try { names = fs.readdirSync(path.join(top, runDir)); } catch { return out; /* no briefs written yet */ }
  for (const name of names.filter((n) => SAFE_NAME.test(n)).sort()) {
    const t = targets.find((x) => x.id === name);
    const fixes = path.join(runDir, name, BAY_VIEW.briefFixesDir);
    let files = [];
    try { if (fs.lstatSync(path.join(top, fixes)).isDirectory()) files = fs.readdirSync(path.join(top, fixes)); } catch { continue; }
    for (const f of files.filter((n) => /\.md$/i.test(n) && !n.endsWith('-report.md')).sort()) {
      const rel = path.join(fixes, f);
      if (!isPlainFile(path.join(top, rel))) continue;
      out.push({ lane: t && t.kind === 'lane' ? str(t.lane) : null, file: rel.split(path.sep).join('/') });
    }
  }
  return out;
}

/**
 * A bay-run/1 record (the bay command's own shape, see the module block) in the shape normalizeRun reads.
 *
 * @interacts  lists <top>/.djinn/bay/briefs/<id>/<target id>/fixes/ for the run's briefs. Writes nothing.
 * @deps       node:fs, node:path.
 * @complexity O(T + G * (K + B)): T tests, G target folders, K targets, B brief files per folder.
 * @alloc      the returned record; the input is not changed.
 */
export function fromBayRun(raw, top) {
  const targets = Array.isArray(raw.targets) ? raw.targets.filter((t) => t && typeof t === 'object') : [];
  const lanes = targets.filter((t) => t.kind === 'lane' && str(t.lane)).map((t) => ({ lane: t.lane, branch: str(t.ref), commit: str(t.commit) }));
  const mergeT = targets.find((t) => t.kind === 'merge');
  const tipT = targets.find((t) => t.kind === 'tip');
  let merge = null;
  if (mergeT) merge = { branch: 'merged tip', commit: str(mergeT.commit) };
  else if (tipT) merge = { branch: str(tipT.ref), commit: str(tipT.commit), tip: true };
  const results = (Array.isArray(raw.tests) ? raw.tests : []).map((t) => (t && typeof t === 'object'
    ? { ...t, lane: t.kind === 'lane' ? (str(t.lane) || null) : null } : t));
  const rec = raw.runner_record && typeof raw.runner_record === 'object' ? raw.runner_record : null;
  const cost = rec && typeof rec.dollars === 'number' && (rec.dollars > 0 || str(rec.instance))
    ? { dollars: rec.dollars, rate_per_hour: rec.hourly_rate, instance: rec.instance, source: rec.rate_source } : null;
  const briefs = str(raw.id) ? listBriefs(top, raw.id, targets) : [];
  const m = raw.merge && typeof raw.merge === 'object' ? raw.merge : null;
  const mergeConflict = m && m.ok === false ? (str(m.conflict_lane) || 'a lane') : null;
  return {
    id: raw.id, started_at: raw.started_at, finished_at: raw.stopped_at, runner: raw.runner,
    lanes, merge, results, skipped: num(raw.totals?.not_selected), cost, briefs, merge_conflict: mergeConflict,
  };
}

/**
 * One run record in the shape above, with every field checked. Returns { run, bad } or { why } when the
 * record is not a run at all. `top` resolves brief paths; a brief outside the worktree or not .md is dropped.
 */
export function normalizeRun(raw, top) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { why: 'not a JSON object' };
  if (raw.format === BAY_VIEW.runFormat) raw = fromBayRun(raw, top);
  const id = str(raw.id);
  if (!id) return { why: 'no "id"' };
  let bad = 0;
  const results = [];
  const take = (list, lane) => {
    if (!Array.isArray(list)) return;
    for (const r of list) {
      const laneOf = r && Object.hasOwn(r, 'lane') ? (str(r.lane) || null) : lane;
      const n = normResult(r, laneOf);
      if (n) results.push(n); else bad++;
    }
  };
  take(raw.results, null);
  const lanes = [];
  for (const l of Array.isArray(raw.lanes) ? raw.lanes : []) {
    const name = str(l && (l.lane || l.name));
    if (!name) { bad++; continue; }
    lanes.push({ lane: name, branch: str(l.branch), commit: str(l.commit) });
    take(l.results, name);
  }
  const m = raw.merge && typeof raw.merge === 'object' ? raw.merge : null;
  if (m) take(m.results, null);
  // A lane named only by its results still gets a row.
  for (const r of results) if (r.lane && !lanes.some((l) => l.lane === r.lane)) lanes.push({ lane: r.lane, branch: null, commit: null });
  const skipped = Array.isArray(raw.skipped)
    ? raw.skipped.filter((s) => s && str(s.test)).map((s) => ({ test: s.test, group: str(s.group) || 'default', reason: str(s.reason) }))
    : [];
  const skippedCount = Array.isArray(raw.skipped) ? skipped.length : num(raw.skipped);
  const c = raw.cost && typeof raw.cost === 'object' ? raw.cost : null;
  const cost = c ? { dollars: num(c.dollars), ratePerHour: typeof c.rate_per_hour === 'number' ? num(c.rate_per_hour) : null, instance: str(c.instance), source: str(c.source) } : null;
  const briefs = [];
  for (const b of Array.isArray(raw.briefs) ? raw.briefs : []) {
    const rel = repoRel(b && b.file);
    if (!rel || !/\.md$/i.test(rel)) continue;
    briefs.push({ lane: str(b.lane), rel, file: path.join(top, rel) });
  }
  return {
    run: {
      id, startedAt: iso(raw.started_at), finishedAt: iso(raw.finished_at), runner: str(raw.runner) || 'unknown',
      lanes, merge: m ? { branch: str(m.branch), commit: str(m.commit), tip: m.tip === true } : null,
      results, skipped, skippedCount, cost, briefs, mergeConflict: str(raw.merge_conflict),
    },
    bad,
  };
}

/** Refuse links and non-files; cap the size. Returns { text } or { why }. */
function readRecord(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { return { why: e.code || 'unreadable' }; }
  if (st.isSymbolicLink()) return { why: 'a symlink, not read' };
  if (!st.isFile()) return { why: 'not a plain file' };
  if (st.size > BAY_VIEW.runMaxBytes) return { why: `larger than ${Math.round(BAY_VIEW.runMaxBytes / BAY_VIEW.bytesPerMb)} MB` };
  try { return { text: fs.readFileSync(file, 'utf8'), mtime: st.mtimeMs }; } catch (e) { return { why: e.code || 'unreadable' }; }
}

/**
 * Every run record of a worktree, newest first (started_at, else the file's modified time), with a
 * skip reason for each *.json not read. Over BAY_VIEW.runsMax files, the newest by modified time are kept.
 */
export function readRuns(top) {
  const dir = path.join(top, BAY_VIEW.runsDir);
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')); } catch { return { runs: [], skipped: [] }; }
  const skipped = [];
  const stats = names.map((n) => { try { return { n, t: fs.lstatSync(path.join(dir, n)).mtimeMs }; } catch { return { n, t: 0 }; } })
    .sort((a, b) => b.t - a.t);
  for (const s of stats.slice(BAY_VIEW.runsMax)) skipped.push({ file: s.n, why: `over the ${BAY_VIEW.runsMax} newest records` });
  const runs = [];
  for (const { n } of stats.slice(0, BAY_VIEW.runsMax)) {
    const r = readRecord(path.join(dir, n));
    if (r.why) { skipped.push({ file: n, why: r.why }); continue; }
    let raw;
    try { raw = JSON.parse(r.text); } catch { skipped.push({ file: n, why: 'not JSON (half written?)' }); continue; }
    const out = normalizeRun(raw, top);
    if (out.why) { skipped.push({ file: n, why: out.why }); continue; }
    runs.push({ ...out.run, file: n, bad: out.bad, sortAt: out.run.startedAt ? Date.parse(out.run.startedAt) : r.mtime });
  }
  runs.sort((a, b) => b.sortAt - a.sortAt || (a.id < b.id ? 1 : -1));
  return { runs, skipped };
}

/** The short line per run for the run picker. */
export function runSummary(run) {
  const failures = run.results.filter((r) => FAILED.has(r.result)).length;
  const passed = run.results.filter((r) => r.result === 'pass').length;
  return { id: run.id, startedAt: run.startedAt, runner: run.runner, failures, passed };
}

function cellState(c) { return c.fail ? 'fail' : c.pass ? 'pass' : 'skip'; }

/**
 * The grid: one row per lane in the record's order, then the merged tip; one column per test group.
 * Each cell: { state, pass, fail, skip, notRun, tests [{ test, result, duration_ms, mergeFailure }] }
 * with failing tests first. Totals: failures (lane failures plus merge failures), passed, skipped
 * (the selection's unchanged tests), mergeFailures. mergeConflict names the lane that did not merge (so no
 * merged tip ran), else null.
 */
export function runGrid(run) {
  const groupTests = new Map();   // group -> Set of test ids seen in this run
  const add = (g, t) => { if (!groupTests.has(g)) groupTests.set(g, new Set()); groupTests.get(g).add(t); };
  for (const r of run.results) add(r.group, r.test);
  const groups = [...groupTests.keys()].sort();
  const laneFailed = new Set(run.results.filter((r) => r.lane && FAILED.has(r.result)).map((r) => r.test));
  const rowDefs = [...run.lanes.map((l) => ({ key: l.lane, label: l.lane, kind: 'lane', branch: l.branch, commit: l.commit }))];
  if (run.merge?.tip) {
    const sha = run.merge.commit ? ` (${run.merge.commit.slice(0, BAY_VIEW.shortSha)})` : '';
    rowDefs.push({ key: null, label: `tip ${run.merge.branch || 'HEAD'}${sha}`, kind: 'tip', branch: run.merge.branch, commit: run.merge.commit });
  } else if (run.merge || run.results.some((r) => r.lane === null)) {
    rowDefs.push({ key: null, label: MERGE_ROW, kind: 'merge', branch: run.merge?.branch || null, commit: run.merge?.commit || null });
  }
  let failures = 0, passed = 0, mergeFailures = 0;
  const rows = rowDefs.map((d) => {
    const cells = {};
    for (const g of groups) cells[g] = { pass: 0, fail: 0, skip: 0, notRun: 0, tests: [] };
    const ran = new Set();
    for (const r of run.results) {
      if (r.lane !== d.key) continue;
      const c = cells[r.group];
      // The record's own merge_failure wins when it has one (bay-run/1); else work it out from the lanes.
      const mergeFailure = d.kind === 'merge' && FAILED.has(r.result) && (typeof r.mergeFailure === 'boolean' ? r.mergeFailure : !laneFailed.has(r.test));
      c.tests.push({ test: r.test, result: r.result, duration_ms: r.duration_ms, mergeFailure });
      ran.add(`${r.group}\n${r.test}`);
      if (FAILED.has(r.result)) { c.fail++; failures++; if (mergeFailure) mergeFailures++; } else if (r.result === 'pass') { c.pass++; passed++; } else c.skip++;
    }
    for (const g of groups) {
      const c = cells[g];
      for (const t of groupTests.get(g)) if (!ran.has(`${g}\n${t}`)) c.notRun++;
      c.skip += c.notRun;
      c.state = cellState(c);
      c.mergeFailures = c.tests.filter((t) => t.mergeFailure).length;
      c.tests.sort((a, b) => Number(FAILED.has(b.result)) - Number(FAILED.has(a.result)) || (a.test < b.test ? -1 : 1));
    }
    return { ...d, cells };
  });
  return { groups, rows, totals: { failures, passed, skipped: run.skippedCount, mergeFailures, ran: run.results.length },
    mergeConflict: run.mergeConflict || null };
}

/**
 * One test's dated lines (newest first, at most BAY_VIEW.historyMax) and the files its latest line
 * touched: each with its state now in the worktree (same, changed, gone) and against the line before
 * (same, changed, new, or null when there is no line before).
 */
export function testDetail(top, test) {
  const { entries, bad } = readLedger(ledgerFile(top));
  const all = historyFor(entries, test);
  const latest = all[all.length - 1] || null;
  const prev = all.length > 1 ? all[all.length - 2] : null;
  const short = (h) => (h ? h.slice(0, BAY_VIEW.hashShort) : null);
  const deps = latest ? Object.entries(latest.deps).sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, h]) => {
    const now = hashFile(top, p);
    const before = prev ? prev.deps[p] : undefined;
    return {
      path: p, hash: short(h),
      now: now === null ? 'missing' : now === h ? 'same' : 'changed',
      sincePrev: !prev ? null : before === undefined ? 'new' : before === h ? 'same' : 'changed',
    };
  }) : [];
  const history = all.slice(-BAY_VIEW.historyMax).reverse().map((e) => ({
    ran_at: e.ran_at, result: e.result, duration_ms: e.duration_ms, runner: e.runner, commit: e.commit, lane: e.lane, group: e.group,
  }));
  return { test, group: latest ? latest.group : null, total: all.length, history, deps, ledgerBad: bad, depStates: DEP_STATES };
}
