/**
 * node-bay against a tiny fixture project: each node test file's deps are exactly the files it ran.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: tested on Linux
 *
 * Fixture (tests/fixtures/bay/node): a.test.mjs imports lib-a, b.test.mjs imports lib-b, unused.mjs is
 * imported by nothing. Each test copies the fixture to a temp folder and runs the adapter on it.
 *
 * @interacts  makes a temp folder; the adapter spawns `node --test` children there; spawns the adapter CLI once.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path, node:url,
 *             ../desk/bay/adapters/node-bay.mjs, ../desk/bay/adapters/node-shard.mjs, ../desk/bay/cli.mjs (parseJunit).
 * @complexity nine child node runs on tiny files, each well under a second.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runNodeTests, repoPath, nodeSummary, nodeResult } from '../desk/bay/adapters/node-bay.mjs';
import { nodeJunit } from '../desk/bay/adapters/node-shard.mjs';
import { parseJunit } from '../desk/bay/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADAPTER = path.join(ROOT, 'desk', 'bay', 'adapters', 'node-bay.mjs');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'bay', 'node');
const CLI_TIMEOUT_MS = 30000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bay-node-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function project(name) {
  const dir = path.join(tmp, name);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

const readDeps = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('each test file records exactly the files it ran', async () => {
  const root = project('p1');
  const out = path.join(root, 'out');
  const { deps, results, depsFile } = await runNodeTests({ root, out, files: ['a.test.mjs', 'b.test.mjs'] });
  const want = { 'a.test.mjs': ['a.test.mjs', 'lib-a.mjs'], 'b.test.mjs': ['b.test.mjs', 'lib-b.mjs'] };
  assert.deepEqual(deps, want);
  assert.equal(depsFile, path.join(out, 'deps-main.json'));
  assert.deepEqual(readDeps(depsFile), want);
  assert.deepEqual(results.map((r) => [r.test, r.result]), [['a.test.mjs', 'pass'], ['b.test.mjs', 'pass']]);
  assert.ok(results.every((r) => Number.isFinite(r.duration_ms)));
});

test('a failing file is a fail and still records its deps', async () => {
  const root = project('p2');
  fs.writeFileSync(path.join(root, 'lib-a.mjs'), 'export const double = (n) => n * 3;\n');
  const { deps, results } = await runNodeTests({ root, out: path.join(tmp, 'p2-out'), files: ['a.test.mjs'], worker: 'w7' });
  assert.equal(results[0].result, 'fail');
  assert.notEqual(results[0].exit, 0);
  assert.deepEqual(deps, { 'a.test.mjs': ['a.test.mjs', 'lib-a.mjs'] });
  assert.ok(fs.existsSync(path.join(tmp, 'p2-out', 'deps-w7.json')));
});

test('a file imported by a test file run as a subprocess is seen too', async () => {
  const root = project('p3');
  fs.writeFileSync(path.join(root, 'c.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { spawnSync } from 'node:child_process';",
    "test('child', () => {",
    "  const r = spawnSync(process.execPath, ['-e', \"import('./unused.mjs').then((m) => m.never())\"], { cwd: import.meta.dirname });",
    '  assert.equal(r.status, 0);',
    '});',
    '',
  ].join('\n'));
  const { deps } = await runNodeTests({ root, out: path.join(root, 'out'), files: ['c.test.mjs'] });
  assert.deepEqual(deps, { 'c.test.mjs': ['c.test.mjs', 'unused.mjs'] });
});

test('paths outside the root, in the results folder, or in node_modules are dropped', () => {
  const root = project('p4');
  const out = path.join(root, 'out');
  fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'x', 'i.js'), '');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'o.js'), '');
  const url = (p) => pathToFileURL(p).href;
  assert.equal(repoPath(url(path.join(root, 'lib-a.mjs')), root, out), 'lib-a.mjs');
  assert.equal(repoPath(url(path.join(root, 'node_modules', 'x', 'i.js')), root, out), null);
  assert.equal(repoPath(url(path.join(out, 'o.js')), root, out), null);
  assert.equal(repoPath(url(path.join(tmp, 'elsewhere.mjs')), root, out), null);
  assert.equal(repoPath('node:internal/main', root, out), null);
  assert.equal(repoPath(url(ADAPTER), ROOT, out), null);
});

test('the CLI writes the deps file and exits 0 when every file passes', () => {
  const root = project('p5');
  const out = path.join(root, 'out');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [ADAPTER, '--root', root, '--out', out, '--worker', 'cli', 'b.test.mjs'],
    { encoding: 'utf8', env, timeout: CLI_TIMEOUT_MS });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /PASS {2}b\.test\.mjs/);
  assert.deepEqual(readDeps(path.join(out, 'deps-cli.json')), { 'b.test.mjs': ['b.test.mjs', 'lib-b.mjs'] });
});

test('review fix: a file whose tests all skip is recorded as skipped, not pass', async () => {
  const root = project('p6');
  fs.writeFileSync(path.join(root, 's.test.mjs'), "import test from 'node:test';\ntest('s', { skip: 'tool missing' }, () => {});\ntest('s2', { skip: true }, () => {});\n");
  const { results, deps } = await runNodeTests({ root, out: path.join(root, 'out'), files: ['s.test.mjs'] });
  assert.equal(results[0].exit, 0, 'node exits 0 for an all skipped file');
  assert.equal(results[0].result, 'skipped', results[0].log);
  assert.match(results[0].why, /no test passed/);
  assert.equal(results[0].counts.skipped, 2);
  assert.deepEqual(deps, { 's.test.mjs': ['s.test.mjs'] }, 'its deps are still recorded');
  const [c] = parseJunit(nodeJunit(results));
  assert.equal(c.result, 'skipped', 'the JUnit case reads back as skipped, so the ledger line is skipped and the selector reselects it');
});

test('review fix: a file that runs zero tests is recorded as skipped, not pass', async () => {
  const root = project('p7');
  fs.writeFileSync(path.join(root, 'z.test.mjs'), "import './lib-a.mjs';\n");
  const { results } = await runNodeTests({ root, out: path.join(root, 'out'), files: ['z.test.mjs'] });
  assert.equal(results[0].exit, 0);
  assert.equal(results[0].result, 'skipped', results[0].log);
  assert.equal(results[0].why, 'no tests ran');
});

test('review fix: node 22 reports a file with no test() calls as one test named by its path, and that is skipped', () => {
  const file = '/tmp/bay-node-x/p7/z.test.mjs';
  const tail = ['1..1', '# tests 1', '# suites 0', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0'];
  const standIn = ['TAP version 13', `# Subtest: ${file}`, `ok 1 - ${file}`, '  ---', '  duration_ms: 24.5', '  ...', ...tail].join('\n');
  assert.deepEqual(nodeResult({ code: 0, timedOut: false, log: standIn, file }), { result: 'skipped', why: 'no tests ran' });
  const spec = [`\u2714 ${file} (24.5ms)`, '\u2139 tests 1', '\u2139 pass 1'].join('\n');
  assert.equal(nodeResult({ code: 0, timedOut: false, log: spec, file }).result, 'skipped', 'the spec reporter stand-in too');
  const real = ['TAP version 13', '# Subtest: runs', 'ok 1 - runs', ...tail].join('\n');
  assert.equal(nodeResult({ code: 0, timedOut: false, log: real, file }).result, 'pass', 'one real test is still a pass');
});

test('a file with one pass and one skip is a pass', async () => {
  const root = project('p8');
  fs.writeFileSync(path.join(root, 'm.test.mjs'), "import test from 'node:test';\ntest('runs', () => {});\ntest('later', { skip: true }, () => {});\n");
  const { results } = await runNodeTests({ root, out: path.join(root, 'out'), files: ['m.test.mjs'] });
  assert.equal(results[0].result, 'pass', results[0].log);
});

test('nodeSummary reads the TAP and the spec reporter summaries, and null without one', () => {
  const tap = ['ok 1 - s # SKIP', '1..1', '# tests 1', '# suites 0', '# pass 0', '# fail 0', '# cancelled 0', '# skipped 1', '# todo 0', '# duration_ms 41.2'].join('\n');
  assert.deepEqual(nodeSummary(tap), { tests: 1, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 1, todo: 0 });
  const spec = ['ℹ tests 3', 'ℹ suites 1', 'ℹ pass 2', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 1', 'ℹ todo 0'].join('\n');
  assert.equal(nodeSummary(spec).pass, 2);
  assert.equal(nodeSummary('\x1b[34mℹ tests 4\x1b[39m\n\x1b[34mℹ pass 4\x1b[39m').pass, 4, 'color codes are ignored');
  assert.equal(nodeSummary('PASS  something\n'), null);
});

test('the CLI exits 0 when a file only skips, and says why', () => {
  const root = project('p9');
  fs.writeFileSync(path.join(root, 's.test.mjs'), "import test from 'node:test';\ntest('s', { skip: true }, () => {});\n");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [ADAPTER, '--root', root, '--out', path.join(root, 'out'), 's.test.mjs'],
    { encoding: 'utf8', env, timeout: CLI_TIMEOUT_MS });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /SKIPPED {2}s\.test\.mjs .*no test passed/);
});
