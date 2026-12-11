/**
 * The Desk's plan scan cache serves the last result while a rescan runs (stale-while-revalidate), and a review
 * route reads its one plan from disk instead of waiting on a scan.
 * P2 MEDIUM-10 (2026-11-28): invalidate() zeroed the cache, so every request after an agent edit waited one full
 * scan (about 2.7 s at 60 worktrees), against the comments that promised the reverse.
 *
 * @interacts  drives createScanCache with a fake scan whose results the test releases by hand, and a fake clock;
 *             makes a temp git repo with one plan (no commit, no network) for readPlan, removed at the end. No server.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path,
 *             ../desk/server/index.mjs, ../desk/server/plans.mjs.
 * @complexity a handful of fake scans; one plan read.
 * @alloc      the temp folder.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-scan-cache-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const { createScanCache } = await import('../desk/server/index.mjs');
const { readPlan, saveReview, sidecarPath } = await import('../desk/server/plans.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Ticks to let queued promise callbacks run before the test looks. */
const SETTLE_TICKS = 5;
const settle = async () => { for (let i = 0; i < SETTLE_TICKS; i++) await new Promise((r) => setImmediate(r)); };
const MAX_AGE_MS = 5000;
const WAITING = Symbol('still waiting');

/** A scan the test finishes by hand: each call queues one pending result. */
function fakeScan() {
  const calls = [];
  return { calls, scan: () => new Promise((resolve, reject) => calls.push({ resolve, reject })) };
}
/** A clock the test moves. */
function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}
/** What `p` settled to after the queue drains, or WAITING. */
async function settledOr(p) {
  let out = WAITING;
  p.then((v) => { out = v; }, (e) => { out = e; });
  await settle();
  return out;
}

test('after a write, a read gets the last result at once while the rescan runs', async () => {
  const { calls, scan } = fakeScan();
  const scans = createScanCache(scan, { now: fakeClock().now });
  const first = scans.get(MAX_AGE_MS);
  await settle();
  calls[0].resolve({ id: 'first' });
  assert.equal((await first).id, 'first', 'the very first read waits for the first scan');
  scans.invalidate();
  await settle();
  assert.equal(calls.length, 2, 'the write started a rescan');
  const during = await settledOr(scans.get(MAX_AGE_MS));
  assert.notEqual(during, WAITING, 'the read did not wait for the rescan');
  assert.equal(during.id, 'first');
  calls[1].resolve({ id: 'second' });
  await settle();
  assert.equal((await scans.get(MAX_AGE_MS)).id, 'second');
});

test('an old result is still served at once and starts one background scan', async () => {
  const { calls, scan } = fakeScan();
  const clock = fakeClock();
  const landed = [];
  const scans = createScanCache(scan, { now: clock.now, onLand: (s) => landed.push(s.id) });
  scans.kick();
  await settle();
  calls[0].resolve({ id: 'a' });
  await settle();
  clock.advance(MAX_AGE_MS);
  const r1 = await settledOr(scans.get(MAX_AGE_MS));
  const r2 = await settledOr(scans.get(MAX_AGE_MS));
  assert.equal(r1.id, 'a');
  assert.equal(r2.id, 'a');
  assert.equal(calls.length, 2, 'two reads of an old result share one rescan');
  calls[1].resolve({ id: 'b' });
  await settle();
  assert.deepEqual(landed, ['a', 'b'], 'onLand sees each new result (the Desk broadcasts from it)');
});

test('writes during a running scan cost one more scan after it, not one each', async () => {
  const { calls, scan } = fakeScan();
  const scans = createScanCache(scan, { now: fakeClock().now });
  scans.kick();
  await settle();
  for (let i = 0; i < 3; i++) scans.invalidate();
  await settle();
  assert.equal(calls.length, 1, 'no second scan while one runs');
  calls[0].resolve({ id: 'before the writes' });
  await settle();
  assert.equal(calls.length, 2, 'the scan that cannot see the writes is followed by one that can');
  calls[1].resolve({ id: 'after the writes' });
  await settle();
  assert.equal(calls.length, 2, 'and nothing after that');
  assert.equal(scans.last().id, 'after the writes');
});

