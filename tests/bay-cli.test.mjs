/**
 * `djinn-desk bay`: plan, run, briefs and history on a fixture repo with the real local runner.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed
 *
 * The fixture repo has seven node test files. Four lanes branch off main: one breaks a test, one is
 * clean, and two change values that only break a test once both are merged (a merge failure). The
 * flow: a first plan trips the guard (no ledger), a first run seeds the ledger one group at a time,
 * a second plan with no changes selects nothing, then the lanes run. The briefs name only the broken
 * lane, plus one merge brief that blames no lane. gcp-spot runs in dry run only and writes nothing.
 * The fix round cases at the end (P1 review, 2026-11-28) each build their own fixture repo.
 *
 * @interacts  makes a temp folder with fixture git repos; the command under test adds and removes
 *             worktrees there and spawns node test files through the local runner (systemd-run where it works).
 * @deps       node:test, node:assert, node:child_process, node:events, node:fs, node:os, node:path,
 *             ../desk/bay/cli.mjs, ../desk/bay/ledger.mjs, ../desk/server/bay.mjs, ../desk/bay/runners/ssh.mjs.
 * @complexity about 15 node test file runs across three batches in the chain, plus about 25 in the fix
 *             round cases and one 3 second slow test; ten seconds or so.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { bayCommand, makeScrubber, parseJunit, nodeJunit, parseBayArgs, pytestCommand, releaseOnSignal, scrubDeep, signalCode, widenToFiles, writeBriefs } from '../desk/bay/cli.mjs';
import { readRuns, runGrid, runSummary } from '../desk/server/bay.mjs';
import { appendLedger, hashDeps, readLedger, ledgerFile } from '../desk/bay/ledger.mjs';
import { readLanes } from '../desk/bay/lanes.mjs';
import { realExec } from '../desk/bay/runners/ssh.mjs';

const CLOCK_START = Date.UTC(2026, 10, 28, 9, 0, 0);
const CLOCK_STEP_MS = 1000;
const KNOWN_TESTS = 7;
const SLOTS = 2;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bay-cli-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A fake clock: each read is CLOCK_STEP_MS after the last. */
function fakeClock(start = CLOCK_START) { let t = start - CLOCK_STEP_MS; return () => (t += CLOCK_STEP_MS); }
const now = fakeClock();

