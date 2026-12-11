#!/usr/bin/env node
/**
 * `djinn-desk bay`: plan a test batch, run it on the runner the user picked, write fix briefs, and
 * show one test's dated history (plan 2026-11-28-test-bay, step S6).
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-cli.test.mjs on Linux with the local runner and node tests.
 *         The pytest shard path and the ssh runner through this command are untested here; gcp-spot is
 *         tested in dry run only.
 *
 *   bay plan [--lanes A B ...] [--base REF] [--group G] [--verbose]
 *   bay run --runner local|ssh|gcp-spot --yes [--lanes A B ...] [--base REF] [--group G] [--guard-ok] [--dry-run]
 *   bay briefs <run id>
 *   bay history <test id>
 *   bay mark-lane <worktree> ...
 *
 * Targets: with --lanes, each lane branch is one target (tested on its own commit) and the merged tip is
 * one more (base plus every lane merged in order, in a throwaway checkout). With no lanes the one target
 * is the base commit itself, called the tip. Every target is checked out as a shared clone
 * (`git clone --shared`, objects borrowed from the repo) under a temp folder, never as a registered git
 * worktree, so the Desk never lists them as lanes and an interrupted run leaves no worktree entry behind.
 * Selection and dep hashing run there, so the coordinator's own checkout is never changed apart from the
 * ledger, the run records and the briefs.
 *
 * Each target is judged by its own ledger lines: a lane by the lines of that lane, the merged tip and the
 * tip by the lines with no lane. A test file with no line in that scope falls back to the scope with the
 * newest line for it. A pytest id that did not come back from the newest run of its file in that scope is
 * gone (renamed or deleted) and is no longer known.
 *
 * A failure on the merged tip of a test that did not fail on any lane in the same run is a merge failure.
 * It goes in its own brief and is never blamed on a lane.
 *
 * The guard (open call 4): it trips when one target selects over guard.max_share of its known tests, when
 * there is no ledger yet, or when the whole batch (every target added up) runs more than
 * guard.batch_max_share of one full suite. `bay run` then refuses until the coordinator has asked the user.
 * "No ledger yet" is passed only with --group G (one group at a time); every other trip only with
 * --guard-ok (a big batch the user said yes to), --group or not.
 *
 * Shards: node groups run each file through "$BAY_ADAPTERS/node-shard.mjs" (desk/bay/adapters, which runs
 * `node --test <file>` with V8 coverage); the group's command is not used for node in v1. pytest groups run
 * the group's command with {tests} filled by whole test files (a selected test runs its whole file, so a
 * test added beside it is found and a renamed id is never passed to pytest; every other known id of that
 * file is selected too, reason "runs with its file", so the guards and the estimate count what runs; a
 * pytest command without {tests} is refused, never appended to), `-p pytest_bay` added when
 * missing, `--rootdir` and `--bay-root` set to the checkout (a pytest.ini in a subfolder would otherwise
 * make node ids relative to that folder), "$BAY_ADAPTERS" put on PYTHONPATH, JUnit and deps written into
 * $BAY_RESULTS. The runner sets BAY_ADAPTERS and BAY_CHECKOUT on the machine that runs the shard; the ssh
 * and gcp-spot runners copy the adapters folder there.
 *
 * Briefs: one folder per target with failures, `.djinn/bay/briefs/<run id>/<target id>/`, shaped like a
 * djinn audit folder: `context.md` (merge_base is the tested commit) and `fixes/<target id>.md`. A lane
 * brief is dispatched from a checkout of that lane's branch with `/djinn:dispatch --no-tests --no-review`,
 * so dispatch's landing lane never runs the full suite; Test Bay reruns the tests.
 *
 * Lanes: `bay mark-lane <worktree>` writes the lane marker the lane hook reads (claude/hooks/
 * guard-lane-tests.py): `djinn-lane` in the worktree's own git folder, which is never committed and which
 * no working tree command touches, and the worktree's real path in the coordinator-owned lane list
 * (./lanes.mjs, outside every worktree), so a lane cannot unmark itself by rewriting its own .git pointer.
 * To unmark a lane, the coordinator deletes that file by hand and drops the path from the list.
 *
 * Run record `.djinn/bay/runs/<id>.json` (format bay-run/1, read by the Desk tab):
 *   { format, id, started_at, stopped_at, runner, dry_run, base: { ref, commit }, runner_record,
 *     merge: { ok, conflict_lane } | null,
 *     targets: [{ id, kind: lane|merge|tip, lane, ref, commit, selected, skipped, changed_files,
 *                 counts: { pass, fail, error, skipped } }],
 *     tests: [{ test, group, target, lane, kind, result, duration_ms, reason, why, merge_failure, message }],
 *     totals: { known, selected, pass, fail, error, skipped_results, not_selected, merge_failures },
 *     estimate: <the chosen runner's estimate line>, guard: { tripped, why, accepted_by } }
 * No absolute paths and no user names are stored in it: failure messages and runner_record go through
 * makeScrubber first (the checkout, home and temp folders and the login name become <checkout>, <home>,
 * <tmp> and <user>; an ssh host's user@ becomes <user>@), and briefs scrub the messages again.
 *
 * @interacts  runs git in the repo (rev-parse, clone --shared under a temp folder, checkout and merge inside
 *             those throwaway clones, bundle create, diff, ls-files, worktree prune at cleanup); reads
 *             .djinn/bay.json and the ledger; appends to .djinn/bay/ledger.jsonl; writes
 *             .djinn/bay/runs/<id>.json and .djinn/bay/briefs/<id>/<target>/{context.md,fixes/*.md}; starts
 *             the chosen runner (./runners), which spawns the shards. With ctx.signals, listens for SIGINT,
 *             SIGTERM and SIGHUP during the command and releases the runner and the checkouts on one
 *             (releaseOnSignal). mark-lane writes <git dir>/djinn-lane
 *             in a worktree, adds its path to <desk home>/state/djinn-lanes.json (./lanes.mjs), and adds
 *             the older in-tree markers to the repo's info/exclude.
 * @deps       node:child_process, node:fs, node:os, node:path, ./config.mjs, ./ledger.mjs, ./select.mjs,
 *             ./estimate.mjs, ./runners/index.mjs, ./runners/ssh.mjs (shq), ./lanes.mjs, ./adapters/node-shard.mjs
 *             (nodeJunit, re-exported).
 * @complexity plan: O(T * (E + F + K * D)) for E ledger lines, T targets (lanes plus one, tens), F tracked
 *             files per target (thousands, one ls-files each), K known tests, D deps each; plus T shared clones.
 *             run: the plan plus the runner's work plus O(R) to parse R result rows and O(R * D * S) to hash
 *             deps of size S, plus O(T * F) to list and hash each target's global input files once per group.
 *             briefs: O(R). history: O(E) ledger lines.
 * @alloc      per call: one temp folder of T clones and T bundles, removed in a finally or on a signal,
 *             once; the parsed ledger; the selection rows and result rows; the run record; one listener
 *             per signal while the command runs. Nothing retained between calls.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BAY_CONFIG, loadBayConfig } from './config.mjs';
import { appendLedger, hashDeps, hashFile, historyFor, isClean, latestByTest, ledgerFile, readLedger } from './ledger.mjs';
import { globalInputHashes, globToRegex, guardBatch, guardFullSuite, REASONS, select, shortDate } from './select.mjs';
import { estimate } from './estimate.mjs';
import { runnerFor, runnerNames } from './runners/index.mjs';
import { shq } from './runners/ssh.mjs';
import { addLane, lanesFile as defaultLanesFile } from './lanes.mjs';
import { nodeJunit } from './adapters/node-shard.mjs';

export { nodeJunit };

export const BAY_CLI = {
  format: 'bay-run/1',
  runsDir: path.join('.djinn', 'bay', 'runs'),
  briefsDir: path.join('.djinn', 'bay', 'briefs'),
  djinnPrefix: '.djinn/',          // the bay's own files (config, ledger, runs) never count as untested edits
  dirtyShow: 3,                    // uncommitted paths named in the plan's warning
  briefFixesDir: 'fixes',
  briefContext: 'context.md',
  laneMarker: 'djinn-lane',        // in a worktree's own git folder; guard-lane-tests.py reads the same name
  laneExclude: ['.djinn/lane', '.djinn/bay/allow-tests'],  // older in-tree markers, kept out of git add -A
  shortSha: 7,
  messageChars: 400,               // a failure message kept in the run record and the brief
  verboseSkipShow: 50,             // skip lines listed with --verbose, per target
  runLinesShow: 40,                // selected lines listed per target in plan output
  gitMaxBuffer: 64 * 1024 * 1024,
  mergeIdent: ['-c', 'user.name=djinn-bay', '-c', 'user.email=bay@localhost'],
  briefPrefix: 'BAY',
  zoneSuffix: '-a',                // a region with no zone in bay.json gets its first zone
  msPerSecond: 1000,
  idCollisionMax: 100,
  pctScale: 100,
  resultWords: { pass: 'PASS', fail: 'FAIL', error: 'ERROR', skipped: 'SKIPPED' },
  pytestIdSep: '::',
  safeName: /^[\w.-]+$/,          // a run id or target id that may name a folder; "." and ".." are refused too
  signals: ['SIGINT', 'SIGTERM', 'SIGHUP'],   // each tears down the runner and removes the checkouts, once
  signalExitBase: 128,             // a process stopped by signal N exits 128 + N (130, 143, 129)
};

/** Tokens a scrubbed message carries in place of a path or a name. */
export const SCRUB = {
  checkout: '<checkout>',
  home: '<home>',
  tmp: '<tmp>',
  user: '<user>',
  userMinChars: 3,                 // a shorter login name is too likely to be an ordinary word to replace
  minPathChars: 2,                 // "/" alone is never replaced
};

