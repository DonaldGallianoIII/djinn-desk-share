/**
 * Test Bay step S1: the ledger and test selection. A fixture git repo with three tests and two source
 * files; ledger lines are hashed from it, then files change and the selection is checked.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; passes on Linux
 *
 * @interacts  creates a temp folder with a git repo; removes it after. No network, no real clock in logic.
 * @deps       desk/bay/ledger.mjs, desk/bay/select.mjs, node:test, git on PATH.
 * @complexity a handful of files and ledger lines per test.
 * @alloc      the temp folder, removed in test.after.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { appendLedger, compactLedger, hashDeps, historyFor, latestByTest, ledgerFile, readLedger } = await import(path.join(ROOT, 'desk', 'bay', 'ledger.mjs'));
const { select, guardFullSuite, guardBatch, globToRegex, globalInputHashes, REASONS, SELECT } = await import(path.join(ROOT, 'desk', 'bay', 'select.mjs'));

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-28T12:00:00Z');
const fakeNow = () => NOW;
const RAN_AT = '2026-11-26T21:40:00Z';
const GUARD_KNOWN = 100;
const GUARD_TRIP = 61;
const GUARD_OK = 60;
const AGE_BATCH = 120;            // ceil(120 * 0.02) = 3 age checks allowed
const AGE_OLD = 5;
const AGE_CAP = Math.ceil(AGE_BATCH * SELECT.ageMaxShare);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-bay-ledger-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

/** A repo with src/x.mjs, src/y.mjs, a migration, and three test files. a touches x, b touches y, c touches x and y. */
function fixtureRepo(name) {
  const repo = path.join(tmp, name);
  const files = {
    'src/x.mjs': 'export const x = 1;\n',
    'src/y.mjs': 'export const y = 2;\n',
    'migrations/001.sql': 'create table t (id int);\n',
    'tests/a.test.mjs': "import '../src/x.mjs';\n",
    'tests/b.test.mjs': "import '../src/y.mjs';\n",
    'tests/c.test.mjs': "import '../src/x.mjs'; import '../src/y.mjs';\n",
  };
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), body);
  }
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, 'config', 'user.name', 'Test Person');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return { repo, commit: git(repo, 'rev-parse', 'HEAD') };
}

const TOUCHED = {
  'tests/a.test.mjs': ['tests/a.test.mjs', 'src/x.mjs'],
  'tests/b.test.mjs': ['tests/b.test.mjs', 'src/y.mjs'],
  'tests/c.test.mjs': ['tests/c.test.mjs', 'src/x.mjs', 'src/y.mjs'],
};
const KNOWN = Object.keys(TOUCHED).map((t) => ({ test: t, group: 'unit' }));

function line(repo, commit, t, over = {}) {
  return { test: t, group: 'unit', ran_at: RAN_AT, result: 'pass', duration_ms: 120, runner: 'local', commit, lane: null, deps: hashDeps(repo, TOUCHED[t]), ...over };
}
function passAll(repo, commit, over = {}) { return Object.keys(TOUCHED).map((t) => line(repo, commit, t, over)); }
const byTest = (rows) => Object.fromEntries(rows.map((r) => [r.test, r]));
const ran = (rows) => rows.filter((r) => r.run).map((r) => r.test).sort();

test('the ledger round trips: append checks every field, read skips bad lines, latest wins by time', () => {
  const { repo, commit } = fixtureRepo('r-roundtrip');
  const file = ledgerFile(repo);
  assert.equal(appendLedger(file, passAll(repo, commit)), 3);
  assert.throws(() => appendLedger(file, [line(repo, commit, 'tests/a.test.mjs'), { ...line(repo, commit, 'tests/b.test.mjs'), result: 'maybe' }]), /line 2 of 2: field "result"/);
  assert.throws(() => appendLedger(file, { ...line(repo, commit, 'tests/a.test.mjs'), ran_at: 'yesterday' }), /field "ran_at"/);
  fs.appendFileSync(file, 'not json\n');
  appendLedger(file, line(repo, commit, 'tests/a.test.mjs', { ran_at: '2026-11-27T08:00:00Z', result: 'fail' }));
  appendLedger(file, line(repo, commit, 'tests/a.test.mjs', { ran_at: '2026-11-20T08:00:00Z' }));   // older, arrives late
  const { entries, bad } = readLedger(file);
  assert.equal(entries.length, 5);
  assert.equal(bad, 1);
  assert.equal(latestByTest(entries).get('tests/a.test.mjs').result, 'fail');
  assert.deepEqual(historyFor(entries, 'tests/a.test.mjs').map((e) => e.ran_at), ['2026-11-20T08:00:00Z', RAN_AT, '2026-11-27T08:00:00Z']);
  const first = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]);
  assert.deepEqual(Object.keys(first), ['test', 'group', 'ran_at', 'result', 'duration_ms', 'runner', 'commit', 'lane', 'deps']);
  assert.match(first.deps['src/x.mjs'], /^[0-9a-f]{64}$/);
});

