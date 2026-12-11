/**
 * Test selection for the Test Bay: which known tests run this batch, and why; every other test is
 * skipped with the date it was last seen clean. Plus the full suite guard (open call 4), which
 * only reports and never decides.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-ledger.test.mjs on Linux
 *
 * A test runs when, checked in this order:
 *   failed last time      its latest line is fail or error
 *   skipped last time     its latest line is skipped: the body never ran, so nothing says it passes
 *   new                   no ledger line yet, or its last clean line recorded no touched files
 *   test file changed     its own file differs from what it last ran against
 *   global input changed  a file matching a config global input glob for its group has a different
 *                         sha256 from the one stored on the line's `globals`, or was added or removed
 *                         since. A line written before `globals` existed falls back to a git diff
 *                         against the commit it last ran at, and that commit cannot be found ("cannot
 *                         tell") when it was rebased, squashed, never pushed, or made inside a
 *                         throwaway merge clone.
 *   dep changed           a file it touched has a different sha256 now, or is gone (names the file)
 *   age check             its last clean run is older than config age_check.days; at most
 *                         ceil(age_check.max_share times the batch) of these, oldest first (open call 3)
 * Otherwise:  skip, "unchanged since <date of its last clean run>".
 *
 * The latest line of a test is the newest one overall, unless the caller passes opts.latest: the bay
 * command passes each target's own lines (same lane, or the merged tip and tip for those), because a
 * line's dep hashes come from the tree it ran on and never match another lane's tree.
 *
 * Config fields read (all optional; the shape of bay.json is owned by desk/bay/config.mjs):
 *   global_inputs  { glob: [group, ...] } or [{ glob, groups }]; group "*" or no groups means all
 *   age_check      { days, max_share } or false to turn it off
 *   guard          { max_share, batch_max_share }  share of known tests one target may select, and
 *                                       test runs across every target, as a share of one full suite
 *   ledger_exists  false                 says no ledger exists yet, so the guard trips
 *
 * @interacts  reads files in the worktree (sha256 of each dep and each global input, through
 *             ledger.hashFile); runs git in the worktree (ls-files once, for the files global inputs match;
 *             for old lines with no `globals`, diff --name-only against each distinct last tested commit).
 *             Writes nothing. Callers: the bay command, the Desk tab.
 * @deps       ./ledger.mjs, node:child_process. No other imports.
 * @complexity select O(E + K * D + F * I + C * G), E ledger lines, K known tests (about 2,400 on the largest
 *             repo), D deps per test (tens; each distinct path is hashed once and cached), F files in the
 *             worktree (thousands, listed once) times I global input globs (under 20), C distinct last tested
 *             commits of old lines (tens), G changed files per diff. guardFullSuite O(K), guardBatch O(1).
 * @alloc      per call: a hash cache of distinct dep paths, one global hash map per group, one changed-file
 *             set per distinct commit, and the result rows. Nothing retained between calls.
 */
import { execFileSync } from 'node:child_process';
import { hashFile, isClean, latestByTest, repoRel } from './ledger.mjs';

export const SELECT = {
  ageDays: 30,                   // open call 3: re-run a clean test whose last clean run is older than this
  ageMaxShare: 0.02,             // open call 3: age checks are capped at this share of the batch
  guardMaxShare: 0.6,            // open call 4: a selection over this share of known tests trips the guard
  guardBatchMaxShare: 1,         // a batch running more test runs than one full suite, over all targets, trips it too
  msPerDay: 24 * 60 * 60 * 1000,
  gitMaxBuffer: 64 * 1024 * 1024,
  allGroups: '*',
  testIdSeparator: '::',         // pytest node ids are file::name; a node test id is its file
};

/** Reason codes, with the words shown beside each one. */
export const REASONS = {
  failed_last_time: 'failed last time',
  skipped_last_time: 'skipped last time',
  new: 'new',
  test_file_changed: 'test file changed',
  global_input_changed: 'global input changed',
  dep_changed: 'dep changed',
  age_check: 'age check',
  same_file: 'runs with its file',   // set by the bay command: a pytest shard runs whole files (P1 HIGH-3)
  skip: 'skip',
};

/** A known test as { test, group, file }; a bare string is a test id with group "default". */
function knownRow(k) {
  const row = typeof k === 'string' ? { test: k } : { ...k };
  if (!row.test) throw new Error('every known test needs a "test" id');
  row.group = row.group || 'default';
  row.file = repoRel(row.file || row.test.split(SELECT.testIdSeparator)[0]);
  return row;
}