/** The login name, or '' when the platform cannot say. */
function loginName() {
  try { return os.userInfo().username || ''; } catch { return process.env.USER || process.env.LOGNAME || ''; }
}

/**
 * A function that scrubs one string for a committed record or brief (P1 MEDIUM-6): each checkout path
 * becomes <checkout>, the temp folder <tmp>, the home folder <home> (also any /home/<name>, /Users/<name>
 * or C:\Users\<name>, as a remote runner's paths are), and the login name <user> where it stands as a
 * word of its own. Longer paths go first, so a checkout under the temp folder is <checkout>, not <tmp>/...
 *
 * @param opts  { checkouts, home, tmp, user }; home, tmp and user default to this machine's
 * @interacts  reads os.homedir, os.tmpdir, os.userInfo and the realpath of each path once. Writes nothing.
 * @complexity building O(P) for P paths; each call O(L * P) for a string of length L.
 * @alloc      the path list and one regex per kind, kept by the returned closure.
 */
export function makeScrubber({ checkouts = [], home = os.homedir(), tmp = os.tmpdir(), user = loginName() } = {}) {
  const variants = (p) => {
    const out = new Set([p]);
    try { out.add(fs.realpathSync(p)); } catch { /* gone or never there: the plain form is enough */ }
    return [...out].filter((v) => typeof v === 'string' && v.length >= SCRUB.minPathChars);
  };
  const literal = [
    ...checkouts.filter(Boolean).flatMap((p) => variants(p).map((v) => [v, SCRUB.checkout])),
    ...(tmp ? variants(tmp).map((v) => [v, SCRUB.tmp]) : []),
    ...(home ? variants(home).map((v) => [v, SCRUB.home]) : []),
  ].sort((a, b) => b[0].length - a[0].length);
  const anyHome = /(?:\/home|\/Users|[A-Za-z]:\\Users)[\\/][^\\/\s'"<>]+/g;
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const userRe = user && user.length >= SCRUB.userMinChars ? new RegExp(`(?<![A-Za-z0-9_])${esc(user)}(?![A-Za-z0-9_])`, 'g') : null;
  return (s) => {
    if (typeof s !== 'string' || !s) return s;
    let out = s;
    for (const [p, token] of literal) out = out.split(p).join(token);
    out = out.replace(anyHome, SCRUB.home);
    return userRe ? out.replace(userRe, SCRUB.user) : out;
  };
}

/**
 * Every string inside a value through scrub, and an ssh `host` of the form user@host as <user>@host.
 * Used on runner_record, whose shape each runner owns.
 *
 * @complexity O(N) over the N values inside.
 * @alloc      a scrubbed copy; the input is not changed.
 */
export function scrubDeep(value, scrub) {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, scrub));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k,
    k === 'host' && typeof v === 'string' ? scrub(v.replace(/^[^@\s]+@/, `${SCRUB.user}@`)) : scrubDeep(v, scrub)]));
}

/** True when s may name one folder or file: the safe-name characters, and never "." or "..". */
export function isSafeName(s) {
  return typeof s === 'string' && BAY_CLI.safeName.test(s) && s !== '.' && s !== '..';
}

/**
 * Refuse a brief path unless it resolves inside `<top>/.djinn/bay/briefs` and no folder on the way there
 * from top is a symlink (a committed link could point the write anywhere). Throws with the path named.
 *
 * @interacts  lstats each existing folder from top down to the path's parent. Writes nothing.
 * @complexity O(P), P path parts (under ten).
 * @alloc      the split path parts.
 */
function refuseOutsideBriefs(top, p) {
  const root = path.join(top, BAY_CLI.briefsDir);
  const rel = path.relative(root, p);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`refusing a brief path outside ${BAY_CLI.briefsDir}: ${p}`);
  let at = top;
  for (const part of path.relative(top, path.dirname(p)).split(path.sep)) {
    at = path.join(at, part);
    let st;
    try { st = fs.lstatSync(at); } catch { break; /* not made yet: mkdir makes plain folders from here */ }
    if (st.isSymbolicLink()) throw new Error(`refusing a symlinked folder on a brief path: ${path.relative(top, at)}`);
  }
}

const USAGE = [
  'usage: djinn-desk bay plan [--lanes A B ...] [--base REF] [--group G] [--verbose]',
  '       djinn-desk bay run --runner local|ssh|gcp-spot --yes [--lanes A B ...] [--base REF] [--group G] [--guard-ok] [--dry-run]',
  '       djinn-desk bay briefs <run id>',
  '       djinn-desk bay history <test id>',
  '       djinn-desk bay mark-lane <worktree> ...',
].join('\n');

// ---------------------------------------------------------------------------------------------- args

/** Parse argv after the verb. --lanes takes every word up to the next flag, and also splits on commas. */
export function parseBayArgs(argv) {
  const o = { lanes: [], positional: [], yes: false, guardOk: false, dryRun: false, verbose: false, runner: null, base: 'HEAD', group: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lanes') { while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) o.lanes.push(...argv[++i].split(',').filter(Boolean)); }
    else if (a === '--runner') o.runner = argv[++i] ?? null;
    else if (a === '--base') o.base = argv[++i] ?? 'HEAD';
    else if (a === '--group') o.group = argv[++i] ?? null;
    else if (a === '--yes') o.yes = true;
    else if (a === '--guard-ok') o.guardOk = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--verbose') o.verbose = true;
    else o.positional.push(a);
  }
  return o;
}

// ---------------------------------------------------------------------------------------------- git

function git(cwd, args, opts = {}) {
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args],
    { encoding: 'utf8', maxBuffer: BAY_CLI.gitMaxBuffer, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function gitOk(cwd, args) {
  try { git(cwd, args); return true; } catch { return false; }
}

function repoTop(cwd) {
  try { return git(cwd, ['rev-parse', '--show-toplevel']); } catch { throw new Error(`not inside a git repo: ${cwd}`); }
}

function commitOf(cwd, ref) {
  try { return git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); } catch { throw new Error(`not a commit: ${ref}`); }
}

const short = (sha) => (sha ? sha.slice(0, BAY_CLI.shortSha) : '(none)');
const slug = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'x';

// ---------------------------------------------------------------------------------------------- targets

/**
 * Check out every target as a shared clone (detached at its commit) under a new temp folder. A shared clone
 * is not a registered worktree, so `git worktree list` and the Desk never see it. Returns { tmp, base,
 * targets, merge, cleanup }. cleanup removes the folder; callers run it in a finally.
 */
