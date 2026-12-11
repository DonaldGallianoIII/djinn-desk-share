/**
 * In-plan marks (the owner, 2026-11-26): two steps of one plan that can run at once and write the same file.
 * Coordinated is INT-OVERLAP, not coordinated is INT-CONFLICT; a delete or rename is always INT-CONFLICT.
 *
 * Model:  Claude Opus 5.5, 2026-11-26
 * Status: tested on Linux
 *
 * @interacts  none: builds plan blocks in memory and calls parsePlan, inPlanMarks and overlaps.
 * @deps       node:test, node:assert, ../desk/server/plans.mjs.
 * @complexity a dozen parses of plans with up to 4 steps.
 * @alloc      the plan blocks, dropped per test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan, inPlanMarks, overlaps } from '../desk/server/plans.mjs';

const FILE = 'src/money.py';
const wrap = (obj) => `# Plan\n\n\`\`\`plan-files\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n`;
const step = (id, agent, action = 'edit', extra = {}) => ({ id, title: id, summary: 's', test: 't', agent, files: [{ path: FILE, action, change: 'c' }], ...extra });

/** A one-stage plan around `steps`, parsed; fails the test on any parse error. */
function block(steps, { run = 'parallel', coordinate } = {}) {
  const stage = { id: 'A', title: 'A', run, why: 'w', steps };
  if (coordinate) stage.coordinate = coordinate;
  const { block: b, errors } = parsePlan(wrap({ format: 'plan-files/2', plan_id: 'r/p', agent: 'a', mailbox: 'm', goal: 'g', stages: [stage] }));
  assert.deepEqual(errors, []);
  return b;
}
const COORD = [{ path: FILE, steps: ['S1', 'S2'], via: 'w2', how: 'S1 first, then mails w2.' }];

test('two parallel agents on one file with no coordinate: INT-CONFLICT on both sides', () => {
  const m = inPlanMarks(block([step('S1', 'w1'), step('S2', 'w2')]));
  assert.deepEqual(m[`S1|${FILE}`].map((x) => [x.kind, x.step, x.reason]), [['conflict', 'S2', 'uncoordinated']]);
  assert.deepEqual(m[`S2|${FILE}`].map((x) => [x.kind, x.step]), [['conflict', 'S1']]);
});

test('the same pair with a coordinate entry: INT-OVERLAP carrying via and how', () => {
  const m = inPlanMarks(block([step('S1', 'w1'), step('S2', 'w2')], { coordinate: COORD }));
  assert.deepEqual(m[`S1|${FILE}`], [{ step: 'S2', agent: 'w2', kind: 'overlap', via: 'w2', how: 'S1 first, then mails w2.', reason: 'coordinated' }]);
});

test('a series stage gives no in-plan mark', () => {
  assert.deepEqual(inPlanMarks(block([step('S1', 'w1'), step('S2', 'w2')], { run: 'series' })), {});
});

test('a depends_on chain gives no mark, even through a third step', () => {
  const b = block([step('S1', 'w1'), { ...step('S9', 'w3'), files: [{ path: 'other.py', action: 'edit', change: 'c' }], depends_on: ['S1'] }, step('S2', 'w2', 'edit', { depends_on: ['S9'] })]);
  assert.deepEqual(inPlanMarks(b), {});
});

test('one agent with both steps gives no mark', () => {
  assert.deepEqual(inPlanMarks(block([step('S1', 'w1'), step('S2', 'w1')])), {});
});

test('two steps with no agent count as two agents', () => {
  const m = inPlanMarks(block([step('S1'), step('S2')]));
  assert.equal(m[`S1|${FILE}`][0].kind, 'conflict');
});

test('a coordinated delete or rename stays INT-CONFLICT', () => {
  for (const action of ['delete', 'rename']) {
    const s2 = step('S2', 'w2', action);
    if (action === 'rename') s2.files[0].to = 'src/cash.py';
    const m = inPlanMarks(block([step('S1', 'w1'), s2], { coordinate: COORD }));
    assert.deepEqual(m[`S1|${FILE}`].map((x) => [x.kind, x.reason]), [['conflict', 'destructive']], action);
  }
});

test('a coordinate entry covers only the steps it names', () => {
  const m = inPlanMarks(block([step('S1', 'w1'), step('S2', 'w2'), step('S3', 'w3')], { coordinate: COORD }));
  const kinds = Object.fromEntries(m[`S1|${FILE}`].map((x) => [x.step, x.kind]));
  assert.deepEqual(kinds, { S2: 'overlap', S3: 'conflict' });
});

test('overlaps() puts in-plan marks beside the external ones, and v1 plans get none', () => {
  const b = block([step('S1', 'w1'), step('S2', 'w2')]);
  const plan = { key: 'k', repo: 'r', worktree: '/w', block: b, review: { status: 'in_review' } };
  const { marks } = overlaps([plan], [], [], 0);
  assert.deepEqual(marks.k[`S1|${FILE}`].overlap, []);
  assert.deepEqual(marks.k[`S1|${FILE}`].conflict, []);
  assert.equal(marks.k[`S1|${FILE}`].inplan[0].kind, 'conflict');
  assert.deepEqual(inPlanMarks({ format: 'plan-files/1', steps: [step('S1', 'w1'), step('S2', 'w2')] }), {});
});
