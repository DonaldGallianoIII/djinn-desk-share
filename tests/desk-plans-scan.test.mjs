/**
 * Plan scan robustness: one bad plan cannot stop a scan, and a failed scan cannot end the server.
 * P2 MEDIUM-1 (2026-11-28): a plan-files/2 step whose "files" was an object, named in its stage's
 * `coordinate`, threw inside the validator, the scan rejected, and the unhandled rejection ended Node.
 *
 * @interacts  makes a temp git repo with docs/plans files (no commit, no network), removed at the end;
 *             drives parsePlan, readPlans, overlaps, collapseCopies and createScanCache directly, no server.
 *             2026-11-29: one plan committed into 48 lane worktrees made a 274 MB /api/state (overlap with itself).
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path,
 *             ../desk/server/plans.mjs, ../desk/server/index.mjs.
 * @complexity a few parses, one readPlans over three plan files, overlaps over 50 in-memory plan entries.
 * @alloc      the temp folder.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-plans-scan-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const { parsePlan, readPlans, overlaps, collapseCopies, createPlanCache, sidecarPath, inPlanMarks, createOverlapMemo } = await import('../desk/server/plans.mjs');
const { createScanCache } = await import('../desk/server/index.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Ticks to let a dropped promise reject before checking for an unhandled rejection. */
const SETTLE_TICKS = 5;
const settle = async () => { for (let i = 0; i < SETTLE_TICKS; i++) await new Promise((r) => setImmediate(r)); };

const wrap = (obj) => `# A plan\n\n\`\`\`plan-files\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n`;
/** A v2 block whose step S1 carries `files` as given, in a parallel stage that coordinates src/a.js across S1 and S2. */
function coordinated(files) {
  return {
    format: 'plan-files/2', plan_id: 'r/x', agent: 'a', mailbox: 'w1', goal: 'One rule.',
    stages: [{ id: 'A', title: 'Both', run: 'parallel', why: 'parallel: coordinated',
      coordinate: [{ path: 'src/a.js', steps: ['S1', 'S2'], via: 'lead', how: 'S1 first' }],
      steps: [
        { id: 'S1', title: 'One', summary: 's', test: 't', agent: 'w1', files },
        { id: 'S2', title: 'Two', summary: 's', test: 't', agent: 'w2', files: [{ path: 'src/a.js', action: 'edit', change: 'c' }] },
      ] }],
  };
}

test('a coordinated step whose "files" is an object or a string is an error, not a throw', () => {
  for (const files of [{ path: 'src/a.js', action: 'edit', change: 'c' }, 'src/a.js']) {
    const r = parsePlan(wrap(coordinated(files)));
    assert.equal(r.block, null);
    assert.ok(r.errors.some((e) => e.includes('"files" must be a list')), r.errors.join('\n'));
    assert.ok(!r.errors.some((e) => e.includes('step S1 does not name')), 'the rejected step is not checked again');
  }
});

test('readPlans lists an unreadable plan and a bad one with their errors and still loads the good one', () => {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'docs', 'plans'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  fs.mkdirSync(path.join(repo, 'docs', 'plans', 'a-folder.md'));
  fs.writeFileSync(path.join(repo, 'docs', 'plans', 'b-crash.md'), wrap(coordinated({ path: 'src/a.js', action: 'edit', change: 'c' })));
  fs.writeFileSync(path.join(repo, 'docs', 'plans', 'c-good.md'), wrap(coordinated([{ path: 'src/a.js', action: 'edit', change: 'c' }])));
  const plans = readPlans([{ worktree: fs.realpathSync(repo) }]);
  assert.deepEqual(plans.map((p) => p.name), ['a-folder.md', 'b-crash.md', 'c-good.md']);
  const [folder, crash, good] = plans;
  assert.equal(folder.block, undefined);
  assert.match(folder.errors[0], /^line 1: cannot read or check this plan: /);
  assert.equal(crash.block, undefined);
  assert.ok(crash.errors.some((e) => e.includes('"files" must be a list')));
  assert.deepEqual(good.errors, []);
  assert.equal(good.block.plan_id, 'r/x');
});

