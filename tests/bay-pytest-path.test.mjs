/**
 * `djinn-desk bay` with a pytest group, end to end through the local runner: review fixes for the pytest
 * shard path (2026-11-28 Test Bay reviews).
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed
 *
 * The fixture repo keeps its tests under backend/ with a backend/pytest.ini, so pytest would pick
 * backend/ as its rootdir unless the shard command sets it. The flow:
 *   1. seed run: test_keep passes, test_old fails, test_skip skips. Ids are repo relative.
 *   2. a commit renames test_old to test_new and adds test_added beside it. The whole file runs, the new
 *      tests are found, and the gone test_old leaves no error line behind.
 *   3. a plan with no new commits knows test_old no more, and picks only test_skip (a skip is not clean).
 *
 * Needs a python with pytest and coverage.py: BAY_TEST_PYTHON, else python3. Skipped with the reason
 * when neither has them.
 *
 * @interacts  makes a temp folder with a fixture git repo; the command under test clones it and runs pytest
 *             shards through the local runner.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path, ../desk/bay/cli.mjs,
 *             ../desk/bay/ledger.mjs; pytest and coverage.py in the chosen python.
 * @complexity three small pytest runs; a few seconds.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { bayCommand } from '../desk/bay/cli.mjs';
import { readLedger, ledgerFile } from '../desk/bay/ledger.mjs';

const CLOCK_START = Date.UTC(2026, 10, 28, 12, 0, 0);
const CLOCK_STEP_MS = 1000;
const PY = process.env.BAY_TEST_PYTHON || 'python3';
const hasPytest = spawnSync(PY, ['-c', 'import pytest, coverage'], { stdio: 'ignore' }).status === 0;
const SKIP = !hasPytest && `${PY} lacks pytest or coverage.py: set BAY_TEST_PYTHON to a python that has both`;
const FILE = 'backend/tests/test_m.py';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bay-pytest-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let t = CLOCK_START - CLOCK_STEP_MS;
const now = () => (t += CLOCK_STEP_MS);
const repo = path.join(tmp, 'repo');
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const bay = (...argv) => bayCommand(argv, { cwd: repo, now, log: () => {} });
const ids = () => readLedger(ledgerFile(repo)).entries.map((e) => e.test);

const BAY_JSON = {
  version: 1,
  groups: { py: { command: `${PY} -m pytest -q -p no:cacheprovider {tests}`, adapter: 'pytest', paths: ['backend/tests/test_*.py'] } },
  runners: { local: { slots: 1 } },
};

test('pytest path: subfolder pytest.ini, a renamed test, a test added beside it, a skip', { skip: SKIP }, async () => {
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'fixture');
  git('config', 'user.email', 'fixture@localhost');
  write('.djinn/bay.json', JSON.stringify(BAY_JSON, null, 2));
  write('backend/pytest.ini', '[pytest]\n');
  write('backend/data.txt', '1\n');
  write(FILE, [
    'import pytest', '',
    "def test_keep():\n    assert open('backend/data.txt').read().strip() == '1'", '',
    'def test_old():\n    assert False', '',
    "def test_skip():\n    pytest.skip('needs a tool this box lacks')", '',
  ].join('\n'));
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');

  const seed = await bay('run', '--runner', 'local', '--yes', '--group', 'py');
  assert.equal(seed.code, 0, seed.warn.join('\n'));
  const got = Object.fromEntries(seed.record.tests.map((x) => [x.test, x.result]));
  assert.deepEqual(got, { [`${FILE}::test_keep`]: 'pass', [`${FILE}::test_old`]: 'fail', [`${FILE}::test_skip`]: 'skipped' },
    'ids are relative to the repo top, not to backend/ where pytest.ini lives');
  const keep = readLedger(ledgerFile(repo)).entries.find((e) => e.test === `${FILE}::test_keep`);
  assert.ok(keep.deps['backend/data.txt'] && keep.deps[FILE], `deps are repo relative: ${Object.keys(keep.deps)}`);

  write(FILE, [
    'import pytest', '',
    "def test_keep():\n    assert open('backend/data.txt').read().strip() == '1'", '',
    'def test_new():\n    assert True', '',
    'def test_added():\n    assert True', '',
    "def test_skip():\n    pytest.skip('needs a tool this box lacks')", '',
  ].join('\n'));
  git('commit', '-q', '-am', 'rename test_old, add test_added');
  const plan = await bay('plan');
  assert.match(plan.out.join('\n'), /failed last time/, 'test_old is still known until its file runs again');
  const second = await bay('run', '--runner', 'local', '--yes', '--guard-ok');
  assert.equal(second.code, 0, second.warn.join('\n'));
  const results = Object.fromEntries(second.record.tests.map((x) => [x.test, x.result]));
  assert.deepEqual(results, { [`${FILE}::test_keep`]: 'pass', [`${FILE}::test_new`]: 'pass', [`${FILE}::test_added`]: 'pass', [`${FILE}::test_skip`]: 'skipped' },
    'the whole file ran: the added test came back, and the gone test_old was never passed to pytest, so nothing errored');
  assert.equal(ids().filter((x) => x === `${FILE}::test_old`).length, 1, 'no error line was written for the gone test');

  const third = await bay('plan', '--verbose');
  const text = third.out.join('\n');
  assert.doesNotMatch(text, /test_old/, 'a renamed test is no longer known');
  // P1 HIGH-3: the skipped test runs its whole file, so the plan counts the file's other three tests too.
  assert.match(text, /tip HEAD \(\w+\): 4 to run, 0 skipped of 4 known \(3 runs with its file, 1 skipped last time\)/);
  assert.match(text, /RUN {3}backend\/tests\/test_m\.py::test_skip {2}skipped last time/);
  assert.match(text, /RUN {3}backend\/tests\/test_m\.py::test_keep {2}runs with its file: backend\/tests\/test_m\.py/);
});