function checkoutTargets(top, o, tmpRoot = os.tmpdir()) {
  const baseCommit = commitOf(top, o.base);
  const tmp = fs.mkdtempSync(path.join(tmpRoot, 'djinn-bay-cli-'));
  const made = [];
  const add = (dir, commit) => {
    git(top, ['clone', '-q', '--shared', '--no-checkout', '--no-tags', top, dir]);
    git(dir, ['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', commit]);
  };
  const cleanup = () => {
    for (const dir of made) { try { git(top, ['worktree', 'remove', '--force', dir]); } catch { /* removed with the folder below */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
    try { git(top, ['worktree', 'prune']); } catch { /* nothing to prune */ }
  };
  try {
    const targets = [];
    const seen = new Set();
    for (const lane of o.lanes) {
      const commit = commitOf(top, lane);
      let id = `lane-${slug(lane)}`;
      while (seen.has(id)) id += '-2';
      seen.add(id);
      const dir = path.join(tmp, id);
      add(dir, commit);
      const changed = git(top, ['diff', '--name-only', '--no-renames', `${baseCommit}...${commit}`]).split('\n').filter(Boolean);
      targets.push({ id, kind: 'lane', lane, ref: lane, commit, dir, changed_files: changed });
    }
    let merge = null;
    if (o.lanes.length) {
      const dir = path.join(tmp, 'merge');
      add(dir, baseCommit);
      merge = { ok: true, conflict_lane: null };
      for (const t of targets) {
        try { git(dir, [...BAY_CLI.mergeIdent, 'merge', '-q', '--no-edit', '--no-ff', t.commit]); } catch {
          try { git(dir, ['merge', '--abort']); } catch { /* nothing to abort */ }
          merge = { ok: false, conflict_lane: t.lane };
          break;
        }
      }
      if (merge.ok) {
        const changed = [...new Set(targets.flatMap((t) => t.changed_files))].sort();
        targets.push({ id: 'merge', kind: 'merge', lane: null, ref: 'merged tip', commit: git(dir, ['rev-parse', 'HEAD']), dir, changed_files: changed });
      }
    } else {
      const dir = path.join(tmp, 'tip');
      add(dir, baseCommit);
      targets.push({ id: 'tip', kind: 'tip', lane: null, ref: o.base, commit: baseCommit, dir, changed_files: [] });
    }
    return { tmp, base: { ref: o.base, commit: baseCommit }, targets, merge, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------- known tests

/**
 * The line each test is judged by on one target. Lines are grouped by test file and by scope (the lane;
 * null for the merged tip and the tip). A line's dep hashes come from the tree it ran on, so:
 *  - a file with lines in the target's own scope is judged by those: each test by its newest own line;
 *  - a file with none (the lane never ran it) takes its tests from the scope with the newest line for the
 *    file, and judges each by a pass line from any scope whose every dep hashes the same in `dir` now
 *    (the same inputs passed before), else by that scope's newest line.
 * Inside the chosen scope, a pytest id older than the newest run of its file did not come back from that
 * run: it was renamed or deleted, so it is left out (a whole file always runs, so every live id of the
 * file has a line from that run).
 *
 * @param ledger  ledger lines, any order
 * @param lane    the target's lane, or null
 * @param dir     the target's checkout, for the dep hash match; without it the fallback is the newest line
 * @returns Map of test id to its line
 * @complexity O(E + E * D) for E ledger lines and D deps per line (each distinct path hashed once).
 * @alloc      maps of files, scopes and tests, one entry per line at most; a hash cache; the returned map.
 */
export function scopedLatest(ledger, lane = null, dir = null) {
  const want = lane ?? null;
  const byFile = new Map();   // file -> Map(scope -> Map(test -> line))
  const passes = new Map();   // test -> its pass lines, every scope
  for (const e of ledger) {
    if (isClean(e)) { if (!passes.has(e.test)) passes.set(e.test, []); passes.get(e.test).push(e); }
    const file = e.test.split(BAY_CLI.pytestIdSep)[0];
    const scope = e.lane ?? null;
    if (!byFile.has(file)) byFile.set(file, new Map());
    const scopes = byFile.get(file);
    if (!scopes.has(scope)) scopes.set(scope, new Map());
    const tests = scopes.get(scope);
    const prev = tests.get(e.test);
    if (!prev || Date.parse(e.ran_at) >= Date.parse(prev.ran_at)) tests.set(e.test, e);
  }
  const newest = (lines) => Math.max(...[...lines.values()].map((e) => Date.parse(e.ran_at)));
  const hashes = new Map();
  const hashNow = (p) => { if (!hashes.has(p)) hashes.set(p, hashFile(dir, p)); return hashes.get(p); };
  const matchesNow = (e) => {
    const deps = Object.entries(e.deps || {});
    return deps.length > 0 && deps.every(([p, h]) => hashNow(p) === h);
  };
  const out = new Map();
  for (const scopes of byFile.values()) {
    const own = scopes.get(want);
    const pick = own || [...scopes.values()].reduce((a, b) => (newest(b) > newest(a) ? b : a));
    const ids = [...pick.values()].filter((e) => e.test.includes(BAY_CLI.pytestIdSep));
    const fileNewest = ids.length ? Math.max(...ids.map((e) => Date.parse(e.ran_at))) : null;
    for (const e of pick.values()) {
      if (e.test.includes(BAY_CLI.pytestIdSep) && Date.parse(e.ran_at) < fileNewest) continue;
      let judge = e;
      if (!own && dir) {
        const same = (passes.get(e.test) || []).filter(matchesNow).sort((a, b) => Date.parse(b.ran_at) - Date.parse(a.ran_at))[0];
        if (same) judge = same;
      }
      out.set(e.test, judge);
    }
  }
  return out;
}

/**
 * Every known test in a checkout: files matching each group's paths (first group wins). A node file is one
 * test. A pytest file's tests are the node ids in that file among `latest` (a Map from scopedLatest, or
 * ledger lines, judged by their newest line), or the file itself when it has none.
 */
export function discoverKnown(dir, config, latestOrLedger, onlyGroup = null) {
  const files = git(dir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
    .split('\0').filter(Boolean).sort();
  const latest = latestOrLedger instanceof Map ? latestOrLedger : latestByTest(latestOrLedger);
  const idsByFile = new Map();
  for (const id of latest.keys()) {
    const f = id.split(BAY_CLI.pytestIdSep)[0];
    if (!idsByFile.has(f)) idsByFile.set(f, []);
    idsByFile.get(f).push(id);
  }
  const taken = new Set();
  const known = [];
  for (const [group, g] of Object.entries(config.groups)) {
    const res = (g.paths || []).map(globToRegex);
    for (const f of files) {
      if (taken.has(f) || !res.some((re) => re.test(f))) continue;
      taken.add(f);
      if (onlyGroup && group !== onlyGroup) continue;
      if (g.adapter === 'pytest') {
        const ids = (idsByFile.get(f) || []).filter((id) => id.includes(BAY_CLI.pytestIdSep)).sort();
        if (ids.length) for (const id of ids) known.push({ test: id, group, file: f });
        else known.push({ test: f, group, file: f });
      } else {
        known.push({ test: f, group, file: f });
      }
    }
  }
  return known;
}

/**
 * A pytest shard runs whole files (pytestArgs), so every known id in a file that has one selected id runs
 * too. Those rows are marked run with reason same_file, so the per-target guard, the batch guard and the
 * estimate count what will actually run, not only what was picked (P1 HIGH-3: a test that is skipped
 * every batch otherwise drags its whole file along while the plan says "Guard: ok").
 *
 * @interacts  none; pure.
 * @complexity O(K), K selection rows.
 * @alloc      one set of selected pytest files and the returned rows (unchanged rows are shared).
 */
export function widenToFiles(selection, config) {
  const key = (r) => `${r.group}\0${r.file}`;
  const files = new Set(selection.filter((r) => r.run && config.groups[r.group]?.adapter === 'pytest').map(key));
  return selection.map((r) => (!r.run && files.has(key(r))
    ? { ...r, run: true, reason: 'same_file', why: `${REASONS.same_file}: ${r.file}` }
    : r));
}

/** Plan every target: known tests, selection rows, guard. Each target is judged by its own lines. */
function planTargets(co, config, ledger, o, now) {
  for (const t of co.targets) {
    const latest = scopedLatest(ledger, t.lane, t.dir);
    t.known = discoverKnown(t.dir, config, latest, o.group);
    t.selection = widenToFiles(select(t.known, ledger, t.dir, config, { now, latest }), config);
    t.guard = guardFullSuite(t.selection, t.known, config);
    t.selected = t.selection.filter((r) => r.run).length;
    t.skipped = t.selection.length - t.selected;
  }
}

/**
 * The guard of a whole plan. Every trip is looked at, so one never hides another (P1 MEDIUM-1: a "no
 * ledger" target used to return before the batch limit was checked):
 *   noLedger     a target has no ledger yet; only --group gets past it (one group at a time)
 *   needsGuardOk a target is over its share, or the batch over every target is over the batch limit;
 *                only --guard-ok gets past it, with or without --group
 * `why` joins the reasons in that order; `batch` always carries both numbers.
 *
 * @complexity O(T), T targets.
 * @alloc      the reason list and the returned object.
 */
function planGuard(targets, config) {
  const total = targets.reduce((s, t) => s + t.selected, 0);
  const known = Math.max(0, ...targets.map((t) => t.known.length));
  const batch = guardBatch(total, known, config);
  const isNoLedger = (t) => t.guard.tripped && t.guard.why.startsWith('No ledger');
  const noLedgerHit = targets.find(isNoLedger);
  const shareHit = targets.find((t) => t.guard.tripped && !isNoLedger(t));
  const why = [
    noLedgerHit && `${targetName(noLedgerHit)}: ${noLedgerHit.guard.why}`,
    shareHit && `${targetName(shareHit)}: ${shareHit.guard.why}`,
    batch.tripped && batch.why,
  ].filter(Boolean);
  const needsGuardOk = Boolean(shareHit) || batch.tripped;
  return {
    tripped: why.length > 0, why: why.length ? why.join(' ') : null, noLedger: Boolean(noLedgerHit), needsGuardOk,
    groups: noLedgerHit ? noLedgerHit.guard.groups : [], batch,
  };
}

function targetName(t) {
  if (t.kind === 'lane') return `lane ${t.lane} (${short(t.commit)})`;
  if (t.kind === 'merge') return `merged tip (${short(t.commit)})`;
  return `tip ${t.ref} (${short(t.commit)})`;
}

function reasonCounts(rows) {
  const c = new Map();
  for (const r of rows) if (r.run) c.set(r.reason, (c.get(r.reason) || 0) + 1);
  return [...c.entries()].map(([k, n]) => `${n} ${REASONS[k] || k}`).join(', ');
}

// ---------------------------------------------------------------------------------------------- plan

/**
 * Uncommitted or untracked paths in the coordinator's checkout, outside .djinn/, when the base is that
 * checkout's HEAD. The bay tests commits only, so these are not in any target. Found dogfooding on
 * djinn-desk, 2026-11-28: an edit left uncommitted gave "Nothing to run" with no word that it was unseen.
 *
 * @interacts  runs git status in the repo. Writes nothing.
 * @deps       git.
 * @complexity O(P), P changed paths.
 * @alloc      the returned path list.
 */
export function untestedEdits(top, baseCommit) {
  let head;
  try { head = git(top, ['rev-parse', 'HEAD']); } catch { return []; }
  if (head !== baseCommit) return [];
  const raw = execFileSync('git', ['--no-optional-locks', '-C', top, 'status', '--porcelain', '-z', '--untracked-files=normal'],
    { encoding: 'utf8', maxBuffer: BAY_CLI.gitMaxBuffer, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    if (e[0] === 'R' || e[0] === 'C') i += 1;   // a rename's old path follows as its own entry
    const p = e.slice(3);
    if (!p.startsWith(BAY_CLI.djinnPrefix)) out.push(p);
  }
  return out.sort();
}

function planLines(co, config, ledger, o, est) {
  const out = [];
  const totalSel = co.targets.reduce((s, t) => s + t.selected, 0);
  out.push(`Test Bay plan, base ${co.base.ref} (${short(co.base.commit)})`);
  if (co.dirty?.length) {
    const named = co.dirty.slice(0, BAY_CLI.dirtyShow).join(', ');
    const more = co.dirty.length > BAY_CLI.dirtyShow ? ` and ${co.dirty.length - BAY_CLI.dirtyShow} more` : '';
    out.push(`NOT TESTED: ${co.dirty.length} uncommitted or untracked path(s) in this checkout (${named}${more}). The bay tests commits only; commit them to include them.`);
  }
  if (co.merge && !co.merge.ok) out.push(`MERGE CONFLICT: lane ${co.merge.conflict_lane} does not merge onto the others; the merged tip is not tested. That lane needs a rebase.`);
  for (const t of co.targets) {
    out.push(`${targetName(t)}: ${t.selected} to run, ${t.skipped} skipped of ${t.known.length} known${t.selected ? ` (${reasonCounts(t.selection)})` : ''}`);
    const run = t.selection.filter((r) => r.run);
    for (const r of run.slice(0, BAY_CLI.runLinesShow)) out.push(`  RUN   ${r.test}  ${r.why}`);
    if (run.length > BAY_CLI.runLinesShow) out.push(`  ... and ${run.length - BAY_CLI.runLinesShow} more`);
    if (o.verbose) for (const r of t.selection.filter((x) => !x.run).slice(0, BAY_CLI.verboseSkipShow)) out.push(`  SKIP  ${r.test}  ${r.why}`);
  }
  const g = planGuard(co.targets, config);
  const pct = (x) => `${Math.round(x * BAY_CLI.pctScale)}%`;
  out.push(`Batch: ${g.batch.selected} test runs over ${co.targets.length} target(s), ${pct(g.batch.share)} of one full suite of ${g.batch.known} (batch limit ${pct(g.batch.max)}).`);
  out.push(g.tripped ? `GUARD TRIPPED: ${g.why}` : 'Guard: ok, well under the full suite.');
  if (!totalSel) {
    out.push('Nothing to run: every known test is unchanged since its last clean run.');
    return { out, totalSel, guard: g };
  }
  out.push(`Estimate for ${est.tests} test runs${est.guessed ? ` (${est.guessed} with no history, counted at their group median)` : ''}:`);
  for (const r of est.runners) out.push(`  ${r.line}`);
  const lanes = o.lanes.length ? ` --lanes ${o.lanes.map(shq).join(' ')}` : '';
  const extra = `${o.base !== 'HEAD' ? ` --base ${shq(o.base)}` : ''}${o.group ? ` --group ${shq(o.group)}` : ''}`;
  const choices = est.runners.map((r) => r.runner).join(', ');
  out.push(`Ask the user: "Run ${totalSel} tests across ${co.targets.length} target(s)? Which runner: ${choices}?"`);
  if (g.noLedger) {
    out.push(`No ledger yet: ask about one group at a time (${g.groups.map((x) => `${x.group}: ${x.count}`).join(', ')}), then run each with --group <name>.`);
  }
  if (g.needsGuardOk) {
    out.push(`The guard tripped: show the user the reason above; add --guard-ok only after a yes${g.noLedger ? ' (--group alone does not get past this one)' : ''}.`);
  }
  out.push(`Then: djinn-desk bay run --runner <name> --yes${lanes}${extra}`);
  return { out, totalSel, guard: g };
}

// ---------------------------------------------------------------------------------------------- runners

/** bay.json's snake_case runner block to the runner's own config. */
export function runnerConfig(name, rc) {
  if (name === 'local') return { slots: rc.slots, memoryMax: rc.memory_max, startupMinutes: rc.startup_minutes };
  if (name === 'ssh') return { host: rc.host, slots: rc.slots, startupMinutes: rc.startup_minutes };
  const out = {
    machineType: rc.machine_type, zone: rc.zone || `${rc.region}${BAY_CLI.zoneSuffix}`, slots: rc.slots,
    hourlyRate: rc.hourly_usd, maxRunHours: rc.max_run_hours, startupMinutes: rc.startup_minutes,
  };
  if (rc.image) out.imageFamily = rc.image;
  return out;
}

// ---------------------------------------------------------------------------------------------- shards

/** Split items into at most n lists, round robin, keeping order inside each list. */
function chunk(items, n) {
  const k = Math.max(1, Math.min(n, items.length));
  const out = Array.from({ length: k }, () => []);
  items.forEach((x, i) => out[i % k].push(x));
  return out;
}

/**
 * The pytest args for selected rows: always whole files, never node ids. A selected test runs its whole
 * file, so a test added beside it is found, and an id that was renamed or deleted is never handed to
 * pytest (an unknown node id stops the whole pytest run).
 */
export function pytestArgs(rows) {
  return [...new Set(rows.map((r) => r.file))].sort();
}

/**
 * One pytest shard command. The adapters folder goes on PYTHONPATH and the checkout is pytest's rootdir
 * and the recorder's root, both from the runner's env (BAY_ADAPTERS, BAY_CHECKOUT), so the command is the
 * same on every machine. Every option value is joined with "=": pytest picks its rootdir before it loads
 * -p plugins, so `--bay-out DIR` reads DIR as a path argument (found dogfooding on djinn-desk, 2026-11-28:
 * every id came back prefixed with `checkouts/<target>/`). The pinned rootdir is the checkout, where the
 * shard runs, so ids match the repo-relative ids in the ledger even when a subfolder holds a pytest.ini.
 * `--bay-worker` names the shard; under pytest-xdist each worker adds its own id to it
 * (deps-<shard>-gw0.json and so on, pytest_bay.worker_name), and readShard merges every deps-*.json, so
 * the controller's empty file never overwrites a worker's (P1 MEDIUM-3).
 *
 * @interacts  none; pure. Throws when the command has no {tests} placeholder.
 * @deps       ./runners/ssh.mjs shq, ./config.mjs BAY_CONFIG.testsPlaceholder.
 * @complexity O(A), A test args.
 * @alloc      the returned string.
 */
export function pytestCommand(command, args, shardId) {
  const tests = args.map(shq).join(' ');
  // config.mjs refuses a pytest group with no placeholder; this refuses one built by hand. Appending the
  // files to a bare command (`pytest tests/`) would run more than the bay picked (P1 HIGH-3).
  if (!command.includes(BAY_CONFIG.testsPlaceholder)) throw new Error(`a pytest group command needs ${BAY_CONFIG.testsPlaceholder} where the test files go: ${command}`);
  let cmd = command.replaceAll(BAY_CONFIG.testsPlaceholder, tests);
  if (!cmd.includes('pytest_bay')) cmd += ' -p pytest_bay';
  if (!/--rootdir\b/.test(cmd)) cmd += ' --rootdir="$BAY_CHECKOUT"';
  if (!/--bay-root\b/.test(cmd)) cmd += ' --bay-root="$BAY_CHECKOUT"';
  return `export PYTHONPATH="$BAY_ADAPTERS\${PYTHONPATH:+:$PYTHONPATH}"; ${cmd} --junitxml="$BAY_RESULTS/junit-${shardId}.xml" --bay-out="$BAY_RESULTS" --bay-worker=${shq(shardId)}`;
}

/** One node shard command, naming the driver through the runner's BAY_ADAPTERS. */
export function nodeCommand(files, shardId) {
  return `node "$BAY_ADAPTERS/node-shard.mjs" --root . --out "$BAY_RESULTS" --worker ${shq(shardId)} ${files.map(shq).join(' ')}`;
}

/** Shards for every target: per target, per group, split over the runner's slots. */
function buildShards(targets, config, slots) {
  const shards = [];
  const meta = new Map();
  for (const t of targets) {
    const byGroup = new Map();
    for (const r of t.selection.filter((x) => x.run)) {
      if (!byGroup.has(r.group)) byGroup.set(r.group, []);
      byGroup.get(r.group).push(r);
    }
    for (const [group, rows] of byGroup) {
      const g = config.groups[group];
      const args = g.adapter === 'pytest' ? pytestArgs(rows) : [...new Set(rows.map((r) => r.file))];
      chunk(args, slots).forEach((part, i) => {
        const id = `${t.id}--${slug(group)}--${i + 1}`;
        shards.push({ id, bundle: t.id, command: g.adapter === 'pytest' ? pytestCommand(g.command, part, id) : nodeCommand(part, id), env: {} });
        meta.set(id, { target: t, group, adapter: g.adapter });
      });
    }
  }
  return { shards, meta };
}

// ---------------------------------------------------------------------------------------------- junit

function xmlUnesc(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g, (_, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[e];
  });
}

/**
 * Test cases of a JUnit XML text: [{ classname, name, file, time_ms, result, message }]. A small reader for
 * what pytest and this command write; not a general XML parser.
 */
export function parseJunit(text) {
  const out = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[a[1]] = xmlUnesc(a[2]);
    const body = m[3] || '';
    const tag = /<(failure|error|skipped)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    let result = 'pass';
    let message = '';
    if (tag) {
      result = tag[1] === 'failure' ? 'fail' : tag[1] === 'error' ? 'error' : 'skipped';
      const msg = /message="([^"]*)"/.exec(tag[2]);
      message = xmlUnesc(msg ? msg[1] : (tag[4] || '').trim().split('\n')[0] || '');
    }
    const time = Number(attrs.time);
    out.push({ classname: attrs.classname || '', name: attrs.name || '', file: attrs.file || '', time_ms: Number.isFinite(time) ? Math.round(time * BAY_CLI.msPerSecond) : 0, result, message: message.slice(0, BAY_CLI.messageChars) });
  }
  return out;
}

/** pytest's JUnit classname and name for a node id, as the key `classname\0name`. */
function pytestKey(nodeId) {
  const parts = nodeId.split(BAY_CLI.pytestIdSep);
  const mod = parts[0].replace(/\.py$/, '').split('/').join('.');
  return `${[mod, ...parts.slice(1, -1)].join('.')}\0${parts[parts.length - 1]}`;
}

/** Read one fetched shard folder: { cases: [{ test, result, duration_ms, message }], deps: { id: [paths] } }. */
function readShard(dir, adapter) {
  const deps = {};
  const cases = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return { cases, deps }; }
  for (const n of names.filter((x) => /^deps-.*\.json$/.test(x))) {
    try { Object.assign(deps, JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))); } catch { /* a broken deps file records nothing */ }
  }
  const byKey = new Map(Object.keys(deps).filter((id) => id.includes(BAY_CLI.pytestIdSep)).map((id) => [pytestKey(id), id]));
  for (const n of names.filter((x) => /^junit.*\.xml$/i.test(x))) {
    for (const c of parseJunit(fs.readFileSync(path.join(dir, n), 'utf8'))) {
      let test = c.name;
      if (adapter === 'pytest') {
        test = byKey.get(`${c.classname}\0${c.name}`)
          || `${c.file || `${c.classname.split('.').join('/')}.py`}${BAY_CLI.pytestIdSep}${c.name}`;
      }
      cases.push({ test, result: c.result, duration_ms: c.time_ms, message: c.message });
    }
  }
  return { cases, deps };
}

