/**
 * Test Bay config and estimate (step S5): a bad config fails with the field named, the starter template
 * loads, and the estimate for a fixture ledger matches a hand-worked number for each runner.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed
 *
 * Hand-worked estimate. Latest duration per test in the ledger:
 *   py:   py::a 120 s (its older 60 s line loses), py::b 30 s, py::c 90 s     median 90 s
 *         py::d has a line with no duration: no history
 *   node: n1 600 s, n2 300 s                                                 median 450 s
 * Selection: py::a, py::b (run false: skipped), py::d and py::e (new: 90 s each), n1, n3 (new: 450 s).
 *   work = 120 + 90 + 90 + 600 + 450 = 1350 s; longest 600 s; 5 tests, 3 guessed.
 *   local    2 slots, startup 0:    max(1350 / 2, 600) = 675 s  = 11.25 min, $0
 *   ssh      16 slots, startup 0.5: max(1350 / 16, 600) = 600 s = 10 min, + 0.5 = 10.5 min, $0
 *   gcp-spot 60 slots, startup 3:   10 + 3 = 13 min; at $0.60 an hour, 0.6 * 13 / 60 = $0.13
 *
 * @interacts  writes a temp repo folder with .djinn/bay.json; reads templates/bay.json.
 * @deps       node:test, node:assert, node:fs, node:os, node:path, node:url, ../desk/bay/config.mjs,
 *             ../desk/bay/estimate.mjs.
 * @complexity a handful of tiny configs and a six line ledger.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BAY_CONFIG, BayConfigError, checkBayConfig, loadBayConfig, parseBayConfig, testCommands } from '../desk/bay/config.mjs';
import { ESTIMATE, batchWork, estimate } from '../desk/bay/estimate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bay-config-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const S = 1000;
const base = () => ({
  version: 1,
  groups: {
    py: { command: 'python3 -m pytest {tests}', adapter: 'pytest' },
    node: { command: 'node --test {tests}', adapter: 'node' },
  },
  runners: {
    local: { slots: 2, startup_minutes: 0 },
    ssh: { host: 'build-box', slots: 16, startup_minutes: 0.5 },
    'gcp-spot': { machine_type: 'c3d-highcpu-60', region: 'us-central1', slots: 60, hourly_usd: 0.6, max_dollars: 5, startup_minutes: 3 },
  },
});

/** The field named by the error parseBayConfig throws for this config. */
function badField(cfg) {
  try { parseBayConfig(JSON.stringify(cfg)); } catch (e) {
    assert.ok(e instanceof BayConfigError, `expected BayConfigError, got ${e}`);
    assert.ok(e.message.includes(e.field), 'the message names the field');
    return e.field;
  }
  assert.fail('config was accepted');
}

test('a good config loads with defaults filled', () => {
  const c = parseBayConfig(JSON.stringify(base()));
  assert.equal(c.runners.local.memory_max, BAY_CONFIG.defaults.localMemoryMax);
  assert.equal(c.runners['gcp-spot'].max_run_hours, BAY_CONFIG.defaults.spotMaxRunHours);
  assert.deepEqual(c.age_check, { days: BAY_CONFIG.defaults.ageDays, max_share: BAY_CONFIG.defaults.ageMaxShare });
  assert.equal(c.guard.max_share, BAY_CONFIG.defaults.guardMaxShare);
  assert.equal(c.setup, null);
  assert.deepEqual(testCommands(c), [{ group: 'py', command: 'python3 -m pytest {tests}' }, { group: 'node', command: 'node --test {tests}' }]);
});

test('only local is filled when no runners are configured', () => {
  const cfg = base();
  delete cfg.runners;
  const c = parseBayConfig(JSON.stringify(cfg));
  assert.deepEqual(Object.keys(c.runners), ['local']);
  assert.equal(c.runners.local.slots, BAY_CONFIG.defaults.localSlots);
});

