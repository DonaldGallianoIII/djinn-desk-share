/**
 * The Test Bay ledger: one JSON line per test per run, append only, committed with the repo at
 * `.djinn/bay/ledger.jsonl` (plan 2026-11-28-test-bay, open call 1). Only the coordinator writes it,
 * so lanes never conflict on it. This module is the one home of the line format.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-ledger.test.mjs on Linux
 *
 * Line format (fixed by the plan, step S1):
 *   { test, group, ran_at, result, duration_ms, runner, commit, lane, deps: { path: sha256 },
 *     globals?: { path: sha256 } }
 * `test` is the test id (a node test file path, or a pytest node id `file::name`). `ran_at` is an ISO
 * time. `result` is one of LEDGER_RESULTS. `deps` maps each repo-relative file the test touched to the
 * sha256 of its content at the commit that was tested. `lane` is null for the merged tip. `globals`
 * (optional, added after the plan's format) maps every file a global input glob of the test's group
 * matched in the tested tree to its sha256, so the global input check compares hashes instead of
 * needing `commit` to be reachable. A line without it is still read; select falls back to `commit`.
 *
 * @interacts  reads and appends <repo>/.djinn/bay/ledger.jsonl; compactLedger rewrites it through a
 *             temp file and a rename. hashFile and hashDeps read files under a repo root. Callers:
 *             desk/bay/select.mjs (reads), the bay command (reads, appends). Nothing calls compactLedger
 *             yet; it is there for a coordinator to run by hand.
 * @deps       node:crypto, node:fs, node:path. No imports outside the standard library.
 * @complexity readLedger O(E), E ledger lines (about 2,400 tests times their kept runs on the largest
 *             repo we expect, so tens of thousands). latestByTest O(E). compactLedger O(E log E) for
 *             the time sort. hashDeps O(D * S), D dep paths (tens per test), S their sizes.
 * @alloc      per call: the parsed lines and the result maps. Nothing retained between calls.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LEDGER = {
  version: 1,
  relPath: path.join('.djinn', 'bay', 'ledger.jsonl'),
  keepPerTest: 200,              // compactLedger keeps this many dated lines per test by default
  hash: 'sha256',
  tempSuffix: '.compact-tmp',
};

/**
 * Results a line may carry. Only pass counts as a clean last run. A skipped test's body never ran, and
 * skips are mostly decided by the environment (a missing tool, another platform) that file capture
 * cannot see, so a skip is picked again next batch, like fail and error.
 */
export const LEDGER_RESULTS = ['pass', 'fail', 'error', 'skipped'];
const CLEAN_RESULTS = new Set(['pass']);

const REQUIRED_STRINGS = ['test', 'group', 'ran_at', 'result', 'runner'];

/** The ledger file of a repo's working tree. */
export function ledgerFile(top) { return path.join(top, LEDGER.relPath); }

/** True when a ledger line's result counts as a clean run. */
export function isClean(entry) { return CLEAN_RESULTS.has(entry?.result); }

/**
 * Check one line against the format. Returns null when it is good, or a plain sentence naming the
 * first bad field.
 */
export function entryProblem(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'a ledger line must be a JSON object';
  for (const k of REQUIRED_STRINGS) if (typeof e[k] !== 'string' || !e[k]) return `field "${k}" must be a non-empty string`;
  if (Number.isNaN(Date.parse(e.ran_at))) return `field "ran_at" is not a date: ${e.ran_at}`;
  if (!LEDGER_RESULTS.includes(e.result)) return `field "result" must be one of ${LEDGER_RESULTS.join(', ')}, got ${e.result}`;
  if (!Number.isFinite(e.duration_ms) || e.duration_ms < 0) return 'field "duration_ms" must be a number 0 or more';
  if (e.commit != null && typeof e.commit !== 'string') return 'field "commit" must be a string or null';
  if (e.lane != null && typeof e.lane !== 'string') return 'field "lane" must be a string or null';
  if (!e.deps || typeof e.deps !== 'object' || Array.isArray(e.deps)) return 'field "deps" must be an object of path to sha256';
  for (const [p, h] of Object.entries(e.deps)) if (typeof h !== 'string') return `field "deps" has a non-string hash for ${p}`;
  if (e.globals !== undefined) {
    if (!e.globals || typeof e.globals !== 'object' || Array.isArray(e.globals)) return 'field "globals" must be an object of path to sha256 when present';
    for (const [p, h] of Object.entries(e.globals)) if (typeof h !== 'string') return `field "globals" has a non-string hash for ${p}`;
  }
  return null;
}

/** Refuse a symlinked ledger: the ledger is committed, and a link could point writes anywhere. */
function refuseSymlink(file) {
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`refusing a symlinked ledger: ${file}`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/**
 * Every good line of a ledger file, in file order, plus a count of lines that did not parse or did not
 * fit the format. A missing file is an empty ledger.
 *
 * @complexity O(E), E lines.
 * @alloc      the text of the file and one object per line; returned to the caller.
 */
export function readLedger(file) {
  refuseSymlink(file);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return { entries: [], bad: 0, exists: false };
    throw err;
  }
  const entries = [];
  let bad = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { bad++; continue; }
    if (entryProblem(e)) { bad++; continue; }
    entries.push(e);
  }
  return { entries, bad, exists: true };
}