// ---------------------------------------------------------------------------------------------- run

function newRunId(top, nowMs) {
  const base = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const dir = path.join(top, BAY_CLI.runsDir);
  for (let n = 1; n <= BAY_CLI.idCollisionMax; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!fs.existsSync(path.join(dir, `${id}.json`))) return id;
  }
  throw new Error(`too many runs in the same second: ${base}`);
}

/**
 * Collect result rows and ledger lines from the fetched results folder. A line of a group with a global
 * input carries `globals`, the sha256 of every file those globs match in the tested tree, so the next plan
 * compares hashes instead of diffing against `commit` (the merged tip's commit lives only in a clone that
 * is deleted at cleanup: P1 HIGH-1, P1 MEDIUM-4).
 */
function collectResults(resultsDir, meta, targets, runnerName, startedIso, config) {
  const rows = [];
  const lines = [];
  const globalsOf = new Map(targets.map((t) => [t.id, globalInputHashes(t.dir, config)]));
  const withGlobals = (line, t) => {
    const g = globalsOf.get(t.id)(line.group);
    return g ? { ...line, globals: g } : line;
  };
  const seen = new Map(targets.map((t) => [t.id, new Set()]));
  const files = new Map(targets.map((t) => [t.id, new Set()]));
  for (const [shardId, m] of meta) {
    const dir = path.join(resultsDir, shardId);
    let ranAt = startedIso;
    try { ranAt = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')).started_at || startedIso; } catch { /* shard never wrote a status */ }
    const { cases, deps } = readShard(dir, m.adapter);
    const sel = new Map(m.target.selection.map((r) => [r.test, r]));
    for (const c of cases) {
      const s = sel.get(c.test);
      seen.get(m.target.id).add(c.test);
      files.get(m.target.id).add(c.test.split(BAY_CLI.pytestIdSep)[0]);
      rows.push({ test: c.test, group: m.group, target: m.target.id, lane: m.target.lane, kind: m.target.kind, result: c.result, duration_ms: c.duration_ms,
        reason: s?.reason || 'new', why: s?.why || REASONS.new, merge_failure: false, message: c.message || '' });
      lines.push(withGlobals({ test: c.test, group: m.group, ran_at: ranAt, result: c.result, duration_ms: c.duration_ms, runner: runnerName,
        commit: m.target.commit, lane: m.target.lane, deps: hashDeps(m.target.dir, deps[c.test] || []) }, m.target));
    }
  }
  // A selected test with no result row. When other tests of its file came back, the file ran and the test is
  // gone (renamed or deleted): no line, and scopedLatest stops knowing it. Otherwise the shard crashed: an
  // error, so it runs again.
  for (const t of targets) {
    for (const r of t.selection.filter((x) => x.run)) {
      if (seen.get(t.id).has(r.test) || files.get(t.id).has(r.file)) continue;
      rows.push({ test: r.test, group: r.group, target: t.id, lane: t.lane, kind: t.kind, result: 'error', duration_ms: 0,
        reason: r.reason, why: r.why, merge_failure: false, message: 'no result came back for this test' });
      lines.push({ test: r.test, group: r.group, ran_at: startedIso, result: 'error', duration_ms: 0, runner: runnerName, commit: t.commit, lane: t.lane, deps: {} });
    }
  }
  const laneBad = new Set(rows.filter((r) => r.kind === 'lane' && (r.result === 'fail' || r.result === 'error')).map((r) => r.test));
  for (const r of rows) if (r.kind === 'merge' && (r.result === 'fail' || r.result === 'error') && !laneBad.has(r.test)) r.merge_failure = true;
  return { rows, lines };
}

function counts(rows) {
  const c = { pass: 0, fail: 0, error: 0, skipped: 0 };
  for (const r of rows) c[r.result] = (c[r.result] || 0) + 1;
  return c;
}

async function runBatch(top, config, ledger, co, o, now, log, est, guard, release) {
  const name = o.runner;
  const rc = config.runners[name];
  const chosen = est.runners.find((r) => r.runner === name);
  if (name === 'gcp-spot' && (chosen.over_budget || chosen.over_max_run)) {
    const msg = `refused: ${chosen.line}. Raise the limit in bay.json after asking the user, or pick another runner.`;
    if (!o.dryRun) return { code: 1, out: [], warn: [msg] };
    log(`dry run continues past: ${msg}`);
  }
  const startedMs = now();
  const id = newRunId(top, startedMs);
  const localRoot = path.join(co.tmp, 'runner');
  fs.mkdirSync(localRoot, { recursive: true });
  const runner = runnerFor(name, runnerConfig(name, rc), { now, log, runId: id, dryRun: o.dryRun, confirmSpend: o.yes, localRoot });
  const active = co.targets.filter((t) => t.selected);
  const bundles = active.map((t) => {
    const file = path.join(co.tmp, `${t.id}.bundle`);
    git(t.dir, ['bundle', 'create', '-q', file, 'HEAD']);
    return { id: t.id, file, ref: 'HEAD' };
  });
  const { shards, meta } = buildShards(active, config, rc.slots);
  const startedIso = new Date(startedMs).toISOString();
  let collected = null;
  let record;
  // Registered with the signal handlers too, so a Ctrl-C or a kill mid run still tears the runner down,
  // once (P1 MEDIUM-7). release.check() stops the run after a signal before it reads or writes more.
  const teardown = release.add(() => runner.teardown());
  try {
    await runner.prepare(bundles, config.setup);
    release.check();
    await runner.run(shards);
    release.check();
    const resultsDir = await runner.fetch();
    release.check();
    // Read the results before teardown: the local runner's results folder goes with its work folder.
    if (!o.dryRun) collected = collectResults(resultsDir, meta, active, name, startedIso, config);
  } finally {
    await teardown();
    record = runner.record();
  }
  release.check();
  const stoppedIso = new Date(now()).toISOString();
  if (o.dryRun) {
    return { code: 0, out: [`Dry run of ${shards.length} shard(s) on ${name}: nothing ran, the ledger and run records are unchanged.`, `Runner record: ${JSON.stringify(record)}`], warn: [] };
  }
  const { lines } = collected;
  // The record and the briefs are committed: no path or login name from a failure message or the runner.
  const scrub = makeScrubber({ checkouts: [top, ...co.targets.map((t) => t.dir)] });
  const rows = collected.rows.map((r) => ({ ...r, message: scrub(r.message) }));
  appendLedger(ledgerFile(top), lines);
  const c = counts(rows);
  const known = Math.max(0, ...co.targets.map((t) => t.known.length));
  const run = {
    format: BAY_CLI.format, id, started_at: startedIso, stopped_at: stoppedIso, runner: name, dry_run: false,
    base: co.base, runner_record: scrubDeep(record, scrub), merge: co.merge,
    targets: co.targets.map((t) => ({ id: t.id, kind: t.kind, lane: t.lane, ref: t.ref, commit: t.commit, selected: t.selected, skipped: t.skipped,
      changed_files: t.changed_files, counts: counts(rows.filter((r) => r.target === t.id)) })),
    tests: rows,
    totals: { known, selected: active.reduce((s, t) => s + t.selected, 0), pass: c.pass, fail: c.fail, error: c.error, skipped_results: c.skipped,
      not_selected: co.targets.reduce((s, t) => s + t.skipped, 0), merge_failures: rows.filter((r) => r.merge_failure).length },
    estimate: chosen.line,
    guard: { tripped: guard.tripped, why: guard.why,
      accepted_by: guard.tripped ? [guard.noLedger && `--group ${o.group}`, guard.needsGuardOk && '--guard-ok'].filter(Boolean).join(' and ') : null },
  };
  const file = path.join(top, BAY_CLI.runsDir, `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`);
  const out = [`Run ${id} on ${name}: ${c.fail + c.error} failed, ${c.pass} passed, ${run.totals.not_selected} skipped as unchanged${record.dollars ? `, $${record.dollars} (${record.rate_source})` : ''}.`];
  for (const t of run.targets) out.push(`  ${targetName(t)}: ${t.counts.fail + t.counts.error} failed, ${t.counts.pass} passed of ${t.selected} run`);
  for (const r of rows.filter((x) => x.result === 'fail' || x.result === 'error')) {
    out.push(`  ${BAY_CLI.resultWords[r.result]}  ${r.test}  on ${r.kind === 'lane' ? `lane ${r.lane}` : r.kind === 'merge' ? 'merged tip' : 'tip'}${r.merge_failure ? '  (merge failure: no lane failed it alone)' : ''}`);
  }
  out.push(`Ledger: ${lines.length} new dated lines. Record: ${path.join(BAY_CLI.runsDir, `${id}.json`)}`);
  if (c.fail + c.error) out.push(`Briefs: djinn-desk bay briefs ${id}`);
  return { code: 0, out, warn: [], id, record: run };
}

// ---------------------------------------------------------------------------------------------- briefs

function yamlStr(s) { return JSON.stringify(String(s)); }

function briefText({ id, title, date, source, files, what, why, criteria, refs }) {
  const list = files.length ? files.map((f) => `    - ${yamlStr(f)}`).join('\n') : '';
  return [
    '---', `id: ${id}`, `title: ${yamlStr(title)}`, 'author: Claude (djinn-desk bay briefs), from a Test Bay run', `date: ${date}`, 'status: pending',
    `source: ${source}`, 'severity: high', 'work_set_source: inferred', 'work_set:', `  files:${list ? `\n${list}` : ' []'}`,
    '  symbols_renamed: []', '  symbols_touched: []', 'depends_on: []', '---', '',
    '# WHAT', '', what, '', '# WHY', '', ...why, '', '# SUCCESS CRITERIA', '', ...criteria.map((c) => `- [ ] ${c}`), '',
    '# REFERENCES', '', ...refs.map((r) => `- ${r}`), '',
    '# NOTES FOR FIXER', '',
    '- `work_set.files` is binding. A file outside it means STOP and return BLOCKED_SCOPE.',
    '- The work set is inferred: the changed files that the failing tests touched (on the tip, which changed nothing, every file they touched), plus the test files. Reviewers did not verify it.',
    '- Run static checks only. The coordinator reruns the tests through Test Bay (conventions/workflow/TEST-BAY.md).',
    '- Dispatch this brief from a checkout of the branch named in WHAT, with `/djinn:dispatch --no-tests --no-review <this file>`: the work set files exist only there, and dispatch\'s landing lane must not run the full suite.',
    '- Full protocol and report format: the fixer agent definition. This brief does not override it.', '',
  ].join('\n');
}

/** The context.md dispatch reads from a brief's audit folder: merge_base is the commit the fixes go on. */
function briefContext({ run, target, mergeBase, branch }) {
  return [
    '---', 'author: Claude (djinn-desk bay briefs), from a Test Bay run', 'status: generated, not reviewed', '---', '',
    `base_branch: ${branch}`, `merge_base: ${mergeBase}`, `head: ${mergeBase}`, 'scope: test-bay',
    'agents_run: none (dispatch with --no-review; Test Bay reruns the tests)', `source: ${path.join(BAY_CLI.runsDir, `${run.id}.json`).split(path.sep).join('/')}`,
    `target: ${target}`, 'build_cmd: none', 'test_cmd: none (Test Bay runs the tests; dispatch with --no-tests)', `date: ${run.started_at}`, '',
  ].join('\n');
}

/**
 * Write one fix brief per lane with failures, one per tip with failures (a run with no lanes), plus one
 * merge brief for merge failures, from a run record.
 * Each goes in its own folder shaped like a djinn audit folder, named by the target id (two lanes whose
 * names slug the same still get two folders): `<briefs>/<run id>/<target id>/context.md` and
 * `fixes/<target id>.md`. Returns [{ target, kind, lane, brief, branch }] with brief the repo-relative path
 * and kind lane, tip or merge.
 *
 * The record is committed data a lane can write, so its run id and every target id must pass isSafeName
 * before any path is built, and every path must stay inside the briefs folder with no symlinked folder on
 * the way (P1 HIGH-2). Throws, writing nothing, when one does not.
 */
export function writeBriefs(top, run) {
  if (!isSafeName(run?.id)) throw new Error(`refusing a run record whose id is not a safe name: ${JSON.stringify(run?.id)}`);
  for (const t of Array.isArray(run.targets) ? run.targets : []) {
    if (!isSafeName(t?.id)) throw new Error(`refusing run ${run.id}: target id ${JSON.stringify(t?.id)} is not a safe name`);
  }
  const ledger = readLedger(ledgerFile(top)).entries;
  const bad = (r) => r.result === 'fail' || r.result === 'error';
  const runDir = path.join(top, BAY_CLI.briefsDir, run.id);
  const source = path.join(BAY_CLI.runsDir, `${run.id}.json`).split(path.sep).join('/');
  const date = run.started_at.slice(0, 10);
  const written = [];
  const latestFor = new Map();
  const depsOf = (test, lane) => {
    if (!latestFor.has(lane)) latestFor.set(lane, scopedLatest(ledger, lane));
    return Object.keys(latestFor.get(lane).get(test)?.deps || {});
  };
  const write = (target, lane, branch, mergeBase, text, kind) => {
    if (!isSafeName(target)) throw new Error(`refusing run ${run.id}: target id ${JSON.stringify(target)} is not a safe name`);
    const folder = path.join(runDir, target);
    const f = path.join(folder, BAY_CLI.briefFixesDir, `${target}.md`);
    refuseOutsideBriefs(top, path.join(folder, BAY_CLI.briefContext));
    refuseOutsideBriefs(top, f);
    fs.mkdirSync(path.join(folder, BAY_CLI.briefFixesDir), { recursive: true });
    fs.writeFileSync(path.join(folder, BAY_CLI.briefContext), briefContext({ run, target, mergeBase, branch }));
    fs.writeFileSync(f, text);
    written.push({ target, kind, lane, branch, brief: path.relative(top, f).split(path.sep).join('/') });
  };
  const scrub = makeScrubber({ checkouts: [top] });   // a record written before the scrub, or by hand
  const testLine = (r) => `- \`${r.test}\` ${BAY_CLI.resultWords[r.result]} (picked because: ${r.why})${r.message ? `. Message: ${scrub(String(r.message)).replace(/\s+/g, ' ')}` : ''}`;
  const lanes = run.targets.filter((t) => t.kind === 'lane');
  for (const t of lanes) {
    const fails = run.tests.filter((r) => r.target === t.id && bad(r));
    if (!fails.length) continue;
    const changed = new Set(t.changed_files);
    const files = [...new Set([...fails.flatMap((r) => depsOf(r.test, t.lane).filter((p) => changed.has(p))), ...fails.map((r) => r.test.split(BAY_CLI.pytestIdSep)[0])])].sort();
    const id = `${BAY_CLI.briefPrefix}-${run.id}-${t.id}`;
    write(t.id, t.lane, t.lane, t.commit, briefText({
      id, title: `Test Bay failures on lane ${t.lane}`, date, source, files,
      what: `Lane \`${t.lane}\` (commit ${short(t.commit)}) fails ${fails.length} test(s) in Test Bay run ${run.id}: ${fails.map((r) => `\`${r.test}\``).join(', ')}. Make them pass on branch \`${t.lane}\` (dispatch this brief from a checkout of that branch) without weakening what they assert; if a test itself is wrong, say so in the report.`,
      why: [`From Test Bay run ${run.id} on ${run.runner}: each test below failed on the lane's own commit, so the lane's change is the first suspect, not the merge.`, '', ...fails.map(testLine)],
      criteria: [`Each listed test passes when the coordinator runs \`djinn-desk bay run --runner ${run.runner} --yes --lanes ${t.lane}\``, 'No other test that passed in this run fails', 'Doc-block tags on every edited function still describe the code'],
      refs: [`Run record: ${source}`, ...fails.map((r) => `History: \`djinn-desk bay history ${r.test}\``), `Lane changed files: ${t.changed_files.join(', ') || '(none)'}`],
    }), 'lane');
  }
  // A run with no lanes tests the base commit itself, the tip. Its failures get a brief from run.base, fixed
  // on a checkout of that base (P1 MEDIUM-2: they used to get none, though bay run printed the briefs line).
  for (const t of run.targets.filter((x) => x.kind === 'tip')) {
    const fails = run.tests.filter((r) => r.target === t.id && bad(r));
    if (!fails.length) continue;
    const ref = run.base?.ref || t.ref || 'HEAD';
    const commit = run.base?.commit || t.commit || '';
    const files = [...new Set([...fails.flatMap((r) => depsOf(r.test, null)), ...fails.map((r) => r.test.split(BAY_CLI.pytestIdSep)[0])])].sort();
    const baseFlag = ref === 'HEAD' ? '' : ` --base ${ref}`;
    write(t.id, null, ref, commit, briefText({
      id: `${BAY_CLI.briefPrefix}-${run.id}-${t.id}`, title: `Test Bay failures on the tip ${ref}`, date, source, files,
      what: `The tip \`${ref}\` (commit ${short(commit)}), tested with no lanes, fails ${fails.length} test(s) in Test Bay run ${run.id}: ${fails.map((r) => `\`${r.test}\``).join(', ')}. Make them pass on a checkout of \`${ref}\` without weakening what they assert; if a test itself is wrong, say so in the report.`,
      why: [`From Test Bay run ${run.id} on ${run.runner}: each test below failed on the base commit itself, with no lane merged in.`, '', ...fails.map(testLine)],
      criteria: [`Each listed test passes when the coordinator runs \`djinn-desk bay run --runner ${run.runner} --yes${baseFlag}\``, 'No other test that passed in this run fails', 'Doc-block tags on every edited function still describe the code'],
      refs: [`Run record: ${source}`, ...fails.map((r) => `History: \`djinn-desk bay history ${r.test}\``)],
    }), 'tip');
  }
  const mergeFails = run.tests.filter((r) => r.merge_failure);
  if (mergeFails.length) {
    const changed = new Set(lanes.flatMap((t) => t.changed_files));
    const files = [...new Set([...mergeFails.flatMap((r) => depsOf(r.test, null).filter((p) => changed.has(p))), ...mergeFails.map((r) => r.test.split(BAY_CLI.pytestIdSep)[0])])].sort();
    const mergeTarget = run.targets.find((t) => t.kind === 'merge');
    write(mergeTarget?.id || 'merge', null, run.base?.ref || 'base', run.base?.commit || '', briefText({
      id: `${BAY_CLI.briefPrefix}-${run.id}-merge`, title: 'Test Bay merge failure on the merged tip', date, source, files,
      what: `MERGE FAILURE: ${mergeFails.length} test(s) fail on the merged tip of lanes ${lanes.map((t) => `\`${t.lane}\``).join(', ')} but on no lane alone: ${mergeFails.map((r) => `\`${r.test}\``).join(', ')}. No single lane is to blame; two or more changes disagree. Find which and reconcile them, on a checkout with every lane merged (base \`${run.base?.ref || 'base'}\` plus the lanes in that order).`,
      why: [`From Test Bay run ${run.id} on ${run.runner}: each test below passed (or was not affected) on every lane's own commit and failed once the lanes were merged.`, '', ...mergeFails.map(testLine)],
      criteria: [`Each listed test passes on the merged tip when the coordinator runs \`djinn-desk bay run --runner ${run.runner} --yes --lanes ${lanes.map((t) => t.lane).join(' ')}\``, 'Every lane still passes its own tests', 'Doc-block tags on every edited function still describe the code'],
      refs: [`Run record: ${source}`, ...mergeFails.map((r) => `History: \`djinn-desk bay history ${r.test}\``)],
    }), 'merge');
  }
  return written;
}