const repo = path.join(tmp, 'repo');
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const testFile = (imports, body) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\n${imports}\ntest('t', () => { ${body} });\n`;

const BAY_JSON = {
  version: 1,
  groups: { node: { command: 'node --test {tests}', adapter: 'node', paths: ['tests/*.test.mjs'] } },
  runners: {
    local: { slots: SLOTS },
    'gcp-spot': { machine_type: 'e2-standard-4', region: 'us-central1', hourly_usd: 0.2, max_dollars: 5 },
  },
};

function makeRepo() {
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@localhost');
  write('.djinn/bay.json', JSON.stringify(BAY_JSON, null, 2));
  write('src/lib-a.mjs', 'export const double = (n) => n * 2;\n');
  write('src/lib-b.mjs', 'export const greet = (s) => `hi ${s}`;\n');
  write('src/lib-c.mjs', 'export const x = 1;\n');
  write('src/lib-d.mjs', 'export const y = 1;\n');
  write('tests/a.test.mjs', testFile("import { double } from '../src/lib-a.mjs';", 'assert.equal(double(2), 4);'));
  write('tests/b.test.mjs', testFile("import { greet } from '../src/lib-b.mjs';", "assert.match(greet('x'), /x/);"));
  write('tests/c.test.mjs', testFile("import { x } from '../src/lib-c.mjs';\nimport { y } from '../src/lib-d.mjs';", 'assert.ok(x + y < 4);'));
  for (const n of ['d', 'e', 'f', 'g']) write(`tests/${n}.test.mjs`, testFile('', 'assert.ok(true);'));
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  const lane = (name, rel, text) => {
    git('checkout', '-q', '-b', name, 'main');
    write(rel, text);
    git('commit', '-q', '-am', name);
    git('checkout', '-q', 'main');
  };
  lane('lane-broken', 'src/lib-a.mjs', 'export const double = (n) => n * 3;\n');
  lane('lane-clean', 'src/lib-b.mjs', 'export const greet = (s) => `hello ${s}`;\n');
  lane('lane-x', 'src/lib-c.mjs', 'export const x = 2;\n');
  lane('lane-y', 'src/lib-d.mjs', 'export const y = 2;\n');
}
makeRepo();

const LANES = ['--lanes', 'lane-broken', 'lane-clean', 'lane-x', 'lane-y'];
const logs = [];
const bay = (...argv) => bayCommand(argv, { cwd: repo, now, log: (l) => logs.push(l) });
const ledgerLines = () => readLedger(ledgerFile(repo)).entries;
const worktrees = () => git('worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;

test('args: --lanes takes words up to the next flag and splits commas', () => {
  const o = parseBayArgs(['--lanes', 'a', 'b,c', '--runner', 'local', '--yes']);
  assert.deepEqual(o.lanes, ['a', 'b', 'c']);
  assert.equal(o.runner, 'local');
  assert.equal(o.yes, true);
});

test('junit: the node driver output reads back, failures carry their message', () => {
  const xml = nodeJunit([
    { test: 'tests/a.test.mjs', result: 'pass', duration_ms: 120, exit: 0, timed_out: false, log: '' },
    { test: 'tests/b & c.test.mjs', result: 'fail', duration_ms: 50, exit: 1, timed_out: false, log: 'boom <here>' },
  ]);
  const cases = parseJunit(xml);
  assert.deepEqual(cases.map((c) => [c.name, c.result, c.time_ms]), [['tests/a.test.mjs', 'pass', 120], ['tests/b & c.test.mjs', 'fail', 50]]);
  assert.equal(cases[1].message, 'exit 1');
});

test('junit: a node failure message names the failing subtests from the TAP log, not only the exit code', () => {
  const log = ['ok 1 - fine', '# Subtest: slots', '    not ok 1 - never more than 2 at once', 'not ok 2 - slots', 'not ok 3 - stale lock <taken>', 'not ok 2 - slots'].join('\n');
  const [c] = parseJunit(nodeJunit([{ test: 'tests/r.test.mjs', result: 'fail', duration_ms: 9, exit: 1, timed_out: false, log }]));
  assert.equal(c.message, 'exit 1: not ok: never more than 2 at once; slots; stale lock <taken>');
});

test('run refuses without --runner and --yes', async () => {
  for (const argv of [['run'], ['run', '--runner', 'local'], ['run', '--yes']]) {
    const r = await bay(...argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.warn[0], /needs both --runner/);
  }
});

test('first plan: no ledger trips the guard and asks per group; run refuses without --group', async () => {
  const p = await bay('plan');
  assert.equal(p.code, 0);
  const text = p.out.join('\n');
  assert.match(text, new RegExp(`${KNOWN_TESTS} to run, 0 skipped of ${KNOWN_TESTS} known`));
  assert.match(text, /GUARD TRIPPED: .*No ledger exists yet/);
  assert.match(text, /--group <name>/);
  assert.match(text, /local: .* minutes on 2 slots/);
  assert.match(text, /gcp-spot: .*rate from bay.json, not a live price/);
  const r = await bay('run', '--runner', 'local', '--yes');
  assert.equal(r.code, 1);
  assert.match(r.warn[0], /refused by the guard/);
  assert.equal(ledgerLines().length, 0);
  assert.equal(worktrees(), 1, 'the temp worktrees are gone');
});

test('seed run on one group, then a second plan with no changes selects nothing', async () => {
  const r = await bay('run', '--runner', 'local', '--yes', '--group', 'node');
  assert.equal(r.code, 0, r.warn.join('\n'));
  assert.equal(r.record.totals.pass, KNOWN_TESTS);
  assert.equal(r.record.guard.accepted_by, '--group node');
  const lines = ledgerLines();
  assert.equal(lines.length, KNOWN_TESTS);
  const a = lines.find((e) => e.test === 'tests/a.test.mjs');
  assert.deepEqual(Object.keys(a.deps).sort(), ['src/lib-a.mjs', 'tests/a.test.mjs']);
  assert.equal(a.lane, null);
  assert.equal(a.result, 'pass');
  assert.ok(fs.existsSync(path.join(repo, '.djinn', 'bay', 'runs', `${r.id}.json`)));

  const p = await bay('plan', '--verbose');
  const text = p.out.join('\n');
  assert.match(text, new RegExp(`0 to run, ${KNOWN_TESTS} skipped`));
  assert.match(text, /Nothing to run/);
  assert.match(text, /SKIP {2}tests\/a\.test\.mjs {2}skip: unchanged since 2026-11-28/);
  const again = await bay('run', '--runner', 'local', '--yes');
  assert.match(again.out[0], /Nothing to run/);
  assert.equal(ledgerLines().length, KNOWN_TESTS);
});

test('lanes: plan selects only what each lane touched', async () => {
  const p = await bay('plan', ...LANES);
  const text = p.out.join('\n');
  assert.match(text, /lane lane-broken \(\w+\): 1 to run/);
  assert.match(text, /RUN {3}tests\/a\.test\.mjs {2}dep changed: src\/lib-a\.mjs/);
  assert.match(text, /lane lane-clean \(\w+\): 1 to run/);
  assert.match(text, /merged tip \(\w+\): 3 to run, 4 skipped/);
  assert.match(text, /Guard: ok/);
  assert.match(text, /bay run --runner <name> --yes --lanes lane-broken lane-clean lane-x lane-y/);
});

test('gcp-spot dry run prints the spot commands and writes nothing', async () => {
  const before = ledgerLines().length;
  logs.length = 0;
  const r = await bay('run', '--runner', 'gcp-spot', '--yes', '--dry-run', ...LANES);
  assert.equal(r.code, 0, r.warn.join('\n'));
  assert.match(r.out[0], /Dry run/);
  const printed = logs.join('\n');
  assert.match(printed, /\[dry run\] gcloud compute instances create .*--provisioning-model=SPOT/);
  assert.match(printed, /--max-run-duration=3h/);
  assert.match(printed, /--instance-termination-action=DELETE/);
  assert.match(printed, /\[dry run\] gcloud compute instances delete/);
  assert.equal(ledgerLines().length, before);
  assert.equal(worktrees(), 1);
});

let laneRun;
test('lane run: the broken lane fails, the merge failure blames no lane', async () => {
  const before = ledgerLines().length;
  const seenWhileRunning = [];
  const r = await bayCommand(['run', '--runner', 'local', '--yes', ...LANES], { cwd: repo, now, log: (l) => { logs.push(l); seenWhileRunning.push(worktrees()); } });
  assert.ok(seenWhileRunning.length > 0);
  assert.ok(seenWhileRunning.every((n) => n === 1), 'review fix: the targets are shared clones, never registered worktrees the Desk would list as lanes');
  assert.equal(r.code, 0, r.warn.join('\n'));
  laneRun = r.record;
  const bad = laneRun.tests.filter((t) => t.result === 'fail').map((t) => [t.target, t.test, t.merge_failure]).sort();
  assert.deepEqual(bad, [
    ['lane-lane-broken', 'tests/a.test.mjs', false],
    ['merge', 'tests/a.test.mjs', false],
    ['merge', 'tests/c.test.mjs', true],
  ]);
  assert.equal(laneRun.totals.merge_failures, 1);
  assert.deepEqual(laneRun.merge, { ok: true, conflict_lane: null });
  const text = r.out.join('\n');
  assert.match(text, /FAIL {2}tests\/c\.test\.mjs {2}on merged tip {2}\(merge failure: no lane failed it alone\)/);
  const lines = ledgerLines().slice(before);
  assert.equal(lines.length, laneRun.tests.length);
  assert.deepEqual([...new Set(lines.map((e) => e.lane))].sort((a, b) => String(a).localeCompare(String(b))),
    ['lane-broken', 'lane-clean', 'lane-x', 'lane-y', null]);
  const record = fs.readFileSync(path.join(repo, '.djinn', 'bay', 'runs', `${laneRun.id}.json`), 'utf8');
  assert.ok(!record.includes(tmp), 'the run record carries no absolute paths');
  assert.ok(!record.includes(os.homedir()), 'the run record carries no home path');
});

test('briefs: one for the broken lane, one merge brief, none for clean lanes', async () => {
  const r = await bay('briefs', laneRun.id);
  assert.equal(r.code, 0, r.warn.join('\n'));
  const dir = path.join(repo, '.djinn', 'bay', 'briefs', laneRun.id);
  // Review fix: one dispatch-shaped folder per target, named by the target id: context.md plus fixes/<id>.md.
  assert.deepEqual(fs.readdirSync(dir).sort(), ['lane-lane-broken', 'merge']);
  for (const t of ['lane-lane-broken', 'merge']) assert.deepEqual(fs.readdirSync(path.join(dir, t)).sort(), ['context.md', 'fixes']);
  const ctxText = fs.readFileSync(path.join(dir, 'lane-lane-broken', 'context.md'), 'utf8');
  const brokenCommit = laneRun.targets.find((t) => t.id === 'lane-lane-broken').commit;
  assert.match(ctxText, new RegExp(`^merge_base: ${brokenCommit}$`, 'm'), 'merge_base is the tested lane commit, as dispatch needs');
  assert.match(ctxText, /^base_branch: lane-broken$/m);
  const text = r.out.join('\n');
  assert.match(text, /in a checkout of lane-broken: \/djinn:dispatch --no-tests --no-review .*lane-lane-broken\/fixes\/lane-lane-broken\.md/);
  assert.doesNotMatch(text, /ready for \/djinn:dispatch/);
  const lane = fs.readFileSync(path.join(dir, 'lane-lane-broken', 'fixes', 'lane-lane-broken.md'), 'utf8');
  assert.match(lane, /^---\nid: BAY-[\w-]+-lane-lane-broken\n/);
  assert.match(lane, /--no-tests --no-review/);
  assert.match(lane, /status: pending/);
  assert.match(lane, /work_set:\n {2}files:\n {4}- "src\/lib-a\.mjs"\n {4}- "tests\/a\.test\.mjs"/);
  assert.doesNotMatch(lane, /lib-b|lib-c|lib-d/);
  assert.doesNotMatch(lane, /_<fill in/);
  const merge = fs.readFileSync(path.join(dir, 'merge', 'fixes', 'merge.md'), 'utf8');
  assert.match(merge, /MERGE FAILURE/);
  assert.match(merge, /tests\/c\.test\.mjs/);
  assert.match(merge, /No single lane is to blame/);
  assert.match(merge, /- "src\/lib-c\.mjs"\n {4}- "src\/lib-d\.mjs"/);
});

test('the Desk tab reads the run records this command writes (bay-run/1)', async () => {
  // Dogfood 2026-11-28: the tab read only its own assumed shape, so every real record showed 0 passed,
  // 0 failed and an empty grid. This drives the writer and the reader together.
  const { runs, skipped } = readRuns(repo);
  assert.deepEqual(skipped, []);
  const lane = runs.find((x) => x.id === laneRun.id);
  const g = runGrid(lane);
  assert.deepEqual(g.rows.map((x) => [x.label, x.kind]),
    [['lane-broken', 'lane'], ['lane-clean', 'lane'], ['lane-x', 'lane'], ['lane-y', 'lane'], ['(merged tip)', 'merge']]);
  assert.deepEqual(g.groups, ['node']);
  assert.deepEqual(g.rows.map((x) => x.cells.node.state), ['fail', 'pass', 'pass', 'pass', 'fail']);
  const tip = Object.fromEntries(g.rows[4].cells.node.tests.filter((x) => x.result === 'fail').map((x) => [x.test, x.mergeFailure]));
  assert.deepEqual(tip, { 'tests/a.test.mjs': false, 'tests/c.test.mjs': true }, 'the record\'s own merge_failure is used');
  assert.deepEqual(g.totals, { failures: 3, passed: laneRun.totals.pass, skipped: laneRun.totals.not_selected, mergeFailures: 1, ran: laneRun.tests.length });
  assert.equal(lane.bad, 0);
  assert.equal(lane.finishedAt, laneRun.stopped_at);
  assert.equal(lane.cost, null, 'local costs nothing');
  assert.deepEqual(lane.briefs.map((b) => [b.lane, b.rel]),
    [['lane-broken', `.djinn/bay/briefs/${laneRun.id}/lane-lane-broken/fixes/lane-lane-broken.md`], [null, `.djinn/bay/briefs/${laneRun.id}/merge/fixes/merge.md`]]);
  assert.deepEqual(runSummary(lane), { id: laneRun.id, startedAt: laneRun.started_at, runner: 'local', failures: 3, passed: laneRun.totals.pass });

  const seed = runGrid(runs.find((x) => x.id !== laneRun.id));
  assert.equal(seed.rows.length, 1);
  assert.equal(seed.rows[0].kind, 'tip', 'a run with no lanes is the tip, never the merged tip');
  assert.match(seed.rows[0].label, /^tip HEAD \([0-9a-f]{7}\)$/);
  assert.deepEqual(seed.totals, { failures: 0, passed: KNOWN_TESTS, skipped: 0, mergeFailures: 0, ran: KNOWN_TESTS });
});

test('review fix: each lane is judged by its own lines, so a second plan with no new commits reruns only what failed', async () => {
  const p = await bay('plan', ...LANES);
  const text = p.out.join('\n');
  assert.match(text, /lane lane-clean \(\w+\): 0 to run/);
  assert.match(text, /lane lane-x \(\w+\): 0 to run/, 'c.test on lane-x matches lane-x\'s own hashes, not the merged tip\'s');
  assert.match(text, /lane lane-y \(\w+\): 0 to run/);
  assert.match(text, /lane lane-broken \(\w+\): 1 to run, 6 skipped of 7 known \(1 failed last time\)/);
  assert.match(text, /merged tip \(\w+\): 2 to run, 5 skipped .*failed last time/);
  assert.match(text, /^Batch: 3 test runs over 5 target\(s\), 43% of one full suite of 7 \(batch limit 100%\)\.$/m);
});

test('review fix: --group no longer gets past a guard that tripped for a reason other than no ledger', async () => {
  const cfgFile = path.join(repo, '.djinn', 'bay.json');
  const saved = fs.readFileSync(cfgFile, 'utf8');
  try {
    fs.writeFileSync(cfgFile, JSON.stringify({ ...BAY_JSON, guard: { batch_max_share: 0.1 } }, null, 2));
    const p = await bay('plan', ...LANES);
    assert.match(p.out.join('\n'), /GUARD TRIPPED: The whole batch runs 3 tests over every target, 43% of one full suite of 7, over the 10% batch limit/);
    const r = await bay('run', '--runner', 'local', '--yes', '--group', 'node', ...LANES);
    assert.equal(r.code, 1);
    assert.match(r.warn[0], /refused by the guard: .*Pass --guard-ok only after the user said yes/);
  } finally {
    fs.writeFileSync(cfgFile, saved);
  }
});

test('review fix: mark-lane writes the marker in the worktree\'s git folder and keeps in-tree markers out of git add', async () => {
  const wt = path.join(tmp, 'lane-wt');
  const lanesFile = path.join(tmp, 'desk-home', 'state', 'djinn-lanes.json');
  git('worktree', 'add', '-q', '-b', 'marked-lane', wt, 'main');
  const r = await bayCommand(['mark-lane', wt], { cwd: repo, now, lanesFile });
  assert.equal(r.code, 0, r.warn.join('\n'));
  const gitDir = execFileSync('git', ['-C', wt, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
  assert.ok(fs.existsSync(path.join(gitDir, 'djinn-lane')));
  assert.ok(!fs.existsSync(path.join(wt, '.djinn', 'lane')), 'nothing is written in the working tree');
  fs.mkdirSync(path.join(wt, '.djinn'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.djinn', 'lane'), 'old marker\n');
  const status = execFileSync('git', ['-C', wt, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
  assert.doesNotMatch(status, /\.djinn\/lane/, 'the old in-tree marker is excluded, so git add -A never commits it');
  // P1 MEDIUM-9: the worktree is in the coordinator-owned lane list, once, so rewriting its .git pointer cannot unmark it.
  assert.deepEqual(readLanes(lanesFile), [fs.realpathSync(wt)]);
  const again = await bayCommand(['mark-lane', wt], { cwd: repo, now, lanesFile });
  assert.equal(again.code, 0);
  assert.deepEqual(readLanes(lanesFile), [fs.realpathSync(wt)], 'marking twice lists the lane once');
  const exclude = fs.readFileSync(execFileSync('git', ['-C', wt, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], { encoding: 'utf8' }).trim(), 'utf8');
  assert.equal(exclude.split('\n').filter((l) => l === '/.djinn/lane').length, 1, 'marking twice adds the exclude line once');
});

test('history: a test\'s dated lines, oldest first', async () => {
  const r = await bay('history', 'tests/a.test.mjs');
  assert.equal(r.code, 0);
  assert.match(r.out[0], /tests\/a\.test\.mjs: 3 dated line\(s\)/);
  assert.match(r.out[1], /2026-11-28 \d\d:\d\d UTC {2}PASS .* merged tip or tip/);
  assert.ok(r.out.some((l) => /FAIL .* lane lane-broken/.test(l)));
  const none = await bay('history', 'tests/nope.test.mjs');
  assert.equal(none.code, 1);
});

test('plan names uncommitted edits it cannot see, and ignores the bay\'s own .djinn files', async () => {
  // Dogfood 2026-11-28: a comment change left uncommitted gave "Nothing to run" and no word that the
  // edit was never looked at. The bay tests commits only, so the plan now says so.
  const clean = await bay('plan');
  assert.ok(!clean.out.some((l) => l.startsWith('NOT TESTED')), 'ledger and run records under .djinn/ do not count');
  const before = fs.readFileSync(path.join(repo, 'src/lib-c.mjs'), 'utf8');
  write('src/lib-c.mjs', `${before}// an edit nobody committed\n`);
  write('src/new-file.mjs', 'export const z = 3;\n');
  try {
    const p = await bay('plan');
    const line = p.out.find((l) => l.startsWith('NOT TESTED'));
    assert.ok(line, p.out.join('\n'));
    assert.match(line, /2 uncommitted or untracked path\(s\) in this checkout \(src\/lib-c\.mjs, src\/new-file\.mjs\)/);
    assert.match(line, /commit them to include them/);
    const lane = await bay('plan', '--base', 'lane-x');
    assert.ok(!lane.out.some((l) => l.startsWith('NOT TESTED')), 'a base other than HEAD is a commit, so nothing is hidden');
  } finally {
    write('src/lib-c.mjs', before);
    git('stash', 'push', '-q', '--include-untracked', '--', 'src/new-file.mjs');
  }
});

