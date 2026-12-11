/**
 * The Test Bay tab (plan 2026-11-28-test-bay, S7): the server routes over fixture run records and a
 * fixture ledger, and, when Playwright is found through NODE_PATH, the tab itself in Chromium in
 * light, dark and greyscale, checking that every cell carries its word and glyph.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed
 *
 * Fixture batch (run-2, the newest): lanes alpha and beta, then the merged tip.
 *   alpha: node a FAIL, node b PASS, py p1 PASS        beta: node a PASS, node b PASS (py not run)
 *   merged tip: node a FAIL, node c FAIL, py p1 PASS
 *   node a fails on lane alpha, so on the tip it is alpha's failure. node c fails only on the tip and
 *   was not run on any lane: one merge failure. Failures 3 (alpha a, tip a, tip c), passed 5.
 *
 * Usage:  node --test tests/bay-tab.test.mjs
 *         NODE_PATH=<folder with playwright> BAY_SCREENS_OUT=<folder> node --test tests/bay-tab.test.mjs
 *
 * @interacts  makes a temp folder (git repo, DESK_HOME); starts the Desk server on a free port;
 *             launches headless Chromium when Playwright is found; writes PNGs to BAY_SCREENS_OUT
 *             (default: the temp folder, removed at the end).
 * @deps       node:test, node:assert, node:fs, node:os, node:path, node:child_process, node:module,
 *             ../desk/server/bay.mjs, ../desk/server/index.mjs, ../desk/bay/ledger.mjs, playwright (optional).
 * @complexity two run records of a few results, a ledger of five lines, three page loads.
 * @alloc      the temp folder, removed at the end; one browser when Playwright is found.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-bay-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const { normalizeRun, runGrid, BAY_STATES } = await import('../desk/server/bay.mjs');
const { appendLedger, ledgerFile, hashFile } = await import('../desk/bay/ledger.mjs');
const { createDesk } = await import('../desk/server/index.mjs');
const { bayCommand } = await import('../desk/bay/cli.mjs');

const VIEW = { width: 1360, height: 1000 };
const WAIT_MS = 5000;
const repo = path.join(tmp, 'shop-api');
const plain = path.join(tmp, 'no-bay');
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', cwd, ...a], { encoding: 'utf8' });
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };

g(tmp, 'init', '-q', '-b', 'main', repo);
write('src/a.mjs', 'export const a = 1;\n');
write('src/b.mjs', 'export const b = 1;\n');
write('src/gone.mjs', 'export const gone = 1;\n');
write('tests/a.test.mjs', 'import "../src/a.mjs";\n');
g(repo, 'add', '.');
g(repo, 'commit', '-qm', 'init');
g(tmp, 'init', '-q', '-b', 'main', plain);
fs.writeFileSync(path.join(plain, 'x.txt'), 'x\n');
g(plain, 'add', '.');
g(plain, 'commit', '-qm', 'init');

// The ledger for tests/a.test.mjs: two lines. src/a.mjs then changes, src/gone.mjs is deleted, src/b.mjs is new in the last line.
const hashA1 = 'f'.repeat(64);
const hashA2 = hashFile(repo, 'src/a.mjs');
const hashGone = hashFile(repo, 'src/gone.mjs');
const hashT = hashFile(repo, 'tests/a.test.mjs');
const line = (ranAt, result, lane, deps) => ({ test: 'tests/a.test.mjs', group: 'node', ran_at: ranAt, result, duration_ms: 1500, runner: 'local', commit: 'abc1234def', lane, deps });
appendLedger(ledgerFile(repo), [
  line('2026-11-26T21:40:00.000Z', 'pass', 'alpha', { 'src/a.mjs': hashA1, 'src/gone.mjs': hashGone, 'tests/a.test.mjs': hashT }),
  line('2026-11-28T10:00:00.000Z', 'fail', 'alpha', { 'src/a.mjs': hashA2, 'src/b.mjs': hashFile(repo, 'src/b.mjs'), 'src/gone.mjs': hashGone, 'tests/a.test.mjs': hashT }),
  { ...line('2026-11-28T10:05:00.000Z', 'pass', null, {}), test: 'tests/other.test.mjs' },
]);
write('src/a.mjs', 'export const a = 2;   // edited after the run\n');
fs.rmSync(path.join(repo, 'src/gone.mjs'));

// Fixture records in the bay-run/1 shape `bay run` writes (desk/bay/cli.mjs). The last test in this file
// also checks the tab against a record a real `bay run` wrote.
const ALPHA = { id: 'lane-alpha', kind: 'lane', lane: 'alpha', ref: 'bay/alpha', commit: 'aaaaaaa1111' };
const BETA = { id: 'lane-beta', kind: 'lane', lane: 'beta', ref: 'bay/beta', commit: 'bbbbbbb2222' };
const MERGE = { id: 'merge', kind: 'merge', lane: null, ref: 'merged tip', commit: 'ccccccc3333' };
const r = (target, test, group, result, mergeFailure = false, ms = 1200) => ({ test, group, target: target.id, lane: target.lane, kind: target.kind, result, duration_ms: ms, merge_failure: mergeFailure });
const RUN2 = {
  format: 'bay-run/1', id: 'run-2', started_at: '2026-11-28T10:00:00.000Z', stopped_at: '2026-11-28T10:06:00.000Z', runner: 'gcp-spot',
  targets: [ALPHA, BETA, MERGE], merge: { ok: true, conflict_lane: null },
  tests: [
    r(ALPHA, 'tests/a.test.mjs', 'node', 'fail'), r(ALPHA, 'tests/b.test.mjs', 'node', 'pass'), r(ALPHA, 'tests/p1.py::test_x', 'py', 'pass'),
    r(BETA, 'tests/a.test.mjs', 'node', 'pass'), r(BETA, 'tests/b.test.mjs', 'node', 'pass'),
    r(MERGE, 'tests/a.test.mjs', 'node', 'fail'), r(MERGE, 'tests/c.test.mjs', 'node', 'error', true), r(MERGE, 'tests/p1.py::test_x', 'py', 'pass'),
    { test: 'tests/bad.test.mjs', result: 'maybe', target: 'lane-alpha' },
  ],
  totals: { not_selected: 2 },
  runner_record: { runner: 'gcp-spot', dollars: 0.4, hourly_rate: 4.1, instance: 'bay-run-2', rate_source: 'config' },
};
// An older run whose lanes did not merge: no merged tip row, and the conflict is named.
const RUN1 = { format: 'bay-run/1', id: 'run-1', started_at: '2026-11-26T21:00:00.000Z', runner: 'local', targets: [ALPHA],
  merge: { ok: false, conflict_lane: 'alpha' }, tests: [r(ALPHA, 'tests/a.test.mjs', 'node', 'pass')], totals: { not_selected: 7 },
  runner_record: { runner: 'local', dollars: 0 } };
write('.djinn/bay/runs/run-1.json', JSON.stringify(RUN1));
write('.djinn/bay/runs/run-2.json', JSON.stringify(RUN2));
write('.djinn/bay/runs/half.json', '{"id":"run-3","res');
write('.djinn/bay/runs/no-id.json', '{}');
write('.djinn/bay/briefs/run-2/lane-alpha/context.md', 'merge_base: aaaaaaa1111\n');
write('.djinn/bay/briefs/run-2/lane-alpha/fixes/lane-alpha.md', '# Fix brief: lane alpha\n\ntests/a.test.mjs fails.\n');
write('outside.md', '# not a brief\n');
fs.mkdirSync(path.join(repo, '.djinn/bay/briefs/run-2/lane-beta/fixes'), { recursive: true });
fs.symlinkSync(path.join(repo, 'outside.md'), path.join(repo, '.djinn/bay/briefs/run-2/lane-beta/fixes/lane-beta.md'));
fs.symlinkSync(path.join(repo, '.djinn/bay/runs/run-2.json'), path.join(repo, '.djinn/bay/runs/link.json'));

// A repo for the end to end check: a real `bay run` writes its record (the last route test).
const live = path.join(tmp, 'live-repo');
const lw = (rel, text) => { fs.mkdirSync(path.dirname(path.join(live, rel)), { recursive: true }); fs.writeFileSync(path.join(live, rel), text); };
g(tmp, 'init', '-q', '-b', 'main', live);
lw('.djinn/bay.json', JSON.stringify({ version: 1, groups: { node: { command: 'node --test {tests}', adapter: 'node', paths: ['tests/*.test.mjs'] } }, runners: { local: { slots: 2 } } }));
lw('src/v.mjs', 'export const v = 1;\n');
lw('tests/v.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { v } from '../src/v.mjs';\ntest('v', () => assert.equal(v, 1));\n");
lw('tests/w.test.mjs', "import test from 'node:test';\ntest('w', () => {});\n");
g(live, 'add', '-A');
g(live, 'commit', '-qm', 'init');
g(live, 'checkout', '-q', '-b', 'broken');
lw('src/v.mjs', 'export const v = 2;\n');
g(live, 'commit', '-qam', 'break v');
g(live, 'checkout', '-q', 'main');

const desk = createDesk({ repos: [repo, plain, live] });
const info = await desk.start(0);
const base = `http://127.0.0.1:${info.port}`;
const get = (url) => fetch(base + url, { headers: { 'X-Desk-Token': info.token } });
const bay = async (q = '') => { const res = await get(`/api/bay${q}`); return { status: res.status, body: await res.json() }; };
const repoQ = `?repo=${encodeURIComponent(repo)}`;
const out = process.env.BAY_SCREENS_OUT ? path.resolve(process.env.BAY_SCREENS_OUT) : path.join(tmp, 'screens');

test.after(async () => { await desk.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('with no repo the route lists only watched worktrees that hold .djinn/bay', async () => {
  const { status, body } = await bay();
  assert.equal(status, 200);
  assert.deepEqual(body.worktrees.map((w) => w.worktree), [repo], 'the repo without .djinn/bay is left out');
  assert.equal(body.states.fail.word, 'FAIL');
});

test('the newest run comes first, as lanes then the merged tip, with counts and a merge failure', async () => {
  const { status, body } = await bay(repoQ);
  assert.equal(status, 200);
  assert.deepEqual(body.runs.map((x) => x.id), ['run-2', 'run-1']);
  assert.deepEqual(body.runs[0], { id: 'run-2', startedAt: RUN2.started_at, runner: 'gcp-spot', failures: 3, passed: 5 });
  const grid = body.grid;
  assert.deepEqual(grid.groups, ['node', 'py']);
  assert.deepEqual(grid.rows.map((x) => [x.label, x.kind]), [['alpha', 'lane'], ['beta', 'lane'], ['(merged tip)', 'merge']]);
  const [alpha, beta, tip] = grid.rows;
  assert.deepEqual([alpha.cells.node.state, alpha.cells.py.state, beta.cells.node.state, beta.cells.py.state, tip.cells.node.state], ['fail', 'pass', 'pass', 'skip', 'fail']);
  assert.deepEqual({ ...alpha.cells.node, tests: undefined }, { pass: 1, fail: 1, skip: 1, notRun: 1, tests: undefined, state: 'fail', mergeFailures: 0 }, 'c was not run on alpha');
  assert.equal(alpha.cells.node.tests[0].test, 'tests/a.test.mjs', 'failing tests come first');
  assert.equal(beta.cells.py.notRun, 1);
  const tipTests = Object.fromEntries(tip.cells.node.tests.map((x) => [x.test, x.mergeFailure]));
  assert.deepEqual(tipTests, { 'tests/a.test.mjs': false, 'tests/c.test.mjs': true }, 'a fails on lane alpha too, so only c is a merge failure');
  assert.deepEqual(grid.totals, { failures: 3, passed: 5, skipped: 2, mergeFailures: 1, ran: 8 });
  assert.equal(body.run.bad, 1, 'the result with a made-up state is counted, not shown');
  assert.deepEqual(body.run.cost, { dollars: 0.4, ratePerHour: 4.1, instance: 'bay-run-2', source: 'config' });
  assert.deepEqual(body.run.briefs.map((b) => [b.lane, b.rel]), [['alpha', '.djinn/bay/briefs/run-2/lane-alpha/fixes/lane-alpha.md']], 'briefs are listed from the folder; a symlinked brief is dropped');
  const why = Object.fromEntries(body.skipped.map((s) => [s.file, s.why]));
  assert.deepEqual(Object.keys(why).sort(), ['half.json', 'link.json', 'no-id.json']);
  assert.match(why['link.json'], /symlink/);
  assert.match(why['half.json'], /not JSON/);
});

test('an older run by id; an unknown run, an unwatched folder and a missing repo are refused', async () => {
  const old = await bay(`${repoQ}&run=run-1`);
  assert.equal(old.status, 200);
  assert.equal(old.body.run.id, 'run-1');
  assert.deepEqual(old.body.grid.totals, { failures: 0, passed: 1, skipped: 7, mergeFailures: 0, ran: 1 });
  assert.deepEqual(old.body.grid.rows.map((x) => x.label), ['alpha'], 'the lanes did not merge: no merged tip row');
  assert.equal(old.body.grid.mergeConflict, 'alpha');
  assert.equal((await bay(`${repoQ}&run=run-9`)).status, 404);
  assert.equal((await bay(`?repo=${encodeURIComponent(tmp)}`)).status, 404);
  assert.equal((await get('/api/bay/test?repo=/nowhere&test=x')).status, 404);
  assert.equal((await get(`/api/bay/test${repoQ}`)).status, 400);
});

test('a run with no lanes shows one plain tip row, not a merged tip', () => {
  const TIP = { id: 'tip', kind: 'tip', lane: null, ref: 'HEAD', commit: 'ddddddd4444' };
  const run = normalizeRun({ format: 'bay-run/1', id: 'run-t', targets: [TIP], merge: null, tests: [r(TIP, 'tests/a.test.mjs', 'node', 'fail')], totals: { not_selected: 0 } }, repo).run;
  const grid = runGrid(run);
  assert.deepEqual(grid.rows.map((x) => [x.label, x.kind]), [['tip HEAD (ddddddd)', 'tip']]);
  assert.deepEqual(grid.totals, { failures: 1, passed: 0, skipped: 0, mergeFailures: 0, ran: 1 }, 'a tip failure is never a merge failure');
  assert.equal(normalizeRun([], repo).why, 'not a JSON object');
});

test('a test detail gives its dated lines newest first and which touched file changed', async () => {
  const res = await get(`/api/bay/test${repoQ}&test=${encodeURIComponent('tests/a.test.mjs')}`);
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.total, 2);
  assert.deepEqual(d.history.map((e) => [e.ran_at, e.result, e.lane]), [['2026-11-28T10:00:00.000Z', 'fail', 'alpha'], ['2026-11-26T21:40:00.000Z', 'pass', 'alpha']]);
  const deps = Object.fromEntries(d.deps.map((x) => [x.path, [x.now, x.sincePrev]]));
  assert.deepEqual(deps, {
    'src/a.mjs': ['changed', 'changed'],   // edited after the run; and its hash differs from the run before
    'src/b.mjs': ['same', 'new'],          // first touched in the last run
    'src/gone.mjs': ['missing', 'same'],   // deleted since
    'tests/a.test.mjs': ['same', 'same'],
  });
  const none = await (await get(`/api/bay/test${repoQ}&test=never-ran`)).json();
  assert.deepEqual([none.total, none.deps, none.history], [0, [], []]);
});

test('the tab script is served', async () => {
  const res = await fetch(`${base}/bay.js`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /createBayView/);
});

test('review fix: a record a real bay run wrote shows the same failures in the tab as in the terminal', async () => {
  let t = Date.UTC(2026, 10, 28, 11, 0, 0);
  const ctx = { cwd: live, now: () => (t += 1000), log: () => {} };
  const seed = await bayCommand(['run', '--runner', 'local', '--yes', '--group', 'node'], ctx);
  assert.equal(seed.code, 0, seed.warn.join('\n'));
  const run = await bayCommand(['run', '--runner', 'local', '--yes', '--lanes', 'broken'], ctx);
  assert.equal(run.code, 0, run.warn.join('\n'));
  const terminal = run.record.totals.fail + run.record.totals.error;
  assert.ok(terminal > 0, 'the broken lane fails');
  const briefs = await bayCommand(['briefs', run.id], ctx);
  assert.equal(briefs.code, 0, briefs.warn.join('\n'));
  const res = await get(`/api/bay?repo=${encodeURIComponent(live)}&run=${run.id}`);
  assert.equal(res.status, 200, 'the live repo is watched');
  const body = await res.json();
  assert.equal(body.grid.totals.failures, terminal, 'failures in the tab match the terminal');
  assert.equal(body.grid.totals.passed, run.record.totals.pass);
  assert.equal(body.grid.totals.skipped, run.record.totals.not_selected);
  assert.deepEqual(body.grid.rows.map((x) => [x.label, x.kind]), [['broken', 'lane'], ['(merged tip)', 'merge']]);
  assert.equal(body.grid.rows[0].cells.node.state, 'fail');
  assert.deepEqual(body.run.briefs.map((b) => b.lane), ['broken'], 'the brief bay briefs wrote is listed under its lane');
  assert.equal(body.runs[0].failures, terminal);
});

// The screenshot bot. Playwright is not a dependency: it comes from NODE_PATH, like qa/bot/*.mjs.
let chromium = null;
try { chromium = createRequire(path.join(process.env.NODE_PATH || '.', 'noop.js'))('playwright').chromium; } catch { /* not installed here */ }

