/**
 * The per-person team report (plan 2026-11-22-team-audit, S8): one JSON file, schema
 * `report/1`, with a CSV beside it. Built from this machine's work log, the transcripts it
 * names (through worklog-join.mjs) and the review ledgers of the repos the Desk watches.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: blind reviewed once (Opus, 2026-11-22), HIGH and MEDIUM findings fixed; tested by tests/report.test.mjs on Linux
 *
 * What a report holds, and nothing more: counts, durations, times, token counts, estimated
 * cost, model names, repo and branch names, task ids, plan and step ids, agent names, and
 * the repo-relative paths of files agents read. A path outside the repo (it can name the
 * account, a client or a session folder) is written as REPORT.outsidePath and counted there.
 * A session row's id is an opaque hash, not the session id (which is the transcript's name).
 * No prompt or reply text, no code, no file contents, no task notes, no folder paths.
 * Fields are picked by name from each row, never copied whole, so a field added to the Work
 * rows later does not leak into reports.
 *
 * report/1 (a lead can rely on these names; a breaking change bumps the schema):
 *   schema, generatedAt, person, machine, range { from, to }, idleGapMin, charsPerToken,
 *   totals { sessions, tasks, tasksDone, activeMs, wallMs, calls, tokens { input, output,
 *            cacheRead, cacheWrite }, costUsd, unpricedCalls, states { open, done, no_stop, parked } },
 *   models { <model>: { calls, input, output, cacheRead, cacheWrite, costUsd, unpricedCalls } },
 *   rows [ { kind (task | session), id, state, plan, step, taskKind, outside, agent, repo, branch,
 *            start, stop, activeMs, wallMs, openMs, overlapped, calls, tokens, costUsd, unpricedCalls,
 *            models, reads { count, files, repeats, approxTokens, nonText, byPath [[path, reads]], pathsCut } } ],
 *   kinds [ { kind, tasks, avgReads, avgFiles, avgApproxTokens, common [ { path, tasks, share } ] } ],
 *   topFiles [ { path, tasks, reads } ],
 *   reviews [ { repo, repoId, branch, head, files, reviewed, changed, not_reviewed } | { repo, error } ]
 * A row is in the report when it overlaps [range.from, range.to): it started before the end
 * and had not stopped before the start (an open row has not stopped). Its numbers are the
 * whole row, so a long task is reported whole, and the Team tab keeps the newest copy.
 * Durations are ms. repoId is the repo's first commit, so two repos with one folder name
 * stay apart. `models` leaves out Claude Code's placeholder replies (model <synthetic>, no
 * tokens), which totals.calls counts: the per-model calls can sum to fewer than totals.calls.
 *
 * @interacts  reportCommand reads DESK_HOME/state/worklog.jsonl, state/repos.json, config.json,
 *             the transcripts of sessions seen in the range (or within the stale window before it),
 *             and each watched repo's .djinn/reviews.jsonl (git, on the repo's main worktree);
 *             writes the JSON and CSV to DESK_HOME/reports, --out, or team_folder (--publish),
 *             each through a temp file and a rename so a reader never sees half a report.
 * @deps       node:child_process, node:crypto, node:fs, node:os, node:path, ./config.mjs, ./worklog.mjs,
 *             ./worklog-join.mjs, ./reviews.mjs, ../static/work-csv.js.
 * @complexity buildReport O(R * P), R rows in range (a person's week is under a few hundred), P
 *             paths per task (capped at REPORT.pathsPerTaskMax); reportCommand adds the work
 *             log read (worklog-join.mjs) and one reviewStates per watched repo, O(F + E) each.
 * @alloc      the rows and the report object for the call; nothing retained.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, deskHome, loadConfig, stateDir, worklogFile } from './config.mjs';
import { readLog, gitFacts } from './worklog.mjs';
import { buildWork, createCallReader, transcriptsOf, loadRates, workKinds, kindOf, WORK_STATES, CHARS_PER_TOKEN } from './worklog-join.mjs';
import { reviewStates } from './reviews.mjs';
import { workCsv } from '../static/work-csv.js';

export const REPORT = {
  schema: 'report/1',
  defaultSince: '7d',
  pathsPerTaskMax: 500,     // [path, reads] pairs kept per row; a task that read more says pathsCut
  topFilesMax: 25,          // topFiles entries
  slugMax: 60,              // characters of a person or machine name kept in a file name
  gitTimeoutMs: 2000,
  outsidePath: '<outside the repo>',   // what a read path outside the repo becomes
  sessionIdHexChars: 16,    // hex characters of the hash that stands in for a session id
  topPerRow: 10,            // [path, reads] pairs the CSV's Top files column shows (as the Work tab)
};

const MS_PER_MIN = 60000;
const MS_PER_HOUR = 3600000;
const MS_PER_DAY = 86400000;
const SINCE_DAYS_RE = /^(\d{1,4})d$/;
const SINCE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_UTC_RE = /^(\d{4})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;   // what toISOString writes, years 0000 to 9999
const YEAR_MIN = 2000;    // a report time outside these years is a broken file, not work
const YEAR_MAX = 2999;
const REPORT_USAGE = 'usage: djinn-desk report [--since 7d|YYYY-MM-DD] [--out FILE] [--publish] [--person NAME]';
const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const MODEL_KEYS = ['calls', 'input', 'output', 'cacheRead', 'cacheWrite', 'costUsd', 'unpricedCalls'];

/** The start of the range: `7d` is seven days before `nowMs`; `2026-11-01` is that day's UTC midnight. null when unreadable. */
export function parseSince(arg, nowMs) {
  const d = SINCE_DAYS_RE.exec(arg || '');
  if (d) return nowMs - Number(d[1]) * MS_PER_DAY;
  if (SINCE_DATE_RE.test(arg || '')) {
    const t = Date.parse(`${arg}T00:00:00.000Z`);
    // Date.parse rolls 2026-02-30 over to March; a date that does not come back the same is refused.
    return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== arg ? null : t;
  }
  return null;
}