test('compact keeps the newest lines per test in time order and drops bad lines', () => {
  const { repo, commit } = fixtureRepo('r-compact');
  const file = ledgerFile(repo);
  const days = ['2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24'];
  for (const d of days) appendLedger(file, passAll(repo, commit, { ran_at: `${d}T10:00:00Z` }));
  fs.appendFileSync(file, '{"half":\n');
  const r = compactLedger(file, 2);
  assert.deepEqual(r, { kept: 6, dropped: 7 });
  const { entries, bad } = readLedger(file);
  assert.equal(bad, 0);
  assert.deepEqual(historyFor(entries, 'tests/b.test.mjs').map((e) => e.ran_at.slice(0, 10)), days.slice(-2));
  assert.ok(!fs.existsSync(file + '.compact-tmp'));
});

test('a symlinked ledger is refused', () => {
  const { repo, commit } = fixtureRepo('r-symlink');
  const elsewhere = path.join(tmp, 'elsewhere.jsonl');
  fs.writeFileSync(elsewhere, '');
  fs.mkdirSync(path.dirname(ledgerFile(repo)), { recursive: true });
  fs.symlinkSync(elsewhere, ledgerFile(repo));
  assert.throws(() => appendLedger(ledgerFile(repo), line(repo, commit, 'tests/a.test.mjs')), /symlinked ledger/);
  assert.throws(() => readLedger(ledgerFile(repo)), /symlinked ledger/);
});

test('nothing changed: every passing test is skipped with its date', () => {
  const { repo, commit } = fixtureRepo('r-unchanged');
  const rows = select(KNOWN, passAll(repo, commit), repo, {}, { now: fakeNow });
  assert.deepEqual(ran(rows), []);
  for (const r of rows) {
    assert.equal(r.reason, 'skip');
    assert.equal(r.why, 'skip: unchanged since 2026-11-26 21:40 UTC');
    assert.equal(r.since, RAN_AT);
  }
});

test('changing one dep selects exactly the tests that touched it, naming the file', () => {
  const { repo, commit } = fixtureRepo('r-dep');
  const ledger = passAll(repo, commit);
  fs.writeFileSync(path.join(repo, 'src/y.mjs'), 'export const y = 3;\n');
  const rows = byTest(select(KNOWN, ledger, repo, {}, { now: fakeNow }));
  assert.deepEqual(ran(Object.values(rows)), ['tests/b.test.mjs', 'tests/c.test.mjs']);
  assert.equal(rows['tests/b.test.mjs'].reason, 'dep_changed');
  assert.equal(rows['tests/b.test.mjs'].path, 'src/y.mjs');
  assert.equal(rows['tests/b.test.mjs'].why, `${REASONS.dep_changed}: src/y.mjs`);
  assert.equal(rows['tests/a.test.mjs'].reason, 'skip');
});

test('a deleted dep counts as changed and says gone', () => {
  const { repo, commit } = fixtureRepo('r-gone');
  const ledger = passAll(repo, commit);
  fs.rmSync(path.join(repo, 'src/x.mjs'));
  const rows = byTest(select(KNOWN, ledger, repo, {}, { now: fakeNow }));
  assert.deepEqual(ran(Object.values(rows)), ['tests/a.test.mjs', 'tests/c.test.mjs']);
  assert.equal(rows['tests/a.test.mjs'].why, 'dep changed: src/x.mjs (gone)');
});