// ---------------------------------------------------------------------------------------------- history

function historyLines(top, test) {
  const lines = historyFor(readLedger(ledgerFile(top)).entries, test);
  if (!lines.length) return { code: 1, out: [], warn: [`no ledger lines for ${test}`] };
  const out = [`${test}: ${lines.length} dated line(s), oldest first`];
  for (const e of lines) {
    out.push(`  ${shortDate(e.ran_at)}  ${BAY_CLI.resultWords[e.result] || e.result}  ${e.duration_ms} ms  ${e.runner}  ${e.lane ? `lane ${e.lane}` : 'merged tip or tip'}  ${short(e.commit)}  ${Object.keys(e.deps).length} touched files`);
  }
  return { code: 0, out, warn: [] };
}

// ---------------------------------------------------------------------------------------------- lanes

/**
 * Mark one worktree as a lane for the lane hook: write `djinn-lane` in its own git folder (outside the
 * working tree, so a lane never commits it and no working tree command touches it), and add the older
 * in-tree markers to the repo's info/exclude so `git add -A` in a lane never commits them. Also lists the
 * worktree in the coordinator-owned lane list (`lanes`, default <desk home>/state/djinn-lanes.json), which
 * the hook trusts even when the lane rewrites its own .git pointer. Returns the line to print.
 */
