/**
 * Test Bay local runner: a shard timeout stops the shard's whole process tree, and the slot stays held
 * until that tree is gone (review pass 1, MEDIUM-8).
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: written in the fix round, not run yet
 *
 * The shard runs `node parent.mjs`, which starts a grandchild that ignores SIGTERM, has its stdio cut from
 * the shard's pipes, and writes its pid to a file; then the parent hangs. Before the fix the runner sent
 * SIGTERM and SIGKILL to the direct child only, so the grandchild lived on and the slot was freed while it
 * ran. With one slot, the next shard checks whether the grandchild is still alive when it gets that slot.
 * POSIX only: the Windows path (taskkill /T) is not exercised here.
 *
 * @interacts  makes a temp folder (a checkout dir, slot locks, pid and verdict files); the runner spawns sh
 *             and node there; signals the grandchild in after() if a run left it alive.
 * @deps       node:test, node:assert, node:fs, node:os, node:path, ../desk/bay/runners/local.mjs.
 * @complexity two shards, one slot; the first runs SHARD_TIMEOUT_MS plus at most 2 * KILL_GRACE_MS.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalRunner } from '../desk/bay/runners/local.mjs';

const SHARD_TIMEOUT_MS = 1500;
const KILL_GRACE_MS = 300;
const POLL_MS = 20;
const GRANDCHILD_WAIT_MS = 5000;
const POSIX_ONLY = process.platform === 'win32' ? 'process groups are POSIX; the Windows taskkill path is untested' : false;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bay-runner-timeout-'));
const pidFile = path.join(tmp, 'grandchild.pid');
const verdictFile = path.join(tmp, 'verdict.txt');

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function grandchildPid() {
  try { return Number(fs.readFileSync(pidFile, 'utf8').trim()) || null; } catch { return null; }
}

test.after(() => {
  const pid = grandchildPid();
  if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone between the check and the kill */ } }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const checkout = path.join(tmp, 'checkout');
fs.mkdirSync(checkout);
// The grandchild ignores SIGTERM and holds none of the shard's pipes, so only a group SIGKILL ends it.
fs.writeFileSync(path.join(checkout, 'grandchild.mjs'), `
import fs from 'node:fs';
process.on('SIGTERM', () => {});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
fs.writeFileSync(path.join(checkout, 'parent.mjs'), `
import { spawn } from 'node:child_process';
spawn(process.execPath, ['grandchild.mjs'], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`);
// The second shard: waits for the pid file, then writes whether that pid is still alive.
fs.writeFileSync(path.join(checkout, 'check.mjs'), `
import fs from 'node:fs';
const deadline = Date.now() + ${GRANDCHILD_WAIT_MS};
let pid = null;
while (!pid && Date.now() < deadline) { try { pid = Number(fs.readFileSync(${JSON.stringify(pidFile)}, 'utf8')); } catch {} }
let state = 'no pid file';
if (pid) { try { process.kill(pid, 0); state = 'alive'; } catch (e) { state = e.code === 'EPERM' ? 'alive' : 'gone'; } }
fs.writeFileSync(${JSON.stringify(verdictFile)}, state);
`);

test('review fix: a shard timeout kills the whole tree and holds the slot until it is gone', { skip: POSIX_ONLY }, async () => {
  const runner = createLocalRunner({
    slots: 1, memoryCap: 'none', workRoot: path.join(tmp, 'work'), slotDir: path.join(tmp, 'slots'),
    shardTimeoutMs: SHARD_TIMEOUT_MS, killGraceMs: KILL_GRACE_MS, pollMs: POLL_MS,
  }, { log: () => {} });
  await runner.prepare([{ id: 'c', dir: checkout }]);
  const termListeners = process.listenerCount('SIGTERM');
  const results = await runner.run([
    { id: 'hang', bundle: 'c', command: 'node parent.mjs' },
    { id: 'next', bundle: 'c', command: 'node check.mjs' },
  ]);
  const status = JSON.parse(fs.readFileSync(path.join(results, 'hang', 'status.json'), 'utf8'));
  assert.equal(status.timed_out, true, 'the hung shard timed out');
  const pid = grandchildPid();
  assert.ok(pid, 'the grandchild started and wrote its pid');
  assert.equal(alive(pid), false, 'the grandchild is gone once run() returns');
  assert.equal(fs.readFileSync(verdictFile, 'utf8'), 'gone', 'the next shard got the slot only after the grandchild was gone');
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'slots')), [], 'every slot lock is released');
  assert.equal(process.listenerCount('SIGTERM'), termListeners, 'the signal forwarder is removed after the run');
  await runner.teardown();
});
