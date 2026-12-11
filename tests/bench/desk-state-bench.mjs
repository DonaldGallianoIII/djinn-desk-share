#!/usr/bin/env node
/**
 * Desk state bench: times the /api/state path phase by phase on this machine's watched repos, read-only.
 * Report only. Not a test: the name has no `.test.`, so no test runner or Test Bay batch picks it up.
 *
 * Model:  Claude Opus 5.5, 2026-11-29 (plan docs/plans/2026-11-29-desk-state-snappy.md, S9)
 * Status: run by hand on Linux and WSL
 *
 *   node tests/bench/desk-state-bench.mjs [--runs N]
 *
 * @interacts  reads DESK_HOME/state/repos.json (env DJINN_DESK_HOME, else ~/.djinn-desk); runs git worktree list
 *             and git status in every watched worktree (read-only, --no-optional-locks); reads plan files and
 *             sidecars. Writes nothing.
 * @deps       node:fs, node:os, node:path, node:url, ../../desk/server/plans.mjs.
 * @complexity one full scan (W git processes for W worktrees), then N warm passes of the state path.
 * @alloc      one scan result, one plan cache and one overlap memo.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const P = await import(pathToFileURL(path.join(ROOT, 'desk', 'server', 'plans.mjs')).href);
const BENCH = { defaultRuns: 5, editingNowMs: 120000, decimals: 1 };

const runsArg = process.argv.indexOf('--runs');
const runs = runsArg > 0 ? Number(process.argv[runsArg + 1]) : BENCH.defaultRuns;
const home = process.env.DJINN_DESK_HOME || path.join(os.homedir(), '.djinn-desk');
const repos = JSON.parse(fs.readFileSync(path.join(home, 'state', 'repos.json'), 'utf8'));
const timed = async (fn) => { const t = performance.now(); const out = await fn(); return [out, performance.now() - t]; };
const fmt = (ms) => `${ms.toFixed(BENCH.decimals)} ms`;

const [fastLanes, tFast] = await timed(() => P.scanLanesFast(repos));
const cache = P.createPlanCache();
const [{ lanes }, tScan] = await timed(() => P.scanPlansAsync(repos, cache));
const memo = P.createOverlapMemo();
const statePass = () => {
  const plans = P.readPlans(lanes, cache);
  const marks = memo.get({ plans, plansVersion: cache.version, lanes, activity: [], activityVersion: 0, editingNowMs: BENCH.editingNowMs });
  return JSON.stringify({ plans: P.collapseCopies(plans).map((p) => ({ ...p, marks: marks.marks[p.key] || {} })), shared: marks.shared });
};
const [, tCold] = await timed(statePass);
const warm = [];
let bytes = 0;
for (let i = 0; i < runs; i++) { const [text, t] = await timed(statePass); warm.push(t); bytes = text.length; }
warm.sort((a, b) => a - b);

console.log(`watched repos ${repos.length}, worktrees ${lanes.length} (fast list ${fastLanes.length}), plan files ${cache.size}, distinct texts ${cache.parses}`);
console.log(`fast lane list (no git status)  ${fmt(tFast)}`);
console.log(`full git scan                   ${fmt(tScan)}`);
console.log(`first state pass (memo empty)   ${fmt(tCold)}`);
console.log(`warm state pass, median of ${runs}   ${fmt(warm[Math.floor(warm.length / 2)])} (min ${fmt(warm[0])}, max ${fmt(warm.at(-1))})`);
console.log(`state body                      ${bytes} bytes (without lanes and activity)`);