export function markLane(worktree, lanes = defaultLanesFile()) {
  const top = repoTop(worktree);
  const gitDir = path.resolve(top, git(top, ['rev-parse', '--git-dir']));
  const marker = path.join(gitDir, BAY_CLI.laneMarker);
  fs.writeFileSync(marker, `${JSON.stringify({ lane: path.basename(top) })}\n`);
  const exclude = path.resolve(top, git(top, ['rev-parse', '--git-path', 'info/exclude']));
  let text = '';
  try { text = fs.readFileSync(exclude, 'utf8'); } catch { /* no exclude file yet */ }
  const have = new Set(text.split('\n').map((l) => l.trim()));
  const add = BAY_CLI.laneExclude.filter((p) => !have.has(p) && !have.has(`/${p}`)).map((p) => `/${p}`);
  if (add.length) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, `${text && !text.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`);
  }
  addLane(top, lanes);
  return `lane marked: ${top} (marker in its git folder, path in the lane list${add.length ? `; ${add.join(', ')} added to info/exclude` : ''})`;
}

// ---------------------------------------------------------------------------------------------- signals

/** The conventional exit code for a process stopped by a signal: 128 plus the signal's number. */
export function signalCode(sig) {
  return BAY_CLI.signalExitBase + (os.constants.signals[sig] || 0);
}