test('an edited test file is reported as test file changed, before its deps', () => {
  const { repo, commit } = fixtureRepo('r-testfile');
  const ledger = passAll(repo, commit);
  fs.appendFileSync(path.join(repo, 'tests/c.test.mjs'), '// one more case\n');
  fs.writeFileSync(path.join(repo, 'src/x.mjs'), 'export const x = 9;\n');
  const rows = byTest(select(KNOWN, ledger, repo, {}, { now: fakeNow }));
  assert.equal(rows['tests/c.test.mjs'].reason, 'test_file_changed');
  assert.equal(rows['tests/a.test.mjs'].reason, 'dep_changed');
  assert.equal(rows['tests/b.test.mjs'].reason, 'skip');
});

test('a failed test is reselected even when nothing changed; a new test is selected as new', () => {
  const { repo, commit } = fixtureRepo('r-failed');
  const ledger = passAll(repo, commit);
  ledger.push(line(repo, commit, 'tests/b.test.mjs', { ran_at: '2026-11-27T09:00:00Z', result: 'fail' }));
  const known = [...KNOWN, { test: 'tests/d.test.mjs', group: 'unit' }];
  const rows = byTest(select(known, ledger, repo, {}, { now: fakeNow }));
  assert.deepEqual(ran(Object.values(rows)), ['tests/b.test.mjs', 'tests/d.test.mjs']);
  assert.equal(rows['tests/b.test.mjs'].reason, 'failed_last_time');
  assert.match(rows['tests/b.test.mjs'].why, /^failed last time \(fail at 2026-11-27 09:00 UTC\)$/);
  assert.equal(rows['tests/d.test.mjs'].reason, 'new');
  assert.equal(rows['tests/a.test.mjs'].reason, 'skip');
});

