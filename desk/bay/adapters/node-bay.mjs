#!/usr/bin/env node
/**
 * node-bay: run node test files one at a time with V8 coverage and write which repo files each one ran.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: tested on Linux (tests/bay-node-adapter.test.mjs)
 *
 * A node test file is one test id: its repo relative path. Each file runs as `node --test <file>` in the
 * repo root with NODE_V8_COVERAGE pointed at a folder of its own, so the test file's process and every
 * node process it starts write coverage there. Every script with any range run (count above 0) whose file
 * is under the root counts as touched, apart from node_modules, the results folder and this adapter.
 *
 * Output: <out>/deps-<worker>.json, shape { test_id: [repo relative paths] }, sorted, "/" separated
 * (the same shape the pytest plugin writes). Hashing is not done here: the ledger hashes on the runner
 * at the commit that was tested. The raw V8 files stay under <out>/v8-raw/; a runner fetches only the
 * deps files, JUnit and logs, so the raw folder goes away with the runner's results folder.
 *
 * Result per file: exit 0 alone does not make a pass. The runner's closing summary counts (`# pass N` in
 * TAP, `ℹ pass N` in the spec reporter) are read from the log tail. A file that exits 0 with no test passed
 * (zero tests ran, or every test skipped or todo) is `skipped`, and so is one whose output has no summary:
 * nothing says its bodies ran, so the selector runs it again next batch, as it does a skipped pytest test
 * (review pass 1, MEDIUM-13). A file with some passes and some skips is a pass. Node 22 never prints
 * `tests 0` for a file with no test() calls: it reports the file itself as one passing test named by the
 * file's path, so a file whose one top-level result carries its own path is also "no tests ran".
 *
 * Known miss: files a test reads with fs (data files) are not seen; V8 coverage sees code only. Those
 * belong in bay.json's global inputs, or in the age check.
 *
 *   node desk/bay/adapters/node-bay.mjs --root DIR --out DIR [--worker NAME] FILE...
 *
 * @interacts  spawns one `node --test` child per file, in sequence; reads the V8 coverage JSON they write;
 *             writes <out>/deps-<worker>.json and <out>/v8-raw/<worker>-<n>/.
 * @deps       node:child_process, node:fs, node:path, node:url.
 * @complexity O(F) child runs for F test files, each capped at NODE_BAY.fileTimeoutMs; parsing is
 *             O(S * R) over S scripts per coverage file and R ranges per script (V8 lists every loaded
 *             script, node internals included, so a few hundred scripts per process); the summary read is
 *             O(L) over the log tail, L at most NODE_BAY.logTailChars.
 * @alloc      one parsed coverage file at a time; the deps map (F entries, tens of paths each) for the run.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NODE_BAY = {
  fileTimeoutMs: 10 * 60 * 1000,  // one test file; past this it is killed and recorded as a fail
  logTailChars: 4000,             // output kept per file for the run record
  rawDir: 'v8-raw',
  defaultWorker: 'main',
  skipParts: ['node_modules', '.git'],
  // the parent test runner's context; a child `node --test` that inherits it reports in binary to nobody
  stripEnv: ['NODE_TEST_CONTEXT', 'NODE_V8_COVERAGE'],
  summaryKeys: ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'],
};

// A summary line of node's test runner: `# pass 3` (TAP) or `ℹ pass 3` (spec).
const SUMMARY_LINE = /^[#\u2139]\s*(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/gm;
const ANSI_SGR = /\x1b\[[0-9;]*m/g; // color codes, when FORCE_COLOR makes the reporter paint them
// A top-level passing result line: `ok 1 - name` (TAP, directives cut) or `✔ name (24ms)` (spec).
const TOP_PASS_TAP = /^ok \d+ - (.*?)(?: # (?:SKIP|TODO)\b.*)?$/gm;
const TOP_PASS_SPEC = /^[\u2714\u2713] (.*?)(?: \([\d.]+m?s\))?$/gm;
// TAP escapes a backslash and a hash in a test name with a backslash.
const TAP_NAME_ESCAPE = /\\([\\#])/g;

const SELF = fileURLToPath(import.meta.url);

/** Repo relative posix path of a file:// url when it is a file we keep, else null. */
export function repoPath(url, root, out) {
  if (!url || !url.startsWith('file:')) return null;
  let abs;
  try { abs = fileURLToPath(url); } catch { return null; }
  if (abs === SELF) return null;
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const outRel = path.relative(out, abs);
  if (!outRel.startsWith('..') && !path.isAbsolute(outRel)) return null;
  const parts = rel.split(path.sep);
  if (parts.some((p) => NODE_BAY.skipParts.includes(p))) return null;
  try { if (!fs.statSync(abs).isFile()) return null; } catch { return null; }
  return parts.join('/');
}

/** Set of repo paths with any range run, from every V8 coverage file in dir. */
export function touchedFromCoverage(dir, root, out) {
  const found = new Set();
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return found; }
  for (const name of names) {
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    for (const script of data.result || []) {
      const rel = repoPath(script.url, root, out);
      if (!rel || found.has(rel)) continue;
      const ran = (script.functions || []).some((f) => (f.ranges || []).some((r) => r.count > 0));
      if (ran) found.add(rel);
    }
  }
  return found;
}

/**
 * The closing summary counts of a node --test log: { tests, suites, pass, fail, cancelled, skipped, todo },
 * or null when the log has no `tests` or `pass` count. The last value of each key wins.
 *
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(L), L chars of log (at most NODE_BAY.logTailChars).
 * @alloc      the returned counts object.
 */
