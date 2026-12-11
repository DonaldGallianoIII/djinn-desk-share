/**
 * The review mail's in-plan lines: word for word for a coordinated pair, an uncoordinated pair and a
 * coordinated delete; nothing for a plan with no shared file.
 *
 * Model:  Claude Opus 5.5, 2026-11-26
 * Status: tested on Linux
 *
 * @interacts  none: parses plan text in memory.
 * @deps       node:test, node:assert, ../desk/server/plans.mjs, ../desk/server/inplan-mail.mjs.
 * @complexity four parses of plans with 2 or 3 steps.
 * @alloc      the plan blocks, dropped per test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlan } from '../desk/server/plans.mjs';
import { sharedLines } from '../desk/server/inplan-mail.mjs';

const FILE = 'desk/static/app.js';
const step = (id, agent, action = 'edit', path = FILE) => ({ id, title: id, summary: 's', test: 't', agent, files: [{ path, action, change: 'c' }] });
function block(steps, coordinate) {
  const stage = { id: 'B', title: 'B', run: 'parallel', why: 'w', steps };
  if (coordinate) stage.coordinate = coordinate;
  const text = `# P\n\n\`\`\`plan-files\n${JSON.stringify({ format: 'plan-files/2', plan_id: 'r/p', agent: 'a', mailbox: 'm', goal: 'g', stages: [stage] })}\n\`\`\`\n`;
  const { block: b, errors } = parsePlan(text);
  assert.deepEqual(errors, []);
  return b;
}

test('a coordinated pair: each side gets the other, the mailbox and the how', () => {
  const lines = sharedLines(block([step('S3', 'w1'), step('S4', 'w2')], [{ path: FILE, steps: ['S3', 'S4'], via: 'w2', how: 'S3 edits drawStep first and mails w2.' }]));
  assert.deepEqual(lines, [
    'Files shared inside this plan:',
    'S3 desk/static/app.js: INT-OVERLAP with S4 (w2). Coordinate via w2: S3 edits drawStep first and mails w2.',
    'S4 desk/static/app.js: INT-OVERLAP with S3 (w1). Coordinate via w2: S3 edits drawStep first and mails w2.',
  ]);
});

test('an uncoordinated pair: both are told to wait', () => {
  const lines = sharedLines(block([step('S3', 'w1'), step('S4', 'w2')]));
  assert.equal(lines[1], 'S3 desk/static/app.js: INT-CONFLICT with S4 (w2), not coordinated. Wait for the revised plan before touching it.');
  assert.equal(lines.length, 3);
});

test('a coordinated delete: the wait line names the delete', () => {
  const lines = sharedLines(block([step('S3', 'w1'), step('S4', 'w2', 'delete')], [{ path: FILE, steps: ['S3', 'S4'], via: 'w2', how: 'x' }]));
  assert.equal(lines[1], 'S3 desk/static/app.js: INT-CONFLICT with S4 (w2), one of you deletes or renames it. Wait for the revised plan before touching it.');
});

test('no shared file: no lines, so the mail is unchanged', () => {
  assert.deepEqual(sharedLines(block([step('S3', 'w1'), step('S4', 'w2', 'edit', 'other.js')])), []);
});