/** Turn a glob (**, *, ?) into an anchored regex over repo-relative posix paths. */
export function globToRegex(glob) {
  let re = '';
  const g = glob.replaceAll('\\', '/').replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** The config's global inputs as [{ glob, re, groups }], from either the map or the list form. */
function globalInputs(config) {
  const gi = config?.global_inputs;
  if (!gi) return [];
  const list = Array.isArray(gi)
    ? gi.map((x) => ({ glob: x.glob ?? x.path, groups: x.groups }))
    : Object.entries(gi).map(([glob, groups]) => ({ glob, groups }));
  return list.filter((x) => typeof x.glob === 'string' && x.glob).map((x) => {
    const groups = Array.isArray(x.groups) ? x.groups : (typeof x.groups === 'string' ? [x.groups] : []);
    return { glob: x.glob, re: globToRegex(x.glob), all: !groups.length || groups.includes(SELECT.allGroups), groups: new Set(groups) };
  });
}

/** Age check settings, or null when turned off. */
function ageSettings(config) {
  const a = config?.age_check;
  if (a === false || a === null) return null;
  return { days: a?.days ?? SELECT.ageDays, maxShare: a?.max_share ?? SELECT.ageMaxShare };
}

/** "2026-11-26 21:40 UTC": fixed to UTC so the words never depend on the machine's zone. */
export function shortDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
}

/**
 * Files changed in a worktree since a commit (committed, staged, unstaged, deleted and untracked), as
 * a Set of repo-relative paths, or null when the worktree is not a git repo or the commit is unknown.
 */