test('a failed scan started by kick or invalidate is logged, never an unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const logged = [];
    const scans = createScanCache(async () => { throw new Error('bad plan'); }, { log: (m) => logged.push(m) });
    scans.kick();
    await settle();
    scans.invalidate();
    await settle();
    assert.deepEqual(unhandled, []);
    assert.equal(logged.length, 2);
    assert.match(logged[0], /plan scan failed: bad plan/);
    await assert.rejects(scans.refresh(), /bad plan/, 'a caller that awaits still sees the error');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

/** Copies of one plan in one repo, as the scan lists them: one entry per lane worktree, same plan_id and text. */
const COPIES = 48;
function entry(worktree, planId, steps, { revision = 0, sha = 'same', status = 'draft' } = {}) {
  return { key: `${worktree}|p.md`, worktree, repo: 'crc', sha, name: 'p.md',
    block: { plan_id: planId, agent: 'lead', mailbox: 'm', steps }, review: { status, revision } };
}
const DSL_STEPS = [{ id: 'S1', files: [{ path: 'src/dsl.ts', action: 'edit' }, { path: 'src/shared.ts', action: 'edit' }] },
  { id: 'S2', files: [{ path: 'src/shared.ts', action: 'edit' }] }];

test('review fix: one plan copied into many lane worktrees is not an overlap with itself, and entries are listed once', () => {
  const copies = Array.from({ length: COPIES }, (_, i) => entry(`/wt/lane-${String(i).padStart(2, '0')}`, 'crc/agent-dsl-coverage', DSL_STEPS));
  const other = [entry('/wt/other', 'crc/other', [{ id: 'T1', files: [{ path: 'src/shared.ts', action: 'edit' }] }]),
    entry('/wt/other-copy', 'crc/other', [{ id: 'T1', files: [{ path: 'src/shared.ts', action: 'edit' }] }])];
  const { marks, shared } = overlaps([...copies, ...other], [], [], 0);
  const m = marks[copies[0].key];
  assert.equal(m['S1|src/dsl.ts'], undefined, 'a file only this plan names has no overlap, however many copies');
  assert.deepEqual(m['S1|src/shared.ts'].overlap, [{ plan_id: 'crc/other', step: 'T1', agent: 'lead' }], 'the other plan once, not once per copy');
  assert.deepEqual(marks[other[0].key]['T1|src/shared.ts'].overlap.map((o) => `${o.plan_id} ${o.step}`), ['crc/agent-dsl-coverage S1', 'crc/agent-dsl-coverage S2']);
  assert.deepEqual(shared.map((x) => x.file), ['src/shared.ts'], 'a file named by copies of one plan only is not shared');
  assert.deepEqual(shared[0].plans.map((o) => `${o.plan_id} ${o.step}`), ['crc/agent-dsl-coverage S1', 'crc/agent-dsl-coverage S2', 'crc/other T1']);
  const entries = Object.values(marks).flatMap((pm) => Object.values(pm)).reduce((n, x) => n + x.overlap.length, 0);
  assert.equal(entries, COPIES * 2 + 2 * 2, 'one entry per other plan step: 2 per copy, 2 per copy of the other plan (was 96 per mark)');
});

test('collapseCopies sends identical copies once with the other worktrees, and keeps differing ones apart', () => {
  const steps = [{ id: 'S1', files: [{ path: 'a.ts', action: 'edit' }] }];
  const plans = [entry('/wt/b', 'crc/p', steps), entry('/wt/a', 'crc/p', steps, { revision: 3 }), entry('/wt/c', 'crc/p', steps),
    entry('/wt/d', 'crc/p', steps, { sha: 'edited' }), entry('/wt/e', 'crc/p', steps, { status: 'sent' }),
    { key: '/wt/f|bad.md', worktree: '/wt/f', repo: 'crc', name: 'bad.md', errors: ['line 1: x'] }];
  const out = collapseCopies(plans);
  assert.deepEqual(out.map((p) => p.worktree), ['/wt/a', '/wt/d', '/wt/e', '/wt/f'], 'highest revision speaks for its copies; other text, status and broken plans stay');
  assert.deepEqual(out[0].copies, [{ key: '/wt/b|p.md', worktree: '/wt/b' }, { key: '/wt/c|p.md', worktree: '/wt/c' }]);
  assert.deepEqual(out[1].copies, []);
  assert.equal(plans[0].copies, undefined, 'the scan entries are not changed');
});

test('snappy S2: the plan cache parses copies once, rereads only what moved, sees a sidecar, and drops a gone file', () => {
  const COPY_COUNT = 5;
  const repo = path.join(tmp, 'cache-repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  const text = wrap(coordinated([{ path: 'src/a.js', action: 'edit', change: 'c' }]));
  const lanes = [];
  for (let i = 0; i < COPY_COUNT; i++) {
    const dir = path.join(repo, `lane-${i}`);
    fs.mkdirSync(path.join(dir, 'docs', 'plans'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'plans', 'p.md'), text);
    lanes.push({ worktree: fs.realpathSync(dir) });
  }
  let parses = 0;
  const cache = createPlanCache({ parse: (t) => { parses++; return parsePlan(t); } });
  const first = cache.read(lanes);
  assert.equal(first.length, COPY_COUNT);
  assert.equal(parses, 1, 'five copies of one text parse once');
  const v1 = cache.version;
  const again = cache.read(lanes);
  assert.equal(parses, 1);
  assert.equal(cache.version, v1, 'nothing moved, so the version holds');
  assert.ok(again.every((p, i) => p === first[i]), 'unchanged entries are the same objects');

  fs.writeFileSync(lanes[0].worktree + '/docs/plans/p.md', text.replace('One rule.', 'Two rules.'));
  const third = cache.read(lanes);
  assert.equal(parses, 2, 'only the edited text is parsed');
  assert.notEqual(third[0], first[0]);
  assert.ok(third.slice(1).every((p, i) => p === first[i + 1]), 'the other copies are reused');
  assert.ok(cache.version > v1);

  const side = sidecarPath(third[1].file);
  fs.writeFileSync(side, JSON.stringify({ ...third[1].review, revision: 7 }));
  assert.equal(cache.read(lanes)[1].review.revision, 7, 'a sidecar write is seen');
  assert.equal(parses, 2, 'a sidecar change rereads the plan but its text is parsed already');

  fs.renameSync(lanes[4].worktree + '/docs/plans/p.md', lanes[4].worktree + '/p-moved-out.md');
  assert.equal(cache.read(lanes).length, COPY_COUNT - 1);
  assert.equal(cache.size, COPY_COUNT - 1, 'the gone file left the cache');
});

/** overlaps() as it was before snappy S3 (commit 6dae895), kept as the reference the indexed version must match. */
function overlapsReference(plans, lanes, activity, editingNowMs, now) {
  const uniq = (list, keyOf) => { const seen = new Set(); return list.filter((x) => { const k = keyOf(x); if (seen.has(k)) return false; seen.add(k); return true; }); };
  const open = plans.filter((p) => p.block && p.review && p.review.status !== 'done');
  const byFile = new Map();
  for (const p of open) for (const s of p.block.steps) for (const f of s.files || []) {
    const k = `${p.repo}|${f.path}`;
    if (!byFile.has(k)) byFile.set(k, []);
    byFile.get(k).push({ plan: p.key, plan_id: p.block.plan_id, step: s.id, agent: p.block.agent, worktree: p.worktree });
  }
  const marks = {};
  for (const p of open) {
    const m = {};
    const inplan = inPlanMarks(p.block);
    for (const s of p.block.steps) for (const f of s.files || []) {
      const k = `${p.repo}|${f.path}`;
      const others = byFile.get(k).filter((o) => o.plan_id !== p.block.plan_id);
      const overlap = uniq(others, (o) => `${o.plan_id}|${o.step}|${o.agent}`).map((o) => ({ plan_id: o.plan_id, step: o.step, agent: o.agent }));
      const conflict = [];
      for (const l of lanes) if (l.repo === p.repo && l.worktree !== p.worktree && l.dirty.includes(f.path)) conflict.push({ kind: 'dirty', worktree: l.worktree, branch: l.branch });
      for (const e of activity) {
        if (e.repo === p.repo && e.rel === f.path && e.agent !== p.block.agent && now - e.t < editingNowMs) {
          if (!conflict.some((c) => c.kind === 'editing' && c.agent === e.agent)) conflict.push({ kind: 'editing', agent: e.agent, at: e.t });
        }
      }
      const own = inplan[`${s.id}|${f.path}`] || [];
      if (overlap.length || conflict.length || own.length) m[`${s.id}|${f.path}`] = { overlap, conflict, inplan: own };
    }
    marks[p.key] = m;
  }
  const shared = [...byFile.entries()].filter(([, v]) => new Set(v.map((o) => o.plan_id)).size > 1)
    .map(([k, v]) => ({ file: k.split('|').slice(1).join('|'), repo: k.split('|')[0], plans: uniq(v, (o) => `${o.plan_id}|${o.step}`) }));
  return { marks, shared };
}

/** A seeded fixture: 300 lanes in two repos, one plan copied into 50 lanes, 10 other plans, dirty files, edits. */
function seededFixture(seed) {
  let x = seed >>> 0;
  const rand = () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 2 ** 32; };
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const LANES = 300; const COPIES = 50; const OTHERS = 10; const FILE_COUNT = 40; const EDITS = 60;
  const NOW = 1_000_000_000; const EDITING_MS = 120000;
  const files = Array.from({ length: FILE_COUNT }, (_, i) => `src/f${i}.ts`);
  const repoOf = (i) => (i % 3 ? 'r1' : 'r2');
  const lanes = Array.from({ length: LANES }, (_, i) => ({ worktree: `/wt/${i}`, repo: repoOf(i), branch: `b${i}`,
    dirty: Array.from({ length: Math.floor(rand() * 4) }, () => pick(files)) }));
  const stepsOf = (n) => Array.from({ length: n }, (_, j) => ({ id: `S${j + 1}`, files: Array.from({ length: 1 + Math.floor(rand() * 3) }, () => ({ path: pick(files), action: 'edit' })).filter((f, k, all) => all.findIndex((g) => g.path === f.path) === k) }));
  const plan = (wt, repo, id, agent, steps, status = 'draft') => ({ key: `${wt}|${id}.md`, worktree: wt, repo, sha: id, name: `${id}.md`,
    block: { plan_id: id, agent, steps }, review: { status, revision: 0 } });
  const copySteps = stepsOf(4);
  const plans = [];
  for (let i = 0; i < COPIES; i++) plans.push(plan(lanes[i * 3 + 1].worktree, 'r1', 'r1/dsl', 'lead', copySteps));
  for (let i = 0; i < OTHERS; i++) {
    const lane = lanes[Math.floor(rand() * LANES)];
    plans.push(plan(lane.worktree, lane.repo, `${lane.repo}/p${i}`, pick(['lead', 'w1', 'w2']), stepsOf(3), i === 0 ? 'done' : 'draft'));
  }
  const activity = Array.from({ length: EDITS }, () => ({ repo: pick(['r1', 'r2']), rel: pick(files), agent: pick(['lead', 'w1', 'w2', 'w3']), t: NOW - Math.floor(rand() * 2 * EDITING_MS) }));
  return { plans, lanes, activity, now: NOW, editingNowMs: EDITING_MS };
}

test('snappy S3: the indexed overlaps() gives the same marks and shared list as the old one', () => {
  for (const seed of [1, 7, 2026]) {
    const f = seededFixture(seed);
    assert.deepEqual(overlaps(f.plans, f.lanes, f.activity, f.editingNowMs, f.now),
      overlapsReference(f.plans, f.lanes, f.activity, f.editingNowMs, f.now), `seed ${seed}`);
  }
});

test('snappy S3: the overlap memo recomputes only when an input changed or an EDITING NOW mark expires', () => {
  const f = seededFixture(3);
  let computed = 0;
  const memo = createOverlapMemo((...a) => { computed++; return overlaps(...a); });
  const args = { plans: f.plans, plansVersion: 1, lanes: f.lanes, activity: f.activity, activityVersion: 1, editingNowMs: f.editingNowMs, now: f.now };
  const first = memo.get(args);
  assert.equal(memo.get(args), first, 'same inputs: the same result object');
  assert.equal(computed, 1);
  memo.get({ ...args, activityVersion: 2 });
  memo.get({ ...args, activityVersion: 2, plansVersion: 2 });
  memo.get({ ...args, activityVersion: 2, plansVersion: 2, lanes: [...f.lanes] });
  assert.equal(computed, 4, 'activity, plans and a new lanes list each recompute');
  const firstExpiry = Math.min(...f.activity.filter((e) => f.now - e.t < f.editingNowMs).map((e) => e.t + f.editingNowMs));
  const late = { ...args, activityVersion: 2, plansVersion: 2, lanes: args.lanes };
  memo.get(late);
  memo.get({ ...late, now: firstExpiry - 1 });
  assert.equal(computed, 5, 'still inside every EDITING NOW window');
  memo.get({ ...late, now: firstExpiry });
  assert.equal(computed, 6, 'the first edit mark expired, so marks are rebuilt');
});