test('a bad config fails with the field named', () => {
  const cases = [
    [(c) => { delete c.version; }, 'version'],
    [(c) => { delete c.runners.ssh.host; }, 'runners.ssh.host'],
    [(c) => { c.runners.local.slot = 3; }, 'runners.local.slot'],
    [(c) => { c.runners.local.slots = 0; }, 'runners.local.slots'],
    [(c) => { c.runners.local.memory_max = 'lots'; }, 'runners.local.memory_max'],
    [(c) => { c.runners.lamda = {}; }, 'runners.lamda'],
    [(c) => { delete c.runners['gcp-spot'].hourly_usd; }, 'runners.gcp-spot.hourly_usd'],
    [(c) => { delete c.runners['gcp-spot'].max_dollars; }, 'runners.gcp-spot.max_dollars'],
    [(c) => { c.groups.py.adapter = 'jest'; }, 'groups.py.adapter'],
    [(c) => { delete c.groups.node.command; }, 'groups.node.command'],
    [(c) => { c.groups = {}; }, 'groups'],
    [(c) => { c.global_inputs = { 'migrations/**': ['api'] }; }, 'global_inputs.migrations/**'],
    [(c) => { c.age_check = { days: 30, max_share: 2 }; }, 'age_check.max_share'],
    [(c) => { c.guard = { max_share: 0 }; }, 'guard.max_share'],
    [(c) => { c.guard = { batch_max_share: 0 }; }, 'guard.batch_max_share'],
    [(c) => { c.tests = []; }, 'tests'],
  ];
  for (const [edit, field] of cases) {
    const cfg = base();
    edit(cfg);
    assert.equal(badField(cfg), field);
  }
});

test('P1 HIGH-3: a pytest group command with no {tests} placeholder is refused, a node one is not', () => {
  const cfg = base();
  cfg.groups.py.command = 'python3 -m pytest tests/';   // the files would be appended: the whole folder runs
  assert.equal(badField(cfg), 'groups.py.command');
  assert.match(checkBayConfig(cfg)[0].message, /must contain \{tests\}/);
  const node = base();
  node.groups.node.command = 'node --test';   // not used for node shards in v1
  assert.deepEqual(checkBayConfig(node), []);
});

test('every problem is listed, not only the first', () => {
  const cfg = base();
  delete cfg.version;
  cfg.runners.local.slots = -1;
  const fields = checkBayConfig(cfg).map((e) => e.field);
  assert.deepEqual(fields, ['version', 'runners.local.slots']);
});

test('invalid JSON fails plainly', () => {
  assert.throws(() => parseBayConfig('{ "version": 1, }'), (e) => e instanceof BayConfigError && e.field === '(json)');
});

test('"//" keys are comments at any depth; age_check false turns it off', () => {
  const cfg = base();
  cfg['//'] = 'top note';
  cfg.runners.local['// slots'] = 'note';
  cfg.global_inputs = { '//': 'note', 'Dockerfile': ['*'] };
  cfg.age_check = false;
  const c = parseBayConfig(JSON.stringify(cfg));
  assert.deepEqual(c.global_inputs, { Dockerfile: ['*'] });
  assert.equal(c.age_check, false);
});

test('loadBayConfig: no file, a good file, a bad file', () => {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  assert.deepEqual(loadBayConfig(repo), { exists: false, config: null, file: path.join(repo, '.djinn', 'bay.json') });
  fs.mkdirSync(path.join(repo, '.djinn'));
  fs.writeFileSync(path.join(repo, '.djinn', 'bay.json'), JSON.stringify(base()));
  const got = loadBayConfig(repo);
  assert.equal(got.exists, true);
  assert.equal(got.config.runners.ssh.host, 'build-box');
  const bad = base();
  bad.runners.ssh.host = '';
  fs.writeFileSync(path.join(repo, '.djinn', 'bay.json'), JSON.stringify(bad));
  assert.throws(() => loadBayConfig(repo), (e) => e.field === 'runners.ssh.host' && e.file.endsWith('bay.json'));
});