function changedSinceFactory(worktree) {
  const cache = new Map();
  let untracked;
  const git = (args) => execFileSync('git', ['--no-optional-locks', '-C', worktree, ...args],
    { encoding: 'utf8', maxBuffer: SELECT.gitMaxBuffer, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  return (commit) => {
    if (!commit) return null;
    if (cache.has(commit)) return cache.get(commit);
    let set = null;
    try {
      git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
      set = new Set(git(['diff', '--name-only', '--no-renames', '-z', commit, '--']).split('\0').filter(Boolean));
      if (untracked === undefined) untracked = git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
      for (const p of untracked) set.add(p);
    } catch { set = null; }
    cache.set(commit, set);
    return set;
  };
}

/**
 * The sha256 of every file in a worktree that a global input glob of a group matches, as a function of the
 * group: `(group) => { path: sha256 }`, or null when the group has no global input or the worktree's files
 * cannot be listed. The bay command stores the result on each ledger line as `globals`, and select compares
 * it the way it compares deps, so the check never needs the line's commit to be reachable (P1 HIGH-1: the
 * merged tip's commit exists only in a deleted clone; P1 MEDIUM-4: rebased, squashed and unpushed commits).
 *
 * @param worktree  the checkout to list and hash
 * @param config    the loaded bay.json (global_inputs)
 * @param hashNow   optional (path) => sha256 or null, a shared hash cache; defaults to hashFile in worktree
 * @complexity first call O(F) for F listed files (one git ls-files); each group once O(F * I + M * S), I
 *             globs of the group, M matching files of size S. Later calls for the same group O(1).
 * @alloc      the file list and one hash object per group, kept by the returned closure.
 */
export function globalInputHashes(worktree, config, hashNow = (p) => hashFile(worktree, p)) {
  const globals = globalInputs(config);
  const perGroup = new Map();
  let files;
  const list = () => {
    if (files === undefined) {
      try {
        files = execFileSync('git', ['--no-optional-locks', '-C', worktree, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
          { encoding: 'utf8', maxBuffer: SELECT.gitMaxBuffer, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
          .split('\0').filter(Boolean).sort();
      } catch { files = null; }
    }
    return files;
  };
  return (group) => {
    if (perGroup.has(group)) return perGroup.get(group);
    const mine = globals.filter((g) => g.all || g.groups.has(group));
    let out = null;
    const all = mine.length ? list() : null;
    if (all) {
      out = Object.fromEntries(all.filter((p) => mine.some((g) => g.re.test(p)))
        .map((p) => [p, hashNow(p)]).filter(([, h]) => h));
    }
    perGroup.set(group, out);
    return out;
  };
}

/**
 * The first global input path whose stored hash differs from the worktree now (changed, added or gone),
 * among paths the group's globs match today, or null when every one matches. Stored paths no glob matches
 * any more are ignored: they stopped being global inputs.
 */
function globalChanged(stored, nowHashes, mine) {
  const keys = new Set([...Object.keys(nowHashes), ...Object.keys(stored).filter((p) => mine.some((g) => g.re.test(p)))]);
  for (const p of [...keys].sort()) {
    const was = Object.hasOwn(stored, p) ? stored[p] : null;
    const is = Object.hasOwn(nowHashes, p) ? nowHashes[p] : null;
    if (was !== is) return { path: p, gone: is === null };
  }
  return null;
}

/**
 * Decide, for every known test, whether it runs and why.
 *
 * @param known     [{ test, group, file }] or test id strings: every test the repo has now
 * @param ledger    ledger lines (readLedger(...).entries), any order
 * @param worktree  the checkout the batch will test, where deps are hashed now
 * @param config    the loaded bay.json (fields above)
 * @param opts      { now, latest }: now is a function returning the time in ms, the one clock read (tests
 *                  pass a fake); latest is an optional Map of test id to the line to judge it by, in place
 *                  of the newest line overall
 * @returns [{ test, group, file, run, reason, why, path?, since?, never_ran? }] in the order of `known`.
 *          `reason` is a key of REASONS; `why` is the plain line shown; `path` names the changed file;
 *          `since` is the ran_at of the last clean run for a skip or an age check; `never_ran` is true
 *          for a test with no ledger line at all.
 *
 * @complexity O(E + K * D + F * I + C * G), see the module block.
 * @alloc      the result rows, a hash cache, one global hash map per group and a per-commit changed-file
 *             cache; all returned or dropped.
 */
export function select(known, ledger, worktree, config = {}, opts = {}) {
  const now = (opts.now || Date.now)();
  const latest = opts.latest || latestByTest(ledger || []);
  const globals = globalInputs(config);
  const age = ageSettings(config);
  const hashes = new Map();
  const hashNow = (p) => {
    if (!hashes.has(p)) hashes.set(p, hashFile(worktree, p));
    return hashes.get(p);
  };
  const changedSince = changedSinceFactory(worktree);
  const globalsNow = globalInputHashes(worktree, config, hashNow);

  const rows = known.map(knownRow).map((k) => {
    const base = { test: k.test, group: k.group, file: k.file };
    const last = latest.get(k.test);
    if (!last) return { ...base, run: true, reason: 'new', why: REASONS.new, never_ran: true };
    if (last.result === 'skipped') {
      return { ...base, run: true, reason: 'skipped_last_time', why: `${REASONS.skipped_last_time} (at ${shortDate(last.ran_at)})` };
    }
    if (!isClean(last)) {
      return { ...base, run: true, reason: 'failed_last_time', why: `${REASONS.failed_last_time} (${last.result} at ${shortDate(last.ran_at)})` };
    }
    const deps = Object.entries(last.deps || {});
    if (!deps.length) return { ...base, run: true, reason: 'new', why: `${REASONS.new}: no touched files recorded yet` };
    const changedDeps = deps.filter(([p, h]) => hashNow(p) !== h).map(([p]) => p).sort();
    const changedSet = new Set(changedDeps);

    if (k.file && (changedSet.has(k.file) || (!(k.file in last.deps) && changedSince(last.commit)?.has(k.file)))) {
      return { ...base, run: true, reason: 'test_file_changed', why: `${REASONS.test_file_changed}: ${k.file}`, path: k.file };
    }

    const mine = globals.filter((g) => g.all || g.groups.has(k.group));
    if (mine.length) {
      const fromDeps = changedDeps.find((p) => mine.some((g) => g.re.test(p)));
      if (fromDeps) return { ...base, run: true, reason: 'global_input_changed', why: `${REASONS.global_input_changed}: ${fromDeps}`, path: fromDeps };
      const stored = last.globals && typeof last.globals === 'object' && !Array.isArray(last.globals) ? last.globals : null;
      const nowHashes = stored ? globalsNow(k.group) : null;
      if (nowHashes) {
        const diff = globalChanged(stored, nowHashes, mine);
        if (diff) return { ...base, run: true, reason: 'global_input_changed', why: `${REASONS.global_input_changed}: ${diff.path}${diff.gone ? ' (gone)' : ''}`, path: diff.path };
      } else {
        // A line with no stored global hashes (written before they existed): diff against its commit.
        const changed = changedSince(last.commit);
        if (changed === null) {
          return { ...base, run: true, reason: 'global_input_changed', why: `${REASONS.global_input_changed}: cannot tell, last tested commit ${last.commit || '(none)'} not found` };
        }
        const hit = [...changed].sort().find((p) => mine.some((g) => g.re.test(p)));
        if (hit) return { ...base, run: true, reason: 'global_input_changed', why: `${REASONS.global_input_changed}: ${hit}`, path: hit };
      }
    }

    if (changedDeps.length) {
      const p = changedDeps[0];
      const gone = hashNow(p) === null;
      const more = changedDeps.length > 1 ? ` and ${changedDeps.length - 1} more` : '';
      return { ...base, run: true, reason: 'dep_changed', why: `${REASONS.dep_changed}: ${p}${gone ? ' (gone)' : ''}${more}`, path: p };
    }
    return { ...base, run: false, reason: 'skip', why: `${REASONS.skip}: unchanged since ${shortDate(last.ran_at)}`, since: last.ran_at };
  });

  if (age) {
    const batch = rows.filter((r) => r.run).length;
    const cap = batch ? Math.ceil(batch * age.maxShare) : 0;
    const limit = now - age.days * SELECT.msPerDay;
    rows.filter((r) => !r.run && Date.parse(r.since) < limit)
      .sort((a, b) => Date.parse(a.since) - Date.parse(b.since) || (a.test < b.test ? -1 : 1))
      .slice(0, cap)
      .forEach((r) => {
        const days = Math.floor((now - Date.parse(r.since)) / SELECT.msPerDay);
        Object.assign(r, { run: true, reason: 'age_check', why: `${REASONS.age_check}: last clean run ${shortDate(r.since)}, ${days} days ago` });
      });
  }
  return rows;
}

/**
 * The full suite guard (open call 4). It trips when the selection is over guard.max_share of the known
 * tests, or when there is no ledger yet (config.ledger_exists === false, or every known test is new).
 * It never refuses: it returns the reason in plain words and the groups to ask about one at a time.
 *
 * @param selection  the rows select() returned
 * @param known      the same known list given to select()
 * @param config     the loaded bay.json
 * @returns { tripped, why, selected, known, share, groups } where groups lists the selected tests'
 *          groups with their counts, for the per group question on a first run.
 *
 * @complexity O(K), K known tests.
 * @alloc      one count map and the returned object.
 */
export function guardFullSuite(selection, known, config = {}) {
  const max = config?.guard?.max_share ?? SELECT.guardMaxShare;
  const total = known.length;
  const chosen = selection.filter((r) => r.run);
  const share = total ? chosen.length / total : 0;
  const counts = new Map();
  for (const r of chosen) counts.set(r.group, (counts.get(r.group) || 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([group, count]) => ({ group, count }));
  const pct = (x) => `${Math.round(x * 100)}%`;
  const out = { tripped: false, why: null, selected: chosen.length, known: total, share, groups };
  const noLedger = config?.ledger_exists === false || (total > 0 && selection.length > 0 && selection.every((r) => r.never_ran));
  if (noLedger) {
    out.tripped = true;
    out.why = `No ledger exists yet, so every test looks new. Run one test group at a time and ask the user before each one (${groups.length} groups).`;
  } else if (share > max) {
    out.tripped = true;
    out.why = `This batch selects ${chosen.length} of ${total} known tests (${pct(share)}), over the ${pct(max)} limit. That is close to the full suite. Show the user why and ask again before running it.`;
  }
  return out;
}

/**
 * The batch guard: trips when the test runs of every target together pass guard.batch_max_share of one
 * full suite (default SELECT.guardBatchMaxShare). Each target can be under its own limit while twelve
 * lanes plus the merged tip add up to several full suites.
 *
 * @param selected  test runs over every target
 * @param known     the known tests of one target (the largest), standing for one full suite
 * @param config    the loaded bay.json
 * @returns { tripped, why, selected, known, share, max }
 *
 * @complexity O(1).
 * @alloc      the returned object.
 */
export function guardBatch(selected, known, config = {}) {
  const max = config?.guard?.batch_max_share ?? SELECT.guardBatchMaxShare;
  const share = known ? selected / known : 0;
  const pct = (x) => `${Math.round(x * 100)}%`;
  const tripped = known > 0 && share > max;
  const why = tripped
    ? `The whole batch runs ${selected} tests over every target, ${pct(share)} of one full suite of ${known}, over the ${pct(max)} batch limit. Show the user why and ask again before running it.`
    : null;
  return { tripped, why, selected, known, share, max };
}