// ---------------------------------------------------------------------------------------------- fix round
// Each case below builds its own fixture repo under the same temp folder (removed by the test.after at the
// top), so none of them shifts a count in the ordered chain above (P1 DEBT-11).

/**
 * A fresh fixture repo for one case: files written and committed on main, then one branch per lane with
 * its own edits. Returns { dir, git, write, run, ledger } where run calls the bay command in that repo
 * with its own fake clock.
 */
function freshRepo(name, { bayJson, files, lanes = {} }) {
  const dir = path.join(tmp, name);
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  fs.mkdirSync(dir, { recursive: true });
  g('init', '-q', '-b', 'main');
  g('config', 'user.name', 'fixture');
  g('config', 'user.email', 'fixture@localhost');
  w('.djinn/bay.json', JSON.stringify(bayJson, null, 2));
  for (const [rel, text] of Object.entries(files)) w(rel, text);
  g('add', '-A');
  g('commit', '-q', '-m', 'fixture');
  for (const [lane, edits] of Object.entries(lanes)) {
    g('checkout', '-q', '-b', lane, 'main');
    for (const [rel, text] of Object.entries(edits)) w(rel, text);
    g('commit', '-q', '-am', lane);
    g('checkout', '-q', 'main');
  }
  const clock = fakeClock();
  const run = (...argv) => bayCommand(argv, { cwd: dir, now: clock, log: () => {} });
  return { dir, git: g, write: w, run, ledger: () => readLedger(ledgerFile(dir)).entries };
}