test('bay.local.json lays machine runner settings over bay.json, and a lane worktree uses the main one', () => {
  const main = path.join(tmp, 'main-repo');
  fs.mkdirSync(path.join(main, '.djinn'), { recursive: true });
  const cfg = base();
  delete cfg.runners.ssh;
  fs.writeFileSync(path.join(main, '.djinn', 'bay.json'), JSON.stringify(cfg));
  // No local file: no ssh runner, and no error.
  let got = loadBayConfig(main);
  assert.equal(got.config.runners.ssh, undefined);
  assert.equal(got.localFile, null);
  // The local file adds the ssh runner with its host; defaults fill the rest.
  fs.writeFileSync(path.join(main, '.djinn', 'bay.local.json'), JSON.stringify({ runners: { ssh: { host: 'box-on-this-machine' }, local: { slots: 2 } } }));
  got = loadBayConfig(main);
  assert.deepEqual(got.config.runners.ssh, { host: 'box-on-this-machine', slots: BAY_CONFIG.defaults.sshSlots, startup_minutes: BAY_CONFIG.defaults.sshStartupMinutes });
  assert.equal(got.config.runners.local.slots, 2, 'a local field overrides bay.json');
  assert.equal(got.config.runners.local.memory_max, cfg.runners.local.memory_max ?? BAY_CONFIG.defaults.localMemoryMax, 'other fields stay');
  // A linked worktree (its .git file points into <main>/.git/worktrees/<name>) with no local file uses main's.
  const lane = path.join(tmp, 'lane-wt');
  fs.mkdirSync(path.join(lane, '.djinn'), { recursive: true });
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'lane-wt'), { recursive: true });
  fs.writeFileSync(path.join(lane, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'lane-wt')}\n`);
  fs.writeFileSync(path.join(lane, '.djinn', 'bay.json'), JSON.stringify(cfg));
  got = loadBayConfig(lane);
  assert.equal(got.config.runners.ssh.host, 'box-on-this-machine');
  assert.equal(got.localFile, path.join(main, '.djinn', 'bay.local.json'));
  // The local file may hold runners only, and its runner fields are still checked.
  fs.writeFileSync(path.join(main, '.djinn', 'bay.local.json'), JSON.stringify({ groups: {} }));
  assert.throws(() => loadBayConfig(main), (e) => e.field === 'groups' && e.file.endsWith('bay.local.json'));
  fs.writeFileSync(path.join(main, '.djinn', 'bay.local.json'), JSON.stringify({ runners: { ssh: { host: 'x', slot: 3 } } }));
  assert.throws(() => loadBayConfig(main), (e) => e.field === 'runners.ssh.slot' && e.file.endsWith('bay.local.json'), 'a typo in the local file names the local file');
  // A required field missing from a runner only the local file adds is the local file's error too.
  fs.writeFileSync(path.join(main, '.djinn', 'bay.local.json'), JSON.stringify({ runners: { ssh: { slots: 3 } } }));
  assert.throws(() => loadBayConfig(main), (e) => e.field === 'runners.ssh.host' && e.file.endsWith('bay.local.json'));
  // An error in bay.json's own field still names bay.json.
  const badMain = base();
  delete badMain.runners.ssh;
  badMain.runners.local.slots = 0;
  fs.writeFileSync(path.join(main, '.djinn', 'bay.json'), JSON.stringify(badMain));
  fs.writeFileSync(path.join(main, '.djinn', 'bay.local.json'), JSON.stringify({ runners: { ssh: { host: 'h' } } }));
  assert.throws(() => loadBayConfig(main), (e) => e.field === 'runners.local.slots' && e.file.endsWith(path.join('.djinn', 'bay.json')));
});

test('this repo commits no ssh host: its bay.json has no ssh runner, and git ignores bay.local.json', () => {
  const repoCfg = JSON.parse(fs.readFileSync(path.join(here, '..', '.djinn', 'bay.json'), 'utf8'));
  assert.equal((repoCfg.runners || {}).ssh, undefined);
  assert.match(fs.readFileSync(path.join(here, '..', '.gitignore'), 'utf8'), /^\.djinn\/bay\.local\.json$/m);
});

test('the starter template loads', () => {
  const c = parseBayConfig(fs.readFileSync(path.join(here, '..', 'templates', 'bay.json'), 'utf8'));
  assert.deepEqual(Object.keys(c.runners), ['local', 'ssh', 'gcp-spot']);
  assert.equal(c.runners['gcp-spot'].max_run_hours, BAY_CONFIG.defaults.spotMaxRunHours);
  assert.ok(Object.keys(c.groups).length >= 1);
});

const ledger = [
  { test: 'py::a', group: 'py', ran_at: '2026-11-20T10:00:00.000Z', result: 'pass', duration_ms: 60 * S },
  { test: 'py::a', group: 'py', ran_at: '2026-11-26T21:40:00.000Z', result: 'pass', duration_ms: 120 * S },
  { test: 'py::b', group: 'py', ran_at: '2026-11-26T21:40:00.000Z', result: 'pass', duration_ms: 30 * S },
  { test: 'py::c', group: 'py', ran_at: '2026-11-26T21:40:00.000Z', result: 'pass', duration_ms: 90 * S },
  { test: 'py::d', group: 'py', ran_at: '2026-11-26T21:40:00.000Z', result: 'error' },
  { test: 'n1', group: 'node', ran_at: '2026-11-26T21:40:00.000Z', result: 'fail', duration_ms: 600 * S },
  { test: 'n2', group: 'node', ran_at: '2026-11-26T21:40:00.000Z', result: 'pass', duration_ms: 300 * S },
];
const selection = [
  { test: 'py::a', group: 'py', run: true, reason: 'dep_changed' },
  { test: 'py::b', group: 'py', run: false, reason: 'skip' },
  { test: 'py::d', group: 'py', run: true, reason: 'new' },
  { test: 'py::e', group: 'py', run: true, reason: 'new' },
  { test: 'n1', group: 'node', run: true, reason: 'failed_last_time' },
  { test: 'n3', group: 'node', run: true, reason: 'new' },
];

test('batch work: last durations, group medians for the rest', () => {
  assert.deepEqual(batchWork(selection, ledger), { tests: 5, work_ms: 1350 * S, longest_ms: 600 * S, guessed: 3, no_history: false });
});

test('the estimate matches the hand-worked number for each runner', () => {
  const e = estimate(selection, ledger, parseBayConfig(JSON.stringify(base())));
  const by = Object.fromEntries(e.runners.map((r) => [r.runner, r]));
  assert.deepEqual(e.runners.map((r) => r.runner), ['local', 'ssh', 'gcp-spot']);
  assert.equal(by.local.minutes, 11.25);
  assert.equal(by.local.dollars, 0);
  assert.equal(by.ssh.minutes, 10.5);
  assert.equal(by.ssh.dollars, 0);
  assert.equal(by['gcp-spot'].minutes, 13);
  assert.ok(Math.abs(by['gcp-spot'].dollars - 0.13) < 1e-9);
  assert.equal(by['gcp-spot'].note, ESTIMATE.rateNote);
  assert.match(by['gcp-spot'].line, /13 minutes on 60 slots, about \$0\.13 \(rate from bay\.json, not a live price\)/);
  assert.equal(by['gcp-spot'].over_budget, false);
  assert.equal(by['gcp-spot'].over_max_run, false);
});

test('spot over budget or over the hard stop says so in words', () => {
  const cfg = base();
  cfg.runners['gcp-spot'].hourly_usd = 30;       // 30 * 13 / 60 = $6.50, over the $5 max
  cfg.runners['gcp-spot'].max_run_hours = 0.1;   // 6 minutes, under the 13 minute batch
  const spot = estimate(selection, ledger, parseBayConfig(JSON.stringify(cfg))).runners.find((r) => r.runner === 'gcp-spot');
  assert.equal(spot.over_budget, true);
  assert.equal(spot.over_max_run, true);
  assert.match(spot.line, /OVER BUDGET/);
  assert.match(spot.line, /HOUR HARD STOP/);
});

test('spot max_dollars 0 loads and means dry run only: any batch is over budget', () => {
  const cfg = base();
  cfg.runners['gcp-spot'].max_dollars = 0;
  const spot = estimate([], ledger, parseBayConfig(JSON.stringify(cfg))).runners.find((r) => r.runner === 'gcp-spot');
  assert.equal(spot.over_budget, true, 'startup alone costs more than $0');
  assert.match(spot.line, /OVER BUDGET: max is \$0/);
  cfg.runners['gcp-spot'].max_dollars = -1;
  assert.equal(badField(cfg), 'runners.gcp-spot.max_dollars');
});

test('no history at all: each test guessed at the fallback, and flagged', () => {
  const w = batchWork([{ test: 'x', group: 'py', run: true }, { test: 'y', group: 'py', run: true }], []);
  assert.deepEqual(w, { tests: 2, work_ms: 2 * ESTIMATE.noHistoryMs, longest_ms: ESTIMATE.noHistoryMs, guessed: 2, no_history: true });
});

test('an empty selection costs only startup', () => {
  const e = estimate([], ledger, parseBayConfig(JSON.stringify(base())));
  assert.deepEqual(e.runners.map((r) => r.minutes), [0, 0.5, 3]);
});