test('the tab in light, dark and greyscale: every cell reads as a word and a glyph', { skip: !chromium && 'Playwright not found: set NODE_PATH to a folder with playwright to run the screenshot bot' }, async () => {
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const errors = [];
  try {
    for (const look of ['light', 'dark', 'greyscale']) {
      const ctx = await browser.newContext({ viewport: VIEW, colorScheme: look === 'dark' ? 'dark' : 'light' });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(`${look}: ${e.message}`));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(`${look} console: ${m.text()}`); });
      await page.goto(`${base}/#token=${info.token}`);
      await page.locator('#rail button', { hasText: 'Test Bay' }).click();
      await page.locator('table.bay-grid').waitFor({ timeout: WAIT_MS });
      if (look === 'greyscale') await page.addStyleTag({ content: 'html { filter: grayscale(1); }' });
      const first = await page.locator('.kpi').first().textContent();
      assert.match(first, /Failures\s*3/, 'failures is the first, biggest number');
      const cells = await page.locator('table.bay-grid td.bay-cell').allTextContents();
      assert.equal(cells.length, 6);
      for (const c of cells) assert.match(c, /(✓ PASS|✗ FAIL|↷ SKIP)/, `cell "${c}" lacks its glyph and word`);
      assert.ok(cells.some((c) => /merge/.test(c)), 'the merged tip cell names its merge failure');
      await page.locator('table.bay-tests button', { hasText: 'tests/a.test.mjs' }).click();
      await page.locator('table.bay-deps').waitFor({ timeout: WAIT_MS });
      assert.match(await page.locator('table.bay-deps').textContent(), /↻ CHANGED/);
      await page.screenshot({ path: path.join(out, `bay-${look}.png`) });
      await page.locator('table.bay-deps').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(out, `bay-${look}-test.png`) });
      if (look === 'light') {
        await page.locator('.bay-briefs button').first().click();
        await page.locator('h1', { hasText: 'Docs' }).waitFor({ timeout: WAIT_MS });
      }
      await ctx.close();
    }
  } finally { await browser.close(); }
  assert.deepEqual(errors, []);
});