/** Keep only the fields of the format, in its order, so lines stay uniform. `globals` only when present. */
function normalize(e) {
  const out = {
    test: e.test, group: e.group, ran_at: e.ran_at, result: e.result, duration_ms: e.duration_ms,
    runner: e.runner, commit: e.commit ?? null, lane: e.lane ?? null, deps: e.deps,
  };
  if (e.globals !== undefined) out.globals = e.globals;
  return out;
}

/**
 * Append lines to a ledger file, creating its folder. Every line is checked first; one bad line
 * refuses the whole append with the field named, so a half batch never lands.
 *
 * @complexity O(N), N lines appended.
 * @alloc      one string for the batch; written in one appendFileSync call.
 */
export function appendLedger(file, entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  list.forEach((e, i) => {
    const problem = entryProblem(e);
    if (problem) throw new Error(`ledger line ${i + 1} of ${list.length}: ${problem}`);
  });
  if (!list.length) return 0;
  refuseSymlink(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, list.map((e) => JSON.stringify(normalize(e)) + '\n').join(''));
  return list.length;
}

/** Sort key: ran_at time, then file order, so a later line wins a tie. */
function byTime(a, b) { return Date.parse(a.e.ran_at) - Date.parse(b.e.ran_at) || a.i - b.i; }

/**
 * The latest line per test, by ran_at (a tie goes to the later line in the file).
 *
 * @complexity O(E), E lines.
 * @alloc      one Map of test id to line; returned.
 */
export function latestByTest(entries) {
  const latest = new Map();
  const at = new Map();
  entries.forEach((e) => {
    const t = Date.parse(e.ran_at);
    const prev = at.get(e.test);
    if (prev === undefined || t >= prev) { latest.set(e.test, e); at.set(e.test, t); }
  });
  return latest;
}

/** One test's lines, oldest first: the dated history `bay history` prints. */
export function historyFor(entries, test) {
  return entries.map((e, i) => ({ e, i })).filter((x) => x.e.test === test).sort(byTime).map((x) => x.e);
}

/**
 * Rewrite a ledger keeping the newest `keep` lines per test, in time order, and dropping lines that do
 * not fit the format. Written to a temp file and renamed over the old one, so a crash leaves either
 * the old ledger or the new one, never half of one.
 *
 * @complexity O(E log E), E lines, for the time sort.
 * @alloc      the parsed ledger and the kept lines; the temp file is renamed away or removed on error.
 */
export function compactLedger(file, keep = LEDGER.keepPerTest) {
  if (!Number.isInteger(keep) || keep < 1) throw new Error(`keep must be a whole number 1 or more, got ${keep}`);
  const { entries, bad, exists } = readLedger(file);
  if (!exists) return { kept: 0, dropped: 0 };
  const sorted = entries.map((e, i) => ({ e, i })).sort(byTime).map((x) => x.e);
  const seen = new Map();
  const keptRev = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const n = seen.get(sorted[i].test) || 0;
    if (n >= keep) continue;
    seen.set(sorted[i].test, n + 1);
    keptRev.push(sorted[i]);
  }
  const kept = keptRev.reverse();
  const tmp = file + LEDGER.tempSuffix;
  try {
    fs.writeFileSync(tmp, kept.map((e) => JSON.stringify(normalize(e)) + '\n').join(''));
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { kept: kept.length, dropped: entries.length - kept.length + bad };
}

/**
 * The repo-relative posix form of a path, or null when it is absolute or climbs out of the root.
 * Deps are always recorded under the repo root.
 */
export function repoRel(p) {
  if (typeof p !== 'string' || !p) return null;
  const s = p.replaceAll('\\', '/');
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  const norm = path.posix.normalize(s);
  if (norm === '..' || norm.startsWith('../') || norm === '.') return null;
  return norm;
}

/** sha256 of a file's bytes under a root, or null when it is missing, not a file, or outside the root. */
export function hashFile(root, rel) {
  const r = repoRel(rel);
  if (!r) return null;
  try {
    const abs = path.join(root, r);
    if (!fs.statSync(abs).isFile()) return null;
    return crypto.createHash(LEDGER.hash).update(fs.readFileSync(abs)).digest('hex');
  } catch { return null; }
}

/**
 * The deps object for a ledger line: each touched path (as an adapter's deps file lists them) to the
 * sha256 of its content now. Paths outside the root and files that no longer exist are left out.
 *
 * @complexity O(D * S), D paths, S their sizes.
 * @alloc      one object of D entries; returned.
 */
export function hashDeps(root, paths) {
  const deps = {};
  for (const p of [...new Set(paths)].sort()) {
    const r = repoRel(p);
    if (!r) continue;
    const h = hashFile(root, r);
    if (h) deps[r] = h;
  }
  return deps;
}