test('a global input changed since the last tested commit reselects only its groups', () => {
  const { repo, commit } = fixtureRepo('r-global');
  const ledger = passAll(repo, commit);
  ledger.push({ ...line(repo, commit, 'tests/a.test.mjs'), test: 'tests/ui.test.mjs', group: 'ui' });
  const known = [...KNOWN, { test: 'tests/ui.test.mjs', group: 'ui' }];
  const config = { global_inputs: { 'migrations/**': ['unit'] } };
  assert.deepEqual(ran(select(known, ledger, repo, config, { now: fakeNow })), []);
  fs.writeFileSync(path.join(repo, 'migrations/002.sql'), 'alter table t add column n int;\n');   // untracked, new
  const rows = byTest(select(known, ledger, repo, config, { now: fakeNow }));
  assert.deepEqual(ran(Object.values(rows)), ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs']);
  assert.equal(rows['tests/a.test.mjs'].reason, 'global_input_changed');
  assert.equal(rows['tests/a.test.mjs'].path, 'migrations/002.sql');
  assert.equal(rows['tests/ui.test.mjs'].reason, 'skip');
  const lost = byTest(select(KNOWN, passAll(repo, 'f'.repeat(40)), repo, config, { now: fakeNow }));
  assert.equal(lost['tests/a.test.mjs'].reason, 'global_input_changed');
  assert.match(lost['tests/a.test.mjs'].why, /cannot tell/);
});

test('P1 HIGH-1 and MEDIUM-4: a line with stored global input hashes is judged by them, not by a commit no clone can find', () => {
  const config = { global_inputs: { 'migrations/**': ['unit'] } };
  const lost = 'f'.repeat(40);   // the merged tip's commit after its clone is deleted, or a rebased one
  const { repo } = fixtureRepo('r-global-hash');
  const globals = globalInputHashes(repo, config)('unit');
  assert.deepEqual(Object.keys(globals), ['migrations/001.sql']);
  assert.match(globals['migrations/001.sql'], /^[0-9a-f]{64}$/);
  assert.equal(globalInputHashes(repo, config)('ui'), null, 'a group with no global input stores nothing');
  const ledger = passAll(repo, lost, { globals });
  assert.deepEqual(ran(select(KNOWN, ledger, repo, config, { now: fakeNow })), [], 'same hashes: skip, though the commit is gone');

  // The line survives the ledger file: append keeps the field, read gives it back.
  const file = ledgerFile(repo);
  appendLedger(file, ledger);
  assert.deepEqual(readLedger(file).entries[0].globals, globals);
  assert.throws(() => appendLedger(file, line(repo, lost, 'tests/a.test.mjs', { globals: ['x'] })), /field "globals"/);

  // A stored path that is no longer in the tree is gone.
  const gone = byTest(select(KNOWN, passAll(repo, lost, { globals: { ...globals, 'migrations/000.sql': 'a'.repeat(64) } }), repo, config, { now: fakeNow }));
  assert.match(gone['tests/a.test.mjs'].why, /migrations\/000\.sql \(gone\)$/);

  // An old line with no `globals` keeps the old rule: an unknown commit cannot tell, so the test runs.
  assert.match(byTest(select(KNOWN, passAll(repo, lost), repo, config, { now: fakeNow }))['tests/a.test.mjs'].why, /cannot tell/);

  fs.writeFileSync(path.join(repo, 'migrations/001.sql'), 'create table t (id bigint);\n');
  const edited = byTest(select(KNOWN, ledger, repo, config, { now: fakeNow }));
  assert.deepEqual(ran(Object.values(edited)), Object.keys(TOUCHED).sort());
  assert.equal(edited['tests/a.test.mjs'].reason, 'global_input_changed');
  assert.equal(edited['tests/a.test.mjs'].path, 'migrations/001.sql');
  assert.doesNotMatch(edited['tests/a.test.mjs'].why, /cannot tell/);

  const added = fixtureRepo('r-global-hash-added').repo;
  const addedLedger = passAll(added, lost, { globals: globalInputHashes(added, config)('unit') });
  fs.writeFileSync(path.join(added, 'migrations/002.sql'), 'alter table t add column n int;\n');   // untracked, new
  assert.equal(byTest(select(KNOWN, addedLedger, added, config, { now: fakeNow }))['tests/a.test.mjs'].path, 'migrations/002.sql');
});

test('glob matching: ** spans folders, * stays in one', () => {
  assert.ok(globToRegex('migrations/**').test('migrations/2026/001.sql'));
  assert.ok(globToRegex('**/conftest.py').test('conftest.py'));
  assert.ok(globToRegex('**/conftest.py').test('a/b/conftest.py'));
  assert.ok(!globToRegex('*.lock').test('sub/x.lock'));
  assert.ok(globToRegex('package-lock.json').test('package-lock.json'));
  assert.ok(!globToRegex('package-lock.json').test('packageXlock.json'));
});

test('age check: old clean tests ride along, oldest first, capped at 2% of the batch (fake clock)', () => {
  const { repo, commit } = fixtureRepo('r-age');
  const known = [];
  const ledger = [];
  for (let i = 0; i < AGE_BATCH; i++) {
    const t = `tests/new-${i}.test.mjs`;
    known.push({ test: t, group: 'unit' });
  }
  for (let i = 0; i < AGE_OLD; i++) {
    const t = `tests/old-${i}.test.mjs`;
    known.push({ test: t, group: 'unit' });
    const ranAt = new Date(NOW - (SELECT.ageDays + 1 + i) * DAY_MS).toISOString();
    ledger.push({ test: t, group: 'unit', ran_at: ranAt, result: 'pass', duration_ms: 5, runner: 'local', commit, lane: null, deps: hashDeps(repo, ['src/x.mjs']) });
  }
  const fresh = 'tests/fresh.test.mjs';
  known.push({ test: fresh, group: 'unit' });
  ledger.push({ test: fresh, group: 'unit', ran_at: new Date(NOW - DAY_MS).toISOString(), result: 'pass', duration_ms: 5, runner: 'local', commit, lane: null, deps: hashDeps(repo, ['src/x.mjs']) });

  const rows = byTest(select(known, ledger, repo, {}, { now: fakeNow }));
  const aged = Object.values(rows).filter((r) => r.reason === 'age_check').map((r) => r.test).sort();
  assert.equal(aged.length, AGE_CAP);
  assert.deepEqual(aged, ['tests/old-2.test.mjs', 'tests/old-3.test.mjs', 'tests/old-4.test.mjs']);
  assert.match(rows['tests/old-4.test.mjs'].why, /^age check: last clean run .* 35 days ago$/);
  assert.equal(rows[fresh].reason, 'skip');
  const later = () => NOW + SELECT.ageDays * DAY_MS;
  const noOld = known.filter((k) => !k.test.startsWith('tests/old-'));
  assert.equal(byTest(select(noOld, ledger, repo, {}, { now: later }))[fresh].reason, 'age_check', 'a month on, the fresh test is due too');
  const off = Object.values(select(known, ledger, repo, { age_check: false }, { now: fakeNow }));
  assert.equal(off.filter((r) => r.reason === 'age_check').length, 0);
  const idle = select(known.filter((k) => !k.test.startsWith('tests/new-')), ledger, repo, {}, { now: fakeNow });
  assert.equal(idle.filter((r) => r.run).length, 0, 'no batch, no age checks');
});

test('guard: 61% selected trips with the reason in words; 60% does not', () => {
  const known = Array.from({ length: GUARD_KNOWN }, (_, i) => ({ test: `t${i}`, group: i % 2 ? 'api' : 'ui' }));
  const sel = (n) => known.map((k, i) => ({ ...k, run: i < n, reason: i < n ? 'dep_changed' : 'skip', why: '' }));
  const tripped = guardFullSuite(sel(GUARD_TRIP), known, {});
  assert.equal(tripped.tripped, true);
  assert.match(tripped.why, /61 of 100 known tests \(61%\), over the 60% limit/);
  assert.match(tripped.why, /ask again/);
  const ok = guardFullSuite(sel(GUARD_OK), known, {});
  assert.equal(ok.tripped, false);
  assert.equal(ok.why, null);
  assert.deepEqual(ok.groups, [{ group: 'api', count: 30 }, { group: 'ui', count: 30 }]);
});

test('review fix: a skipped result is not clean, so the test is picked again next batch', () => {
  const { repo, commit } = fixtureRepo('r-skipped');
  const ledger = passAll(repo, commit);
  ledger.push(line(repo, commit, 'tests/b.test.mjs', { ran_at: '2026-11-27T09:00:00Z', result: 'skipped' }));
  const rows = byTest(select(KNOWN, ledger, repo, {}, { now: fakeNow }));
  assert.equal(rows['tests/b.test.mjs'].run, true);
  assert.equal(rows['tests/b.test.mjs'].reason, 'skipped_last_time');
  assert.equal(rows['tests/b.test.mjs'].why, `${REASONS.skipped_last_time} (at 2026-11-27 09:00 UTC)`);
  assert.equal(rows['tests/a.test.mjs'].reason, 'skip');
});

test('review fix: the batch guard adds every target up against one full suite', () => {
  const ok = guardBatch(GUARD_KNOWN, GUARD_KNOWN, {});
  assert.equal(ok.tripped, false, 'exactly one full suite is at the default limit, not over it');
  const over = guardBatch(GUARD_KNOWN + 1, GUARD_KNOWN, {});
  assert.equal(over.tripped, true);
  assert.match(over.why, /runs 101 tests over every target, 101% of one full suite of 100, over the 100% batch limit/);
  const night = guardBatch(13 * 1320, 2400, {});
  assert.equal(night.tripped, true, 'twelve lanes plus the merged tip at 55% each is about seven full suites');
  assert.equal(guardBatch(GUARD_TRIP, GUARD_KNOWN, { guard: { batch_max_share: 0.6 } }).tripped, true);
  assert.equal(guardBatch(0, 0, {}).tripped, false);
});

test('guard: no ledger yet trips and lists the groups to ask about one at a time', () => {
  const { repo } = fixtureRepo('r-first');
  const known = [...KNOWN, { test: 'tests/e2e.test.mjs', group: 'e2e' }];
  const rows = select(known, [], repo, {}, { now: fakeNow });
  assert.ok(rows.every((r) => r.reason === 'new'));
  const g = guardFullSuite(rows, known, {});
  assert.equal(g.tripped, true);
  assert.match(g.why, /No ledger exists yet/);
  assert.deepEqual(g.groups, [{ group: 'e2e', count: 1 }, { group: 'unit', count: 3 }]);
  const said = guardFullSuite([{ ...rows[0], run: true, reason: 'dep_changed', never_ran: false }], known, { ledger_exists: false });
  assert.equal(said.tripped, true);
});
