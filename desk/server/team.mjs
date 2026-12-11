/**
 * The Team tab's numbers (plan 2026-11-22-team-audit, S9): every report/1 file in the shared
 * team_folder, added up per person, per person and week, review coverage per repo, and read
 * averages per task kind across the team.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: blind reviewed once (Opus, 2026-11-22), HIGH and MEDIUM findings fixed; tested by tests/team.test.mjs on Linux
 *
 * Rules:
 *  - Reports overlap (a person publishing `--since 7d` every day covers each day seven times),
 *    so rows are never summed per file. A row is one person's, one machine's task or session
 *    (person, machine, kind, id); where several reports hold it, the newest report's copy wins.
 *  - A row counts in the week its start falls in. Weeks start Monday 00:00 UTC.
 *  - Review coverage per repo is the newest report that covers that repo (any person): it is
 *    the state of the ledger at that person's commit, named with branch, commit and who. A repo
 *    is its repoId (first commit) when the report has one, so two repos with one folder name
 *    stay apart.
 *  - Files come from other people's machines, often over a network share: read async (the
 *    Desk never blocks on a slow mount), each size capped, the whole read under a byte budget,
 *    parsed and checked with reportProblem before anything is added; a number that is not
 *    finite counts as 0. Every *.json file not counted is listed with the reason (symlinks,
 *    oversize, broken, wrong schema, over the caps). Dot files and other names are ignored.
 *  - Over the file cap, the newest files (by modified time) are read, so a person late in the
 *    alphabet is never the one left out; the older files are listed as skipped.
 *
 * @interacts  reads team_folder (one level, *.json files only), through a reader's cache.
 * @deps       node:fs, node:path, ./config.mjs, ./report.mjs, ./worklog-join.mjs.
 * @complexity readTeamFolder O(F log F) stats and sorts plus the bytes of changed files, F files
 *             (at most CONFIG.teamReportsMax read, at most CONFIG.teamReadBudgetBytes per call);
 *             buildTeam O(N log N), N rows across the files (50 people publishing weekly for a
 *             year: about 2,600 files and 250k rows before the newest-copy rule cuts them).
 * @alloc      createTeamReader keeps one parsed report (or its skip reason) per file, keyed by
 *             name, size and modified time, for the life of its owner (the server keeps one);
 *             entries for files gone from the folder are dropped on the next read.
 */
import fs from 'node:fs';
import path from 'node:path';
import { constants as FS } from 'node:fs';
import { CONFIG } from './config.mjs';
import { reportProblem, asWorkRow } from './report.mjs';
import { workKinds } from './worklog-join.mjs';

const MS_PER_DAY = 86400000;
const DAYS_FROM_MONDAY = [6, 0, 1, 2, 3, 4, 5];   // getUTCDay() (Sunday 0) to days since that week's Monday
const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const COVERAGE_KEYS = ['files', 'reviewed', 'changed', 'not_reviewed'];

/** A finite number, else 0: a hand-edited or foreign report cannot turn a total into NaN. */
function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : 0; }
function str(v) { return typeof v === 'string' && v ? v : null; }

/** The Monday (UTC) of the week holding an ISO time, as yyyy-mm-dd. */
export function weekOf(iso) {
  const t = Date.parse(iso);
  const d = new Date(t);
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - DAYS_FROM_MONDAY[d.getUTCDay()] * MS_PER_DAY;
  return new Date(monday).toISOString().slice(0, 10);
}

const BYTES_PER_MB = 1e6;