export function nodeSummary(log) {
  const counts = {};
  for (const m of String(log || '').replace(ANSI_SGR, '').matchAll(SUMMARY_LINE)) counts[m[1]] = Number(m[2]);
  if (!('tests' in counts) || !('pass' in counts)) return null;
  for (const k of NODE_BAY.summaryKeys) counts[k] = counts[k] ?? 0;
  return counts;
}

/**
 * True when the log's only test is the stand-in node 22 reports for a file with no test() calls: one
 * top-level passing result whose name is the file's own path. A real test that happens to share the
 * path's text is the one case this misreads, and it errs toward running the file again.
 *
 * @interacts  none; pure.
 * @deps       node:path.
 * @complexity O(L), L chars of log.
 * @alloc      the cleaned log copy and the match list.
 */
export function onlyFileStandIn(log, file, summary) {
  if (!file || !summary || summary.tests !== 1 || summary.pass !== 1) return false;
  const clean = String(log || '').replace(ANSI_SGR, '');
  const names = [...clean.matchAll(TOP_PASS_TAP)].map((m) => m[1].replace(TAP_NAME_ESCAPE, '$1'))
    .concat([...clean.matchAll(TOP_PASS_SPEC)].map((m) => m[1]));
  const want = path.resolve(file);
  return names.length === 1 && (names[0] === file || path.resolve(names[0]) === want);
}

/**
 * A file's result from its exit, timeout and summary: { result: 'pass' | 'fail' | 'skipped', why }.
 * why is '' for a pass or fail, else the plain reason the file counts as skipped. file is the path the
 * test file was run by; without it the node 22 stand-in check is skipped.
 *
 * @interacts  none; pure.
 * @deps       nodeSummary, onlyFileStandIn.
 * @complexity O(L), L chars of log.
 * @alloc      the returned object.
 */
export function nodeResult({ code, timedOut, log, file }) {
  if (timedOut || code !== 0) return { result: 'fail', why: '' };
  const s = nodeSummary(log);
  if (!s) return { result: 'skipped', why: 'exit 0 but no test summary in the output' };
  if (s.tests === 0 || onlyFileStandIn(log, file, s)) return { result: 'skipped', why: 'no tests ran' };
  if (s.pass === 0) return { result: 'skipped', why: `no test passed (${s.skipped} skipped, ${s.todo} todo)` };
  return { result: 'pass', why: '' };
}

function runOne(file, root, covDir) {
  const env = { ...process.env };
  for (const k of NODE_BAY.stripEnv) delete env[k];
  env.NODE_V8_COVERAGE = covDir;
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', file], { cwd: root, env, windowsHide: true });
    let log = '';
    const keep = (chunk) => { log = (log + chunk).slice(-NODE_BAY.logTailChars); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, NODE_BAY.fileTimeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, durationMs: Date.now() - started, log });
    });
  });
}

/**
 * Run each test file in turn and write <out>/deps-<worker>.json.
 * Returns { deps: { test_id: [paths] }, results: [{ test, result: 'pass'|'fail'|'skipped', why, counts,
 * duration_ms, exit, timed_out, log }], depsFile }. counts is nodeSummary's, or null. A failing or skipped
 * file still gets its deps recorded.
 */
export async function runNodeTests({ root, out, files, worker = NODE_BAY.defaultWorker }) {
  const rootAbs = path.resolve(root);
  const outAbs = path.resolve(out);
  const deps = {};
  const results = [];
  for (const [n, file] of files.entries()) {
    const abs = path.resolve(rootAbs, file);
    const testId = path.relative(rootAbs, abs).split(path.sep).join('/');
    const covDir = path.join(outAbs, NODE_BAY.rawDir, `${worker}-${n}`);
    fs.mkdirSync(covDir, { recursive: true });
    const r = await runOne(abs, rootAbs, covDir);
    const touched = touchedFromCoverage(covDir, rootAbs, outAbs);
    touched.add(testId);
    deps[testId] = [...touched].sort();
    const { result, why } = nodeResult({ ...r, file: abs });
    results.push({ test: testId, result, why, counts: nodeSummary(r.log), duration_ms: r.durationMs,
      exit: r.code, timed_out: r.timedOut, log: r.log });
  }
  fs.mkdirSync(outAbs, { recursive: true });
  const depsFile = path.join(outAbs, `deps-${worker}.json`);
  fs.writeFileSync(`${depsFile}.tmp`, JSON.stringify(deps, null, 1) + '\n');
  fs.renameSync(`${depsFile}.tmp`, depsFile);
  return { deps, results, depsFile };
}

function parseArgs(argv) {
  const opts = { files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.root = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--worker') opts.worker = argv[++i];
    else opts.files.push(a);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.root || !opts.out || !opts.files.length) {
    console.error('usage: node-bay --root DIR --out DIR [--worker NAME] FILE...');
    process.exit(2);
  }
  const { results, depsFile } = await runNodeTests(opts);
  for (const r of results) console.log(`${r.result.toUpperCase()}  ${r.test}  ${r.duration_ms} ms${r.timed_out ? '  (timed out)' : ''}${r.why ? `  (${r.why})` : ''}`);
  console.log(`deps: ${depsFile}`);
  process.exit(results.some((r) => r.result === 'fail') ? 1 : 0);
}