/** Six passing node tests; a and b import a lib each, so a lane that edits one lib selects one test. */
function sixNodeTests(extra = {}) {
  const files = {
    'src/lib-a.mjs': 'export const a = 1;\n',
    'src/lib-b.mjs': 'export const b = 1;\n',
    'src/config.json': '{ "mode": "test" }\n',
    'tests/a.test.mjs': testFile("import { a } from '../src/lib-a.mjs';", 'assert.equal(a, a);'),
    'tests/b.test.mjs': testFile("import { b } from '../src/lib-b.mjs';", 'assert.equal(b, b);'),
    ...extra,
  };
  for (const n of ['c', 'd', 'e', 'f']) files[`tests/${n}.test.mjs`] = testFile('', 'assert.ok(true);');
  return files;
}
const SIX_LANES = { 'lane-a': { 'src/lib-a.mjs': 'export const a = 2;\n' }, 'lane-b': { 'src/lib-b.mjs': 'export const b = 2;\n' } };

test('P1 HIGH-1: after a lanes run, the merged tip skips unchanged tests in a group with a global input', async () => {
  const bayJson = { ...BAY_JSON, global_inputs: { 'src/config.json': ['node'] } };
  const r = freshRepo('high1-globals', { bayJson, files: sixNodeTests(), lanes: SIX_LANES });
  const seed = await r.run('run', '--runner', 'local', '--yes', '--group', 'node');
  assert.equal(seed.code, 0, seed.warn.join('\n'));
  assert.ok(r.ledger().every((e) => e.globals && /^[0-9a-f]{64}$/.test(e.globals['src/config.json'])), 'every line stores the global input hash');
  const lanes = await r.run('run', '--runner', 'local', '--yes', '--lanes', 'lane-a', 'lane-b');
  assert.equal(lanes.code, 0, lanes.warn.join('\n'));
  assert.equal(lanes.record.totals.fail, 0);
  // The merge commit of that run lived only in its deleted clone. Before the fix every merged-tip line
  // pointed at it, so this plan said "global input changed: cannot tell" for each and selected them again.
  const text = (await r.run('plan', '--lanes', 'lane-a', 'lane-b')).out.join('\n');
  assert.doesNotMatch(text, /cannot tell/);
  assert.match(text, /merged tip \(\w+\): 0 to run, 6 skipped of 6 known/);
  assert.match(text, /Nothing to run/);
  // A global input edit on a lane is still seen, through the stored hashes.
  r.git('checkout', '-q', 'lane-a');
  r.write('src/config.json', '{ "mode": "prod" }\n');
  r.git('commit', '-q', '-am', 'config edit');
  r.git('checkout', '-q', 'main');
  const edited = (await r.run('plan', '--lanes', 'lane-a', 'lane-b')).out.join('\n');
  assert.match(edited, /RUN {3}tests\/c\.test\.mjs {2}global input changed: src\/config\.json/);
});