/** Read one file without following a symlink or blocking on a FIFO swapped in after the stat; checks the handle. */
async function readPlain(file, maxBytes) {
  const fh = await fs.promises.open(file, FS.O_RDONLY | (FS.O_NOFOLLOW || 0) | (FS.O_NONBLOCK || 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { why: 'not a plain file' };
    if (st.size > maxBytes) return { why: `larger than ${Math.round(maxBytes / BYTES_PER_MB)} MB` };
    return { text: await fh.readFile('utf8') };
  } finally { await fh.close(); }
}

/**
 * A cached reader of team folders. `await read(dir, opts)` returns { reports, skipped [{ file, why }], error }; a file
 * whose name, size and modified time are unchanged since the last read is not read again. A missing or unreadable
 * folder is an error, not an empty team. opts: maxFiles (CONFIG.teamReportsMax, newest kept), maxBytes per file
 * (CONFIG.teamReportMaxBytes), budget for the bytes read in one call (CONFIG.teamReadBudgetBytes).
 */
export function createTeamReader() {
  const cache = new Map();   // file name -> { sig, report } or { sig, why }
  async function read(dir, { maxFiles = CONFIG.teamReportsMax, maxBytes = CONFIG.teamReportMaxBytes, budget = CONFIG.teamReadBudgetBytes } = {}) {
    let names;
    try { names = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return { reports: [], skipped: [], error: `cannot read the team folder (${e.code || e.message})` }; }
    const skipped = [];
    const files = [];
    for (const d of names) {
      if (d.name.startsWith('.') || !d.name.toLowerCase().endsWith('.json')) continue;
      try {
        const st = await fs.promises.lstat(path.join(dir, d.name));
        if (st.isSymbolicLink() || !st.isFile()) { skipped.push({ file: d.name, why: 'not a plain file' }); continue; }
        files.push({ name: d.name, size: st.size, mtimeMs: st.mtimeMs });
      } catch (e) { skipped.push({ file: d.name, why: `unreadable (${e.code})` }); }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : 1));   // newest first
    for (const f of files.slice(maxFiles)) skipped.push({ file: f.name, why: `older than the newest ${maxFiles} files read` });
    const reports = [];
    let spent = 0;
    for (const f of files.slice(0, maxFiles)) {
      const sig = `${f.size}:${f.mtimeMs}`;
      let hit = cache.get(f.name);
      if (!hit || hit.sig !== sig) {
        if (f.size <= maxBytes && spent + f.size > budget) { skipped.push({ file: f.name, why: `over the ${Math.round(budget / BYTES_PER_MB)} MB read budget for one visit` }); continue; }
        let got;
        try { got = await readPlain(path.join(dir, f.name), maxBytes); } catch (e) { got = { why: `unreadable (${e.code || e.message})` }; }
        if (got.text != null) {
          spent += got.text.length;
          let r = null;
          try { r = JSON.parse(got.text); } catch { /* reported below */ }
          const bad = r == null ? 'not valid JSON (half written, or not a report)' : reportProblem(r);
          got = bad ? { why: bad } : { report: { ...r, file: f.name } };
        }
        hit = { sig, ...got };
        cache.set(f.name, hit);
      }
      if (hit.report) reports.push(hit.report); else skipped.push({ file: f.name, why: hit.why });
    }
    const present = new Set(files.map((f) => f.name));
    for (const k of cache.keys()) if (!present.has(k)) cache.delete(k);
    return { reports, skipped, error: null };
  }
  return { read };
}

/** One uncached read of a team folder (tests, scripts). Same result as createTeamReader().read. */
export function readTeamFolder(dir, opts) { return createTeamReader().read(dir, opts); }

/** A report row with every number made finite and every string checked, so the sums below are safe. */
function cleanRow(row) {
  const rd = row.reads || {};
  const byPath = Array.isArray(rd.byPath) ? rd.byPath.filter((x) => Array.isArray(x) && typeof x[0] === 'string').map(([p, n]) => [p, num(n)]) : [];
  return {
    kind: row.kind === 'session' ? 'session' : 'task', id: row.id, state: str(row.state) || 'open', plan: str(row.plan), step: str(row.step),
    repo: str(row.repo), start: row.start, activeMs: num(row.activeMs), wallMs: num(row.wallMs), calls: num(row.calls),
    tokens: Object.fromEntries(TOKEN_KEYS.map((k) => [k, num((row.tokens || {})[k])])), costUsd: num(row.costUsd), unpricedCalls: num(row.unpricedCalls),
    reads: { count: num(rd.count), files: num(rd.files), repeats: num(rd.repeats), approxTokens: num(rd.approxTokens), nonText: num(rd.nonText), byPath },
  };
}

function emptySum() { return { activeMs: 0, wallMs: 0, calls: 0, tokens: Object.fromEntries(TOKEN_KEYS.map((k) => [k, 0])), costUsd: 0, unpricedCalls: 0, tasks: 0, tasksDone: 0, machines: new Set() }; }

