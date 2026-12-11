#!/usr/bin/env node
/**
 * The node shard driver: `node node-shard.mjs --root DIR --out DIR --worker NAME FILE...` runs node test
 * files through the node adapter and writes junit-<worker>.xml next to its deps-<worker>.json.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-cli.test.mjs (through the local runner) and tests/bay-runners.test.mjs
 *
 * It imports only Node built-ins and ./node-bay.mjs, so the ssh and gcp-spot runners can copy this
 * folder to the far machine and run it there. Shard commands name it as "$BAY_ADAPTERS/node-shard.mjs";
 * the runner sets BAY_ADAPTERS to where this folder is on the machine that runs the shard.
 *
 * @interacts  spawns `node --test` per file through ./node-bay.mjs; writes <out>/junit-<worker>.xml; prints
 *             one line per file.
 * @deps       node:fs, node:path, node:url, ./node-bay.mjs.
 * @complexity O(F) node test files run in sequence, plus O(F) to write the XML.
 * @alloc      the results list and the XML text, one entry per file (pass, fail, or skipped).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNodeTests } from './node-bay.mjs';

export const NODE_SHARD = { msPerSecond: 1000 };

const XML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const xmlEsc = (s) => String(s).replace(/[&<>"']/g, (c) => XML_ESC[c]);

/**
 * The names of the failing subtests in a node --test log tail (TAP `not ok N - name` lines), deduped, in
 * order. The run record and the brief show these, so a fixer sees which test broke, not only "exit 1".
 *
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(L), L chars of log (at most the node adapter's 4,000 char tail).
 * @alloc      the returned name list.
 */
export function nodeFailedNames(log) {
  const names = [];
  for (const m of String(log || '').matchAll(/^\s*not ok \d+ - (.+?)\s*$/gm)) if (!names.includes(m[1])) names.push(m[1]);
  return names;
}

/**
 * The JUnit XML the node shard driver writes: one testcase per test file, its name the test id. A skipped
 * file (no test passed, see node-bay.mjs) is a `<skipped>` case, so the ledger records `skipped` and the
 * selector runs it again, the same as a skipped pytest test.
 */
export function nodeJunit(results) {
  const fails = results.filter((r) => r.result !== 'pass' && r.result !== 'skipped').length;
  const skips = results.filter((r) => r.result === 'skipped').length;
  const cases = results.map((r) => {
    const head = `  <testcase classname="node" name="${xmlEsc(r.test)}" file="${xmlEsc(r.test)}" time="${(r.duration_ms / NODE_SHARD.msPerSecond).toFixed(3)}"`;
    if (r.result === 'pass') return `${head}/>`;
    if (r.result === 'skipped') return `${head}><skipped message="${xmlEsc(r.why || 'no test passed')}"/></testcase>`;
    const names = nodeFailedNames(r.log);
    const why = `${r.timed_out ? 'timed out' : `exit ${r.exit}`}${names.length ? `: not ok: ${names.join('; ')}` : ''}`;
    return `${head}><failure message="${xmlEsc(why)}">${xmlEsc(r.log || '')}</failure></testcase>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="node-bay" tests="${results.length}" failures="${fails}" skipped="${skips}">\n${cases.join('\n')}\n</testsuite>\n`;
}

/** Parse the argv and run the files. Returns the exit code: 0 when no file failed (a skipped file is not a failure). */
export async function shardNode(argv) {
  const o = { files: [], root: '.', out: null, worker: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') o.root = argv[++i];
    else if (argv[i] === '--out') o.out = argv[++i];
    else if (argv[i] === '--worker') o.worker = argv[++i];
    else o.files.push(argv[i]);
  }
  if (!o.out || !o.worker || !o.files.length) { process.stderr.write('usage: node node-shard.mjs --root DIR --out DIR --worker NAME FILE...\n'); return 2; }
  const { results } = await runNodeTests({ root: o.root, out: o.out, files: o.files, worker: o.worker });
  fs.writeFileSync(path.join(o.out, `junit-${o.worker}.xml`), nodeJunit(results));
  for (const r of results) process.stdout.write(`${r.result.toUpperCase()}  ${r.test}  ${r.duration_ms} ms\n`);
  return results.some((r) => r.result !== 'pass' && r.result !== 'skipped') ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  shardNode(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
}