test('readPlan reads one plan and its just-saved sidecar, and refuses a name that is a path', () => {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'docs', 'plans'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  const block = { format: 'plan-files/1', plan_id: 'r/one', agent: 'a', mailbox: 'w1', steps: [{ id: 'S1', title: 't', files: [{ path: 'src/a.js', action: 'edit' }] }] };
  const file = path.join(repo, 'docs', 'plans', 'one.md');
  fs.writeFileSync(file, `# one\n\n\`\`\`plan-files\n${JSON.stringify(block)}\n\`\`\`\n`);
  const lane = { worktree: fs.realpathSync(repo) };
  const p = readPlan(lane, 'one.md');
  assert.equal(p.block.plan_id, 'r/one');
  assert.equal(p.key, `${lane.worktree}|one.md`);
  const saved = saveReview(p.file, { ...p.review, overall_comment: 'typed just now' }, p.review.revision);
  assert.equal(saved.ok, true);
  assert.ok(fs.existsSync(sidecarPath(p.file)));
  assert.equal(readPlan(lane, 'one.md').review.overall_comment, 'typed just now');
  assert.equal(readPlan(lane, '../one.md'), null);
  assert.equal(readPlan(lane, 'sub/one.md'), null);
  assert.equal(readPlan(lane, 'one.txt'), null);
});

test('snappy S5: with fast, a read before the first scan lands gets the fast result at once, then the full one', async () => {
  const { calls, scan } = fakeScan();
  let fastCalls = 0;
  const scans = createScanCache(scan, { now: fakeClock().now, fast: () => { fastCalls++; return { id: 'fast' }; } });
  const early = await settledOr(scans.get(MAX_AGE_MS));
  assert.notEqual(early, WAITING, 'the first read did not wait for git');
  assert.equal(early.id, 'fast');
  assert.equal(early.dirtyPending, true);
  assert.equal(calls.length, 1, 'the full scan started in the background');
  assert.equal((await scans.get(MAX_AGE_MS)).id, 'fast');
  assert.equal(fastCalls, 1, 'the fast part runs once');
  assert.equal(scans.last().id, 'fast');
  calls[0].resolve({ id: 'full' });
  await settle();
  const full = await scans.get(MAX_AGE_MS);
  assert.equal(full.id, 'full');
  assert.equal(full.dirtyPending, undefined, 'the full scan is not pending');
});

test('snappy S6: a 10 s scan is not restarted before 20 s, and an invalidate still starts one at once', async () => {
  const SCAN_MS = 10000;
  const RESCAN_FACTOR = 2;
  const { calls, scan } = fakeScan();
  const clock = fakeClock();
  const scans = createScanCache(scan, { now: clock.now, rescanFactor: RESCAN_FACTOR });
  scans.tick(MAX_AGE_MS);
  await settle();
  assert.equal(calls.length, 1, 'no result yet, so the timer starts the first scan');
  clock.advance(SCAN_MS);
  calls[0].resolve({ id: 'first' });
  await settle();
  assert.equal(scans.lastDurationMs(), SCAN_MS);
  clock.advance(RESCAN_FACTOR * SCAN_MS - 1);
  scans.tick(MAX_AGE_MS);
  await scans.get(MAX_AGE_MS);
  await settle();
  assert.equal(calls.length, 1, 'not yet: max(5 s, 2 x 10 s) has not passed');
  clock.advance(1);
  scans.tick(MAX_AGE_MS);
  await settle();
  assert.equal(calls.length, 2, 'twice the last scan time has passed');
  calls[1].resolve({ id: 'second' });
  await settle();
  scans.invalidate();
  await settle();
  assert.equal(calls.length, 3, 'a write does not wait for the interval');
});