function addRow(sum, row, machine) {
  sum.activeMs += row.activeMs; sum.wallMs += row.wallMs; sum.calls += row.calls; sum.costUsd += row.costUsd; sum.unpricedCalls += row.unpricedCalls;
  for (const k of TOKEN_KEYS) sum.tokens[k] += row.tokens[k];
  if (row.kind === 'task') { sum.tasks++; if (row.state === 'done') sum.tasksDone++; }
  sum.machines.add(machine);
}

function finishSum(s) { const { machines, ...rest } = s; return { ...rest, machines: [...machines].sort() }; }

/**
 * The Team tab's data from parsed reports: { totals, people, weeks, coverage, kinds, reports, skipped }. people sorted
 * by active time, most first; weeks newest first, then most active; coverage by file count, most first. A report that
 * cannot be added up (anything throws while its rows are cleaned) is left out whole and named in `skipped`.
 */
export function buildTeam(reports) {
  // Newest copy of each row: reports in time order (generatedAt is strict ISO UTC, so text order is time order).
  const skipped = [];
  const usable = [];
  for (const r of reports) {
    try { usable.push({ r, rows: r.rows.map((row) => { const c = cleanRow(row); c.week = weekOf(c.start); return c; }) }); } catch (e) { skipped.push({ file: r.file, why: `could not add it up (${e.message})` }); }
  }
  usable.sort((a, b) => (a.r.generatedAt < b.r.generatedAt ? -1 : a.r.generatedAt > b.r.generatedAt ? 1 : 0));
  const ordered = usable.map((u) => u.r);
  const rows = new Map();
  for (const { r, rows: cleaned } of usable) {
    for (const c of cleaned) rows.set(`${r.person}\n${r.machine}\n${c.kind}\n${c.id}`, { person: r.person, machine: r.machine, row: c });
  }
  const people = new Map();
  const weeks = new Map();
  const total = emptySum();
  for (const { person, machine, row } of rows.values()) {
    if (!people.has(person)) people.set(person, { person, weeks: new Set(), ...emptySum() });
    const p = people.get(person);
    const week = row.week;
    p.weeks.add(week);
    addRow(p, row, machine);
    const wk = `${week}\n${person}`;
    if (!weeks.has(wk)) weeks.set(wk, { week, person, ...emptySum() });
    addRow(weeks.get(wk), row, machine);
    addRow(total, row, machine);
  }
  const coverage = new Map();
  for (const r of ordered) {
    for (const c of r.reviews) {
      if (!c || typeof c.repo !== 'string' || c.error) continue;
      coverage.set(str(c.repoId) || `name:${c.repo}`, { repo: c.repo, repoId: str(c.repoId), branch: str(c.branch), head: str(c.head), ...Object.fromEntries(COVERAGE_KEYS.map((k) => [k, num(c[k])])),
        reportedBy: r.person, machine: r.machine, reportedAt: r.generatedAt });
    }
  }
  const taskRows = [...rows.values()].filter((x) => x.row.kind === 'task').map((x) => asWorkRow(x.row));
  const t = finishSum(total);
  return {
    totals: { ...t, people: people.size, reports: ordered.length, machines: t.machines.length },
    people: [...people.values()].map(({ weeks: w, ...p }) => ({ ...finishSum(p), weeks: w.size })).sort((a, b) => b.activeMs - a.activeMs || (a.person < b.person ? -1 : 1)),
    weeks: [...weeks.values()].map(finishSum).sort((a, b) => (a.week < b.week ? 1 : a.week > b.week ? -1 : b.activeMs - a.activeMs || (a.person < b.person ? -1 : 1))),
    coverage: [...coverage.values()].sort((a, b) => b.files - a.files || (a.repo < b.repo ? -1 : 1)),
    kinds: workKinds(taskRows),
    skipped,
    reports: ordered.map((r) => ({ file: r.file, person: r.person, machine: r.machine, generatedAt: r.generatedAt, rows: r.rows.length,
      range: r.range && str(r.range.from) && str(r.range.to) ? { from: r.range.from, to: r.range.to } : null })),
  };
}