/** A function that runs f the first time it is called and hands back that same promise every time after. */
function once(f) {
  let p = null;
  return () => {
    if (!p) p = Promise.resolve().then(f);
    return p;
  };
}

/**
 * What a bay plan or run set up, released once, on a normal finish or on SIGINT, SIGTERM or SIGHUP
 * (P1 MEDIUM-7: Ctrl-C, a kill or a tool call timeout used to skip runner.teardown() and co.cleanup(),
 * leaving temp clones and bundles, the work root, slot locks, the ssh remote folder, and a spot box billing
 * to its hard stop).
 *
 * add(step) registers a release step and returns it wrapped so it runs at most once; the normal path calls
 * that wrapper itself, in its own order. On the first signal every step still to run runs, newest first
 * (the runner before the checkouts it lives in), then exit(signalCode(sig)). A second signal exits at once
 * with the same code, for a teardown that hangs. check() throws once a signal came in, so the run stops
 * before it writes anything more. close() removes the handlers and runs any step still pending.
 *
 * @param opts  { signals: an emitter such as process (null: no handlers, as in tests that pass none),
 *              exit: (code) => void, log: (line) => void }
 * @interacts  adds and removes one listener per signal in BAY_CLI.signals on opts.signals.
 * @complexity O(S) for S steps (two: the checkouts and the runner).
 * @alloc      the step list and one handler per signal, dropped by close().
 */