/** A run record shaped like bay-run/1 with one failing lane target, for the briefs cases. */
function forgedRun(id, targetId) {
  return {
    format: 'bay-run/1', id, started_at: '2026-11-29T01:01:01.000Z', runner: 'local', base: { ref: 'main', commit: 'a'.repeat(40) },
    targets: [{ id: targetId, kind: 'lane', lane: 'l', ref: 'l', commit: 'b'.repeat(40), changed_files: [] }],
    tests: [{ test: 'tests/a.test.mjs', target: targetId, lane: 'l', kind: 'lane', result: 'fail', why: 'new', merge_failure: false, message: '' }],
  };
}

test('P1 HIGH-2: bay briefs refuses a run record whose run id or target id climbs out of the briefs folder', async () => {
  const r = freshRepo('high2-briefs', { bayJson: BAY_JSON, files: sixNodeTests() });
  const outside = path.join(tmp, 'high2-escaped');
  const climb = path.relative(path.join(r.dir, '.djinn', 'bay', 'briefs', 'x'), outside);
  assert.throws(() => writeBriefs(r.dir, forgedRun('x', climb)), /target id .* is not a safe name/);
  assert.throws(() => writeBriefs(r.dir, forgedRun('..', 'lane-l')), /id is not a safe name/);
  assert.throws(() => writeBriefs(r.dir, forgedRun('x', '..')), /not a safe name/);
  assert.ok(!fs.existsSync(`${outside}.md`), 'nothing was written outside the repo');
  assert.ok(!fs.existsSync(outside));

  // Through the command: a committed record with a forged target id is refused, not written.
  r.write('.djinn/bay/runs/20261129-010101.json', JSON.stringify(forgedRun('20261129-010101', climb)));
  const res = await r.run('briefs', '20261129-010101');
  assert.equal(res.code, 1);
  assert.match(res.warn[0], /not a safe name/);
  assert.ok(!fs.existsSync(`${outside}.md`));

  // A committed symlink on the way redirects writes even with clean ids: refused too.
  const elsewhere = path.join(tmp, 'high2-elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.mkdirSync(path.join(r.dir, '.djinn', 'bay', 'briefs'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(r.dir, '.djinn', 'bay', 'briefs', 'linked'));
  assert.throws(() => writeBriefs(r.dir, forgedRun('linked', 'lane-l')), /symlinked folder/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);

  // A clean record still writes its brief.
  const ok = writeBriefs(r.dir, forgedRun('20261129-020202', 'lane-l'));
  assert.deepEqual(ok.map((w) => w.brief), ['.djinn/bay/briefs/20261129-020202/lane-l/fixes/lane-l.md']);
});

const PY_IDS = 10;   // ids in the one pytest file of the HIGH-3 case; one is skipped every batch
const PY_BAY_JSON = {
  ...BAY_JSON,
  groups: { py: { command: 'python3 -m pytest -q {tests}', adapter: 'pytest', paths: ['tests/test_*.py'] } },
};

test('P1 HIGH-3: a pytest id skipped every batch counts its whole file in the plan, the guard and the estimate', async () => {
  const r = freshRepo('high3-whole-file', { bayJson: PY_BAY_JSON, files: { 'tests/test_x.py': 'def test_0():\n    pass\n' } });
  const commit = r.git('rev-parse', 'HEAD');
  const deps = hashDeps(r.dir, ['tests/test_x.py']);
  const ids = Array.from({ length: PY_IDS }, (_, i) => `tests/test_x.py::test_${i}`);
  appendLedger(ledgerFile(r.dir), ids.map((test, i) => ({
    test, group: 'py', ran_at: '2026-11-27T09:00:00.000Z', result: i === 0 ? 'skipped' : 'pass', duration_ms: 60000,
    runner: 'local', commit, lane: null, deps,
  })));
  const text = (await r.run('plan')).out.join('\n');
  // Before the fix: "1 to run, 9 skipped" and "Guard: ok", while the shard ran all ten.
  assert.match(text, new RegExp(`tip HEAD \\(\\w+\\): ${PY_IDS} to run, 0 skipped of ${PY_IDS} known \\(1 skipped last time, ${PY_IDS - 1} runs with its file\\)`));
  assert.match(text, /RUN {3}tests\/test_x\.py::test_1 {2}runs with its file: tests\/test_x\.py/);
  assert.match(text, /GUARD TRIPPED: .*selects 10 of 10 known tests/);
  assert.match(text, new RegExp(`Estimate for ${PY_IDS} test runs`));
  const res = await r.run('run', '--runner', 'local', '--yes');
  assert.equal(res.code, 1);
  assert.match(res.warn[0], /refused by the guard/);
});

test('P1 HIGH-3: widenToFiles marks only same-file pytest rows; pytestCommand refuses a command with no {tests}', () => {
  const config = { groups: { py: { adapter: 'pytest' }, node: { adapter: 'node' } } };
  const rows = [
    { test: 'tests/test_x.py::a', group: 'py', file: 'tests/test_x.py', run: true, reason: 'new' },
    { test: 'tests/test_x.py::b', group: 'py', file: 'tests/test_x.py', run: false, reason: 'skip' },
    { test: 'tests/test_y.py::c', group: 'py', file: 'tests/test_y.py', run: false, reason: 'skip' },
    { test: 'tests/n.test.mjs', group: 'node', file: 'tests/n.test.mjs', run: false, reason: 'skip' },
  ];
  assert.deepEqual(widenToFiles(rows, config).map((x) => [x.test, x.run, x.reason]), [
    ['tests/test_x.py::a', true, 'new'],
    ['tests/test_x.py::b', true, 'same_file'],
    ['tests/test_y.py::c', false, 'skip'],
    ['tests/n.test.mjs', false, 'skip'],
  ]);
  assert.throws(() => pytestCommand('python3 -m pytest tests/', ['tests/test_x.py'], 'tip--py--1'), /needs \{tests\}/);
  assert.match(pytestCommand('python3 -m pytest {tests}', ['tests/test_x.py'], 'tip--py--1'), /^export PYTHONPATH=.* python3 -m pytest tests\/test_x\.py -p pytest_bay/);
});

test('P1 MEDIUM-1: with no ledger and lanes, --group alone does not get past the batch limit', async () => {
  const r = freshRepo('medium1-batch', { bayJson: BAY_JSON, files: sixNodeTests(), lanes: { 'lane-a': SIX_LANES['lane-a'] } });
  // Two targets (the lane and the merged tip), each with no ledger: 12 test runs, 200% of one suite of 6.
  const text = (await r.run('plan', '--lanes', 'lane-a')).out.join('\n');
  assert.match(text, /GUARD TRIPPED: lane lane-a \(\w+\): No ledger exists yet.* The whole batch runs 12 tests over every target, 200% of one full suite of 6/);
  assert.match(text, /No ledger yet: ask about one group at a time/);
  assert.match(text, /add --guard-ok only after a yes \(--group alone does not get past this one\)/);
  const refused = await r.run('run', '--runner', 'local', '--yes', '--group', 'node', '--lanes', 'lane-a');
  assert.equal(refused.code, 1, 'before the fix this ran two full copies of the group');
  assert.match(refused.warn[0], /refused by the guard: .*Pass --guard-ok only after the user said yes/);
  assert.equal(r.ledger().length, 0);
  const noGroup = await r.run('run', '--runner', 'local', '--yes', '--guard-ok', '--lanes', 'lane-a');
  assert.equal(noGroup.code, 1, '--guard-ok alone does not get past "no ledger"');
  assert.match(noGroup.warn[0], /pass --group <name>/);
  const both = await r.run('run', '--runner', 'local', '--yes', '--group', 'node', '--guard-ok', '--lanes', 'lane-a');
  assert.equal(both.code, 0, both.warn.join('\n'));
  assert.equal(both.record.guard.accepted_by, '--group node and --guard-ok');
});

/** A tip run record (no lanes) with one failed test, shaped like the real 20261128-154841 record. */
function tipRun(id, { target = 'tip' } = {}) {
  return {
    format: 'bay-run/1', id, started_at: '2026-11-29T03:03:03.000Z', runner: 'local', base: { ref: 'HEAD', commit: 'c'.repeat(40) }, merge: null,
    targets: [{ id: 'tip', kind: 'tip', lane: null, ref: 'HEAD', commit: 'c'.repeat(40), changed_files: [] }],
    tests: [
      { test: 'tests/a.test.mjs', target, lane: null, kind: 'tip', result: 'fail', why: 'new', merge_failure: false, message: 'exit 1' },
      { test: 'tests/b.test.mjs', target, lane: null, kind: 'tip', result: 'pass', why: 'new', merge_failure: false, message: '' },
    ],
  };
}

test('P1 MEDIUM-2: a tip run with failures gets a brief, and "has no failures" is only said when there are none', async () => {
  const r = freshRepo('medium2-tip', { bayJson: BAY_JSON, files: sixNodeTests() });
  const written = writeBriefs(r.dir, tipRun('20261129-030303'));
  assert.deepEqual(written.map((w) => [w.kind, w.lane, w.branch, w.brief]),
    [['tip', null, 'HEAD', '.djinn/bay/briefs/20261129-030303/tip/fixes/tip.md']]);
  const brief = fs.readFileSync(path.join(r.dir, written[0].brief), 'utf8');
  assert.match(brief, /^id: BAY-20261129-030303-tip$/m);
  assert.match(brief, /The tip `HEAD` \(commit c{7}\), tested with no lanes, fails 1 test\(s\)/);
  assert.match(brief, /- "tests\/a\.test\.mjs"/);
  assert.doesNotMatch(brief, /tests\/b\.test\.mjs/);
  const ctx = fs.readFileSync(path.join(r.dir, '.djinn/bay/briefs/20261129-030303/tip/context.md'), 'utf8');
  assert.match(ctx, new RegExp(`^merge_base: ${'c'.repeat(40)}$`, 'm'));

  r.write('.djinn/bay/runs/20261129-040404.json', JSON.stringify(tipRun('20261129-040404')));
  const res = await r.run('briefs', '20261129-040404');
  assert.equal(res.code, 0, res.warn.join('\n'));
  assert.match(res.out.join('\n'), /1 brief\(s\)[\s\S]*tip: in a checkout of HEAD: \/djinn:dispatch --no-tests --no-review .*tip\/fixes\/tip\.md/);

  // Failed rows that belong to no target a brief is written for: never "has no failures".
  r.write('.djinn/bay/runs/20261129-050505.json', JSON.stringify(tipRun('20261129-050505', { target: 'gone' })));
  const odd = await r.run('briefs', '20261129-050505');
  assert.equal(odd.code, 1);
  assert.doesNotMatch(odd.out.join('\n'), /has no failures/);
  assert.match(odd.warn[0], /has 1 failed result\(s\)/);
});

test('P1 MEDIUM-6: makeScrubber swaps checkout, tmp, home and login name for tokens; ssh user@host loses its user', () => {
  const scrub = makeScrubber({ checkouts: ['/w/repo'], home: '/home/alice', tmp: '/tmp', user: 'alice' });
  assert.equal(scrub('/w/repo/tests/x.py: boom'), '<checkout>/tests/x.py: boom');
  assert.equal(scrub("FileNotFoundError: '/tmp/pytest-of-alice/pytest-12/test_x0/a.txt'"), "FileNotFoundError: '<tmp>/pytest-of-<user>/pytest-12/test_x0/a.txt'");
  assert.equal(scrub('/home/alice/.cache/x'), '<home>/.cache/x');
  assert.equal(scrub('/home/bob/bay-r1/checkouts/tip/x.py'), '<home>/bay-r1/checkouts/tip/x.py', 'a remote home is scrubbed too');
  assert.equal(scrub('/Users/carol/x'), '<home>/x');
  assert.equal(scrub('assert malice == alicex'), 'assert malice == alicex', 'the login name is replaced only as a word of its own');
  assert.equal(makeScrubber({ home: '/home/al', tmp: '/tmp', user: 'al' })('al is fine'), 'al is fine', 'a short login name is left alone');
  assert.deepEqual(scrubDeep({ runner: 'ssh', host: 'alice@buildbox', slots: 8, note: ['/home/alice/x'] }, scrub),
    { runner: 'ssh', host: '<user>@buildbox', slots: 8, note: ['<home>/x'] });
});

test('P1 MEDIUM-6: a failure message naming the home and temp folders reaches neither the run record nor the brief', async () => {
  const home = os.homedir();
  const user = os.userInfo().username;
  const where = `${home}/data and ${os.tmpdir()}/pytest-of-${user}/p0`;
  const r = freshRepo('medium6-scrub', {
    bayJson: BAY_JSON,
    files: { 'tests/leak.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest(${JSON.stringify(`reads ${where}`)}, () => { assert.fail('no'); });\n` },
  });
  const res = await r.run('run', '--runner', 'local', '--yes', '--group', 'node');
  assert.equal(res.code, 0, res.warn.join('\n'));
  const row = res.record.tests.find((x) => x.test === 'tests/leak.test.mjs');
  assert.equal(row.result, 'fail');
  assert.match(row.message, /reads <home>\/data and <tmp>\/pytest-of-<user>\/p0/, row.message);
  const record = fs.readFileSync(path.join(r.dir, '.djinn', 'bay', 'runs', `${res.id}.json`), 'utf8');
  assert.ok(!record.includes(home), 'no home path in the committed record');
  assert.ok(!record.includes(`pytest-of-${user}`), 'no login name in the committed record');
  const b = await r.run('briefs', res.id);
  assert.equal(b.code, 0, b.warn.join('\n'));
  const brief = fs.readFileSync(path.join(r.dir, '.djinn', 'bay', 'briefs', res.id, 'tip', 'fixes', 'tip.md'), 'utf8');
  assert.ok(!brief.includes(home), 'no home path in the brief');
  assert.match(brief, /<home>\/data/);
});

test('P1 MEDIUM-7: releaseOnSignal runs each step once, newest first, then exits 128 plus the signal number', async () => {
  assert.deepEqual(['SIGINT', 'SIGTERM', 'SIGHUP'].map(signalCode), [130, 143, 129]);
  const signals = new EventEmitter();
  const exits = [];
  const order = [];
  const release = releaseOnSignal({ signals, exit: (c) => exits.push(c) });
  const cleanup = release.add(() => { order.push('checkouts'); });
  const teardown = release.add(() => { order.push('runner'); });
  assert.equal(signals.listenerCount('SIGTERM'), 1);
  signals.emit('SIGTERM');
  await teardown();
  await cleanup();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['runner', 'checkouts'], 'the runner goes before the checkouts it lives in, each once');
  assert.deepEqual(exits, [143]);
  assert.equal(release.caught, 'SIGTERM');
  assert.throws(() => release.check(), /stopped by SIGTERM/);
  signals.emit('SIGINT');
  assert.deepEqual(exits, [143, 143], 'a second signal exits at once');
  await release.close();
  assert.deepEqual(order, ['runner', 'checkouts']);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) assert.equal(signals.listenerCount(sig), 0, `${sig} handler removed`);
});