const ABSOLUTE_RE = /^(?:[A-Za-z]:)?[\\/]|^~|^\\\\/;   // /x, C:\x, C:/x, \\server\x, ~/x

/**
 * A read path as a report may carry it: repo-relative with forward slashes, or REPORT.outsidePath. The Work reader
 * makes a path relative when it sits in the session's folder; anything still absolute is outside the repo and can
 * name the account (a home or scratch folder), a client or a session, so it is never written out.
 */
export function reportPath(p) {
  if (!p) return REPORT.outsidePath;
  const s = String(p);
  if (ABSOLUTE_RE.test(s)) return REPORT.outsidePath;
  const fwd = s.split('\\').join('/');
  return fwd.split('/').includes('..') ? REPORT.outsidePath : fwd;
}

/** The opaque id a session row carries in a report: stable (so the Team tab can count it once), not the session id. */
export function sessionRowId(id) {
  return `session-${crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, REPORT.sessionIdHexChars)}`;
}

function pick(obj, keys) { const o = {}; for (const k of keys) o[k] = obj && obj[k] != null ? obj[k] : 0; return o; }

/** One Work row as a report row: named fields only (no person, host, folder, session id or list, note). */
export function reportRow(r) {
  const merged = new Map();   // several outside paths fold into one entry
  for (const [p, n] of r.reads.all || r.reads.top || []) { const k = reportPath(p); merged.set(k, (merged.get(k) || 0) + n); }
  const all = [...merged.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const models = {};
  for (const [m, v] of Object.entries(r.models || {})) models[m] = pick(v, MODEL_KEYS);
  return {
    kind: r.kind, id: r.kind === 'session' ? sessionRowId(r.id) : r.id, state: r.state, plan: r.plan || null, step: r.step || null,
    taskKind: r.kind === 'task' ? kindOf(r) : null, outside: !!r.outside, agent: r.who || null,
    repo: r.repo || null, branch: r.branch || null, start: r.start, stop: r.stop || null,
    activeMs: r.activeMs, wallMs: r.wallMs, openMs: r.openMs, overlapped: !!r.overlapped,
    calls: r.calls, tokens: pick(r.tokens, TOKEN_KEYS), costUsd: r.costUsd, unpricedCalls: r.unpricedCalls, models,
    reads: { count: r.reads.count, files: r.reads.files, repeats: r.reads.repeats, approxTokens: r.reads.approxTokens, nonText: r.reads.nonText,
      byPath: all.slice(0, REPORT.pathsPerTaskMax), pathsCut: all.length > REPORT.pathsPerTaskMax },
  };
}

/** A report row in the shape worklog-join's workKinds and work-csv's workCsv read. */
export function asWorkRow(row, person = null) {
  const byPath = row.reads.byPath || [];
  return { ...row, who: row.agent, user: person, reads: { ...row.reads, top: byPath.slice(0, REPORT.topPerRow), paths: byPath.map(([p]) => p) } };
}

/** Add model shares into `into`. */
export function addModels(into, models) {
  for (const [m, v] of Object.entries(models || {})) {
    if (!into[m]) into[m] = pick({}, MODEL_KEYS);
    for (const k of MODEL_KEYS) into[m][k] += v[k] || 0;
  }
  return into;
}

/** Files read across the task rows: in how many tasks, and how many reads in all; most tasks first. */
export function topFiles(rows, max = REPORT.topFilesMax) {
  const by = new Map();
  for (const r of rows) {
    if (r.kind !== 'task') continue;
    for (const [p, n] of r.reads.byPath || []) {
      if (!by.has(p)) by.set(p, { path: p, tasks: 0, reads: 0 });
      const f = by.get(p); f.tasks++; f.reads += n;
    }
  }
  return [...by.values()].sort((a, b) => b.tasks - a.tasks || b.reads - a.reads || (a.path < b.path ? -1 : 1)).slice(0, max);
}

/** Rows that overlap [from, to): started before `to`, and still open or stopped at or after `from`. */
export function rowsInRange(rows, from, to) {
  return rows.filter((r) => Date.parse(r.start) < to && (r.stop == null || Date.parse(r.stop) >= from));
}

/**
 * The report object. `rows` are Work rows (buildWork); `reviews` the coverage list (reviewCoverage). `now`, `from`
 * and `to` are epoch ms passed in; nothing here reads the clock.
 */
export function buildReport({ rows, reviews = [], person, machine, from, to, now }) {
  const src = rowsInRange(rows, from, to);
  const inRange = src.map((r) => reportRow(r));
  const totals = { sessions: 0, tasks: 0, tasksDone: 0, activeMs: 0, wallMs: 0, calls: 0, tokens: pick({}, TOKEN_KEYS), costUsd: 0, unpricedCalls: 0,
    states: Object.fromEntries(Object.keys(WORK_STATES).map((k) => [k, 0])) };
  const sessions = new Set();
  const models = {};
  for (const [i, r] of inRange.entries()) {
    for (const s of src[i].sessions || []) sessions.add(s);
    if (r.kind === 'task') { totals.tasks++; if (r.state === 'done') totals.tasksDone++; totals.states[r.state] = (totals.states[r.state] || 0) + 1; }
    totals.activeMs += r.activeMs; totals.wallMs += r.wallMs; totals.calls += r.calls; totals.costUsd += r.costUsd; totals.unpricedCalls += r.unpricedCalls;
    for (const k of TOKEN_KEYS) totals.tokens[k] += r.tokens[k];
    addModels(models, r.models);
  }
  totals.sessions = sessions.size;
  const kinds = workKinds(inRange.map((r) => asWorkRow(r)));
  return {
    schema: REPORT.schema, generatedAt: new Date(now).toISOString(), person, machine,
    range: { from: new Date(from).toISOString(), to: new Date(Math.min(to, now)).toISOString() },
    idleGapMin: CONFIG.idleGapMin, charsPerToken: CHARS_PER_TOKEN,
    totals, models, rows: inRange, kinds, topFiles: topFiles(inRange), reviews,
  };
}

/** The report as CSV: the Work tab's columns, one line per row in the report. */
export function reportCsv(report) {
  return workCsv(report.rows.map((r) => asWorkRow(r, report.person)), WORK_STATES, report.charsPerToken);
}

/** A time a report/1 file may carry: ISO 8601 UTC as toISOString writes it, in a sane year. */
function isoTime(v) {
  const m = typeof v === 'string' ? ISO_UTC_RE.exec(v) : null;
  return !!m && Number(m[1]) >= YEAR_MIN && Number(m[1]) <= YEAR_MAX && !Number.isNaN(Date.parse(v));
}

/**
 * A file the Team tab may read: schema report/1 with the fields it adds up. Returns null when fine, else why not.
 * Team folder files come from other people's machines, so nothing is trusted that this does not check.
 */
export function reportProblem(r) {
  if (!r || typeof r !== 'object') return 'not a JSON object';
  if (r.schema !== REPORT.schema) return `schema is ${JSON.stringify(r.schema ?? null)}, not ${REPORT.schema}`;
  if (typeof r.person !== 'string' || !r.person) return 'no person';
  if (typeof r.machine !== 'string' || !r.machine) return 'no machine';
  if (!isoTime(r.generatedAt)) return 'generatedAt is not an ISO UTC time';
  if (!Array.isArray(r.rows) || !Array.isArray(r.reviews)) return 'rows or reviews missing';
  for (const row of r.rows) {
    if (!row || typeof row.id !== 'string' || !isoTime(row.start)) return 'a row without an id or an ISO UTC start time';
    if (!Number.isFinite(row.activeMs) || !Number.isFinite(row.wallMs) || !Number.isFinite(row.costUsd) || !row.tokens || !row.reads) return `row ${row.id}: counts missing`;
  }
  return null;
}

function slug(s) {
  const out = String(s || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, REPORT.slugMax);
  return out || 'unknown';
}

/** `<person>-<machine>-<yyyy-mm-dd>.json`, the name --publish writes under (a second run the same UTC day replaces the first). */
export function reportFileName(person, machine, nowMs) {
  return `${slug(person)}-${slug(machine)}-${new Date(nowMs).toISOString().slice(0, 10)}.json`;
}

function gitOut(top, args) {
  const r = spawnSync('git', ['--no-optional-locks', '-C', top, ...args], { encoding: 'utf8', timeout: REPORT.gitTimeoutMs, windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Review coverage for each watched repo: { repo, repoId, branch, head, files, reviewed, changed, not_reviewed } or
 * { repo, error }. Measured on the repo's main worktree (the first `git worktree list` names) when it still exists,
 * else on the folder given. repoId is the repo's first commit. A folder that is gone is named with an error, not dropped.
 */
export function reviewCoverage(tops) {
  const out = [];
  for (const given of tops) {
    if (!fs.existsSync(given)) { out.push({ repo: path.basename(given), error: 'watched folder no longer exists' }); continue; }
    const main = ((gitOut(given, ['worktree', 'list', '--porcelain']) || '').split('\n')[0] || '').replace(/^worktree /, '');
    const top = main && fs.existsSync(main) ? main : given;
    const facts = gitFacts(top);
    const repo = facts.repo || path.basename(top);
    try {
      const r = reviewStates(top);
      const roots = (gitOut(top, ['rev-list', '--max-parents=0', 'HEAD']) || '').split('\n').filter(Boolean).sort();
      out.push({ repo, repoId: roots[0] || null, branch: facts.branch, head: gitOut(top, ['rev-parse', 'HEAD']), files: r.files.length, ...r.counts });
    } catch { out.push({ repo, error: 'review state unreadable (not a git repo, or git failed)' }); }
  }
  return out.sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0));
}

/** The person a report is about: --person, else the global git user name, else the most frequent person in the rows. */
function personOf(flag, rows) {
  if (flag) return flag;
  const g = spawnSync('git', ['config', '--global', 'user.name'], { encoding: 'utf8', timeout: REPORT.gitTimeoutMs, windowsHide: true });
  if (g.status === 0 && g.stdout.trim()) return g.stdout.trim();
  const n = new Map();
  for (const r of rows) if (r.user) n.set(r.user, (n.get(r.user) || 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'unknown';
}

/** Write a file through a temp name and a rename, so a Team tab reading the folder never parses half of it. */
function writeWhole(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function watchedRepos() {
  try { const r = JSON.parse(fs.readFileSync(path.join(stateDir(), 'repos.json'), 'utf8')); return Array.isArray(r) ? r.filter((x) => typeof x === 'string') : []; } catch { return []; }
}

/**
 * Run `djinn-desk report ...`. Returns { code, out, warn } for the CLI to print. `now` is the ISO time of the call.
 * opts.log, opts.rates and opts.repos are for tests (a log file, a rate table file, the repo folders to cover).
 */
export async function reportCommand(argv, { now, log = worklogFile(), rates = loadConfig().rates, repos = null } = {}) {
  const VALUED = ['--since', '--out', '--person'];
  const known = new Set([...VALUED, '--publish']);
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!known.has(a)) return { code: 2, out: [], warn: [a.startsWith('--') ? `unknown option ${a}` : `unexpected ${a}`, REPORT_USAGE] };
    if (a in values || (a === '--publish' && argv.indexOf(a) !== i)) return { code: 2, out: [], warn: [`${a} given twice`, REPORT_USAGE] };
    if (!VALUED.includes(a)) continue;
    const v = argv[i + 1];
    if (v == null || v.startsWith('--')) return { code: 2, out: [], warn: [`${a} needs a value`, REPORT_USAGE] };
    values[a] = v;
    i++;
  }
  const flag = (name) => values[name] ?? null;
  if (flag('--out') && !/\.json$/i.test(flag('--out'))) return { code: 2, out: [], warn: ['--out names the JSON file and must end in .json (the CSV goes beside it)'] };
  const nowMs = Date.parse(now);
  const since = flag('--since') || REPORT.defaultSince;
  const from = parseSince(since, nowMs);
  if (from == null) return { code: 2, out: [], warn: [`--since ${since}: give a number of days (7d) or a date (2026-11-01)`] };
  const cfg = loadConfig();
  const publish = argv.includes('--publish');
  if (publish && !cfg.teamFolder) return { code: 2, out: [], warn: [`no team_folder set. Add "team_folder": "<shared folder>" to ${path.join(deskHome(), 'config.json')}, or run the installer again and give one`] };
  if (publish && argv.includes('--out')) return { code: 2, out: [], warn: ['--publish and --out both name where to write; pick one'] };

  const entries = readLog(log);
  const reader = createCallReader();
  // Only sessions seen in the range, or within the stale window before it, can own a row that overlaps it.
  const staleMs = CONFIG.sessionStaleHours * MS_PER_HOUR;
  const live = new Set(entries.filter((e) => e.session && Date.parse(e.t) >= from - staleMs).map((e) => e.session));
  await reader.load(transcriptsOf(entries.filter((e) => live.has(e.session))));
  const { rows } = buildWork(entries, { now: nowMs, idleGapMs: CONFIG.idleGapMin * MS_PER_MIN, staleMs, rates: loadRates(rates), calls: reader.get, reads: reader.reads });
  const report = buildReport({ rows, reviews: reviewCoverage(repos || watchedRepos()), person: personOf(flag('--person'), rows), machine: os.hostname(), from, to: nowMs + 1, now: nowMs });
  const name = reportFileName(report.person, report.machine, nowMs);
  const jsonFile = publish ? path.join(cfg.teamFolder, name) : path.resolve(flag('--out') || path.join(deskHome(), 'reports', name));
  const csvFile = jsonFile.replace(/\.json$/i, '') + '.csv';
  for (const [file, text] of [[jsonFile, JSON.stringify(report, null, 1) + '\n'], [csvFile, reportCsv(report)]]) {
    try { writeWhole(file, text); } catch (e) { return { code: 1, out: [], warn: [`could not write ${file}: ${e.code || e.message}`] }; }
  }
  const t = report.totals;
  const hours = (ms) => (ms / MS_PER_HOUR).toFixed(1);
  return { code: 0, warn: [], out: [
    `report ${REPORT.schema} for ${report.person} on ${report.machine}, since ${report.range.from.slice(0, 10)}: ${t.tasks} task(s), ${t.tasksDone} done, ${hours(t.activeMs)} h active, ${t.tokens.output} output tokens, est. $${t.costUsd.toFixed(2)}${t.unpricedCalls ? ` + ${t.unpricedCalls} unpriced call(s)` : ''}, ${report.reviews.length} repo(s) of review coverage`,
    `wrote ${jsonFile}`, `wrote ${csvFile}`,
  ] };
}