export function releaseOnSignal({ signals = null, exit = null, log = () => {} } = {}) {
  const steps = [];
  let caught = null;
  const releaseAll = once(async () => {
    for (const step of [...steps].reverse()) {
      try { await step(); } catch (e) { log(`bay: a cleanup step failed: ${e.message}`); }
    }
  });
  const handlers = BAY_CLI.signals.map((sig) => [sig, () => {
    if (caught) { exit?.(signalCode(caught)); return; }
    caught = sig;
    log(`bay: ${sig}: tearing down the runner and removing the temp checkouts, then exiting`);
    releaseAll().finally(() => exit?.(signalCode(sig)));
  }]);
  if (signals) for (const [sig, h] of handlers) signals.on(sig, h);
  return {
    add(step) {
      const wrapped = once(step);
      steps.push(wrapped);
      return wrapped;
    },
    get caught() { return caught; },
    check() { if (caught) throw new Error(`stopped by ${caught}`); },
    async close() {
      if (signals) for (const [sig, h] of handlers) signals.off(sig, h);
      await releaseAll();
    },
  };
}

// ---------------------------------------------------------------------------------------------- entry

/**
 * The `bay` command. argv: the words after `bay`. ctx: { cwd, now: () => ms (the one clock), log: (line),
 * signals, exit, tmpRoot, lanesFile }. lanesFile is the lane list mark-lane adds to (default
 * <desk home>/state/djinn-lanes.json; tests pass a temp path). signals (an emitter such as process) and exit ((code) => void) turn on the
 * SIGINT, SIGTERM and SIGHUP handlers that release what plan and run made (releaseOnSignal); the djinn-desk
 * bin passes process and process.exit, and a caller that passes neither gets no handlers. tmpRoot is the
 * folder the temp checkouts go under (default the OS temp folder).
 * Returns { code, out: [lines], warn: [lines] } like the other Desk commands; run also returns { id }.
 * When a signal stopped it, code is signalCode of that signal.
 *
 * @interacts  see the module block; adds and removes signal listeners on ctx.signals.
 * @complexity see the module block.
 * @alloc      see the module block.
 */
export async function bayCommand(argv, ctx = {}) {
  const release = releaseOnSignal({ signals: ctx.signals || null, exit: ctx.exit || null, log: ctx.log || (() => {}) });
  let res;
  try {
    res = await bayVerb(argv, ctx, release);
  } finally {
    await release.close();
  }
  if (release.caught) {
    return { ...res, code: signalCode(release.caught), warn: [...(res?.warn || []), `stopped by ${release.caught}: the runner was torn down and the temp checkouts removed`] };
  }
  return res;
}

async function bayVerb(argv, ctx, release) {
  const [verb, ...rest] = argv;
  const o = parseBayArgs(rest);
  const cwd = ctx.cwd || process.cwd();
  const now = ctx.now || Date.now;
  const log = ctx.log || (() => {});
  try {
    if (verb === 'history') {
      if (!o.positional[0]) return { code: 2, out: [], warn: [USAGE] };
      return historyLines(repoTop(cwd), o.positional[0]);
    }
    if (verb === 'briefs') {
      const id = o.positional[0];
      if (!isSafeName(id)) return { code: 2, out: [], warn: [USAGE] };
      const top = repoTop(cwd);
      const f = path.join(top, BAY_CLI.runsDir, `${id}.json`);
      if (!fs.existsSync(f)) return { code: 1, out: [], warn: [`no run record ${path.join(BAY_CLI.runsDir, `${id}.json`)}`] };
      const run = JSON.parse(fs.readFileSync(f, 'utf8'));
      const written = writeBriefs(top, run);
      if (!written.length) {
        // Counted from the record's own rows, so this line is never "no failures" when there were some.
        const failed = (Array.isArray(run.tests) ? run.tests : []).filter((r) => r && (r.result === 'fail' || r.result === 'error')).length;
        if (!failed) return { code: 0, out: [`Run ${id} has no failures: no briefs.`], warn: [] };
        return { code: 1, out: [], warn: [`Run ${id} has ${failed} failed result(s), but none belongs to a target a brief is written for; read the record.`] };
      }
      const out = [`${written.length} brief(s). Dispatch each from a checkout of its branch, never with tests (Test Bay reruns them):`];
      for (const w of written) {
        out.push(`  ${w.brief}`);
        const cmd = `/djinn:dispatch --no-tests --no-review ${shq(path.join(top, w.brief))}`;
        if (w.kind === 'merge') out.push(`    merge failure: in a checkout with every lane merged onto ${w.branch}: ${cmd}`);
        else if (w.kind === 'tip') out.push(`    tip: in a checkout of ${w.branch}: ${cmd}`);
        else out.push(`    in a checkout of ${w.branch}: ${cmd}`);
      }
      return { code: 0, out, warn: [] };
    }
    if (verb === 'mark-lane') {
      if (!o.positional.length) return { code: 2, out: [], warn: [USAGE] };
      return { code: 0, out: o.positional.map((wt) => markLane(wt, ctx.lanesFile || defaultLanesFile())), warn: [] };
    }
    if (verb !== 'plan' && verb !== 'run') return { code: 2, out: [], warn: [USAGE] };
    if (verb === 'run') {
      if (!o.runner || !o.yes) {
        return { code: 2, out: [], warn: [`refused: bay run needs both --runner <${runnerNames().join('|')}> and --yes, after the user has seen bay plan and picked the runner`] };
      }
      if (!runnerNames().includes(o.runner)) return { code: 2, out: [], warn: [`unknown runner "${o.runner}"; pick one of ${runnerNames().join(', ')}`] };
    }
    const top = repoTop(cwd);
    const { exists, config } = loadBayConfig(top);
    if (!exists) return { code: 1, out: [], warn: ['no .djinn/bay.json in this repo; copy templates/bay.json there and edit it'] };
    if (o.group && !config.groups[o.group]) return { code: 2, out: [], warn: [`unknown group "${o.group}"; bay.json has ${Object.keys(config.groups).join(', ')}`] };
    if (verb === 'run' && !config.runners[o.runner]) return { code: 1, out: [], warn: [`runner ${o.runner} is not configured in bay.json runners (a machine's ssh host goes in .djinn/bay.local.json)`] };
    const ledger = readLedger(ledgerFile(top)).entries;
    const co = checkoutTargets(top, o, ctx.tmpRoot);
    const cleanup = release.add(() => co.cleanup());
    try {
      co.dirty = untestedEdits(top, co.base.commit);
      planTargets(co, config, ledger, o, now);
      const rows = co.targets.flatMap((t) => t.selection);
      const est = estimate(rows, ledger, config);
      const plan = planLines(co, config, ledger, o, est);
      if (verb === 'plan') return { code: 0, out: plan.out, warn: [] };
      if (!plan.totalSel) return { code: 0, out: [...plan.out.filter((l) => l.startsWith('NOT TESTED')), 'Nothing to run: every known test is unchanged since its last clean run.'], warn: [] };
      const g = plan.guard;
      if (g.noLedger && !o.group) {
        return { code: 1, out: [], warn: [`refused by the guard: ${g.why} Ask the user per group, then pass --group <name>.`] };
      }
      if (g.needsGuardOk && !o.guardOk) {
        return { code: 1, out: [], warn: [`refused by the guard: ${g.why} Pass --guard-ok only after the user said yes.`] };
      }
      const res = await runBatch(top, config, ledger, co, o, now, log, est, g, release);
      res.out.unshift(...plan.out.filter((l) => l.startsWith('NOT TESTED')));
      return res;
    } finally {
      await cleanup();
    }
  } catch (e) {
    return { code: 1, out: [], warn: [e.message] };
  }
}