const SLOW_TEST_MS = 3000;   // long enough for the signal to land while the shard runs

test('P1 MEDIUM-7: a SIGTERM mid run tears the runner down, removes the temp checkouts and exits 143', async () => {
  const r = freshRepo('medium7-signal', {
    bayJson: BAY_JSON,
    files: { 'tests/slow.test.mjs': `import test from 'node:test';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, ${SLOW_TEST_MS})); });\n` },
  });
  const tmpRoot = path.join(tmp, 'medium7-tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const signals = new EventEmitter();
  const exits = [];
  const log = (l) => { if (/checkout\(s\) ready/.test(l)) setImmediate(() => signals.emit('SIGTERM')); };
  const res = await bayCommand(['run', '--runner', 'local', '--yes', '--group', 'node'], { cwd: r.dir, now: fakeClock(), log, signals, exit: (c) => exits.push(c), tmpRoot });
  assert.deepEqual(exits, [143], 'before the fix nothing listened, so a kill skipped teardown and cleanup');
  assert.equal(res.code, 143);
  assert.match(res.warn.join('\n'), /stopped by SIGTERM/);
  assert.deepEqual(fs.readdirSync(tmpRoot), [], 'the temp clones and bundles are gone');
  assert.equal(r.ledger().length, 0, 'nothing written after the signal');
  assert.ok(!fs.existsSync(path.join(r.dir, '.djinn', 'bay', 'runs')), 'no run record');
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});

const CHILD_MS = 500;   // how long the child of the exec case runs

test('P1 MEDIUM-7: the ssh and gcp-spot default exec no longer blocks, so a signal handler can run mid call', async () => {
  let ticked = false;
  const p = realExec([process.execPath, '-e', `setTimeout(() => process.stdout.write('done'), ${CHILD_MS})`]);
  setImmediate(() => { ticked = true; });
  assert.ok(p instanceof Promise, 'before the fix this was spawnSync and returned only after the child ended');
  const r = await p;
  assert.ok(ticked, 'the event loop ran while the child ran');
  assert.equal(r.status, 0);
  assert.equal(String(r.stdout), 'done');
  const live = new Set();
  const killed = realExec([process.execPath, '-e', `setTimeout(() => {}, ${CHILD_MS * 10})`], { live });
  assert.equal(live.size, 1, 'the running child is listed, so teardown can stop it');
  for (const c of live) c.kill('SIGTERM');
  const k = await killed;
  assert.equal(k.status, null);
  assert.match(k.stderr, /killed by SIGTERM/);
  assert.equal(live.size, 0);
  const missing = await realExec(['djinn-bay-no-such-program']);
  assert.equal(missing.status, null);
});
