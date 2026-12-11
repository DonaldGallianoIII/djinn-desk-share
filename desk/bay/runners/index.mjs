/**
 * Test Bay runners: the one interface and the lookup by name.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-runners.test.mjs
 *
 * Every runner is an object with these methods (all but estimate and record return promises):
 *
 *   prepare(bundles, setup)       bundles: [{ id, file, ref }] git bundles ([{ id, dir }] also works locally);
 *                                 setup: a shell command run once per checkout, or null.
 *   run(shards) -> results        shards: [{ id, bundle, command, env? }]. The command writes JUnit XML
 *                                 (junit*.xml) and deps files (deps-<worker>.json) into $BAY_RESULTS.
 *                                 A failing test is a result, never a thrown error.
 *                                 A shard past its timeout is stopped with its whole process tree,
 *                                 and its slot frees only once that tree is gone.
 *   fetch() -> local folder       results/<shard>/{ junit*.xml, deps-*.json, log.txt (trimmed), status.json }
 *                                 plus results/run.json. Never the repo, never data.
 *   teardown()                    releases what prepare made: work folder, remote folder, or the spot box.
 *   estimate(selection, history)  -> { minutes, dollars, ... }; selection items with run === false cost nothing.
 *   record()                      the runner's fields for the run record (start, stop, and for spot the cost line).
 *
 * @interacts  none itself; the runners it builds are described in their own files.
 * @deps       ./local.mjs, ./ssh.mjs, ./gcp-spot.mjs.
 * @complexity O(1).
 * @alloc      one runner object per call.
 */
import { createLocalRunner } from './local.mjs';
import { createSshRunner } from './ssh.mjs';
import { createGcpSpotRunner } from './gcp-spot.mjs';

export const RUNNER_METHODS = ['prepare', 'run', 'fetch', 'teardown', 'estimate', 'record'];

export const RUNNERS = {
  local: createLocalRunner,
  ssh: createSshRunner,
  'gcp-spot': createGcpSpotRunner,
};

/** The names a user can pick, in the order the coordinator shows them. */
export function runnerNames() { return Object.keys(RUNNERS); }

/** Throws when obj is missing a method of the interface; returns obj. */
export function checkRunner(obj) {
  const missing = RUNNER_METHODS.filter((m) => typeof obj?.[m] !== 'function');
  if (missing.length) throw new Error(`runner ${obj?.name || '?'} is missing ${missing.join(', ')}`);
  return obj;
}

/**
 * Build a runner by name. config: that runner's block from bay.json (runners.<name>). opts: { now, log,
 * exec, runId, localRoot, dryRun, confirmSpend }.
 */
export function runnerFor(name, config = {}, opts = {}) {
  const make = RUNNERS[name];
  if (!make) throw new Error(`unknown runner "${name}"; pick one of ${runnerNames().join(', ')}`);
  return checkRunner(make(config, opts));
}
