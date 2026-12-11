/**
 * Plan format v2 (stages, step text, file change notes, sketches), v1 compatibility, line
 * numbers in validation errors, and review marks surviving a v1 to v2 rewrite.
 *
 * @interacts  writes plan files and sidecars in a temp folder, removed at the end; reads
 *             docs/plans/2026-11-21-desk-v2-plans-first.md and tests/fixtures/.
 * @deps       node:test, node:assert, node:fs, node:os, node:path, ../desk/server/plans.mjs.
 * @complexity a handful of parses of plans with up to 7 steps and 50 files.
 * @alloc      the temp folder.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePlan, loadReview, saveReview, sidecarPath } from '../desk/server/plans.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-format-'));
// The Desk's own v2 plan is a development file; the release copy leaves it out (tools/make-release.sh).
const hasDevPlan = fs.existsSync(path.join(root, 'docs/plans/2026-11-21-desk-v2-plans-first.md'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const PROSE = '# A plan\n\nWords for people.\n\n';
const wrap = (obj) => `${PROSE}\`\`\`plan-files\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n`;
/** The file line of the first line containing `needle` (1-based). */
const lineOf = (text, needle) => text.split('\n').findIndex((l) => l.includes(needle)) + 1;

function v2(over = {}) {
  return {
    format: 'plan-files/2', plan_id: 'r/2026-11-21-x', agent: 'a', mailbox: 'w1',
    goal: ['Round totals one way.', '', 'Two lines.'], non_goals: ['No new UI.'],
    stages: [
      { id: 'A', title: 'Helper and tests', run: 'parallel', why: 'parallel: no shared files', agents: ['w1', 'w2'],
        steps: [
          { id: 'S1', title: 'Helper', summary: 'Move rounding into **one** helper.', test: 'unit tests', size: 'small', agent: 'w1',
            files: [{ path: 'src/money.py', action: 'edit', change: 'Add `round_cents`.', sketch: { lang: 'diff', code: ['-round(x, 2)', '+round_cents(x)'] } }] },
          { id: 'S2', title: 'Tests', summary: 'Half-cent cases.', test: 'they run', files: [{ path: 'tests/test_money.py', action: 'create', change: 'New file.' }] },
        ] },
      { id: 'B', title: 'Callers', run: 'series', why: 'series: S3 needs S1\'s helper',
        steps: [{ id: 'S3', title: 'Call it', summary: 'Use the helper.', test: 'grep finds no round(', depends_on: ['S1'],
          files: [{ path: 'src/invoice.py', action: 'edit', change: 'Call the helper.' }] }] },
    ],
    ...over,
  };
}

test('v2 parses: stages kept, steps flattened with their stage, lists of lines joined', () => {
  const { block, errors } = parsePlan(wrap(v2()));
  assert.deepEqual(errors, []);
  assert.deepEqual(block.steps.map((s) => `${s.stage}:${s.id}`), ['A:S1', 'A:S2', 'B:S3']);
  assert.equal(block.goal, 'Round totals one way.\n\nTwo lines.');
  assert.equal(block.stages[0].run, 'parallel');
  assert.equal(block.steps[0].files[0].sketch.code, '-round(x, 2)\n+round_cents(x)');
  assert.equal(block.steps[2].depends_on[0], 'S1');
});

test('v2 validation names the line of each problem', () => {
  const bad = v2();
  delete bad.stages[0].steps[1].summary;
  bad.stages[1].run = 'sideways';
  bad.stages[1].steps[0].depends_on = ['S9'];
  bad.stages[0].steps[0].files.push({ path: 'src/money.py', action: 'edit', change: 'again' });
  bad.stages[0].steps[0].files[0].sketch = { lang: 'js' };
  const text = wrap(bad);
  const { block, errors } = parsePlan(text);
  assert.equal(block, null);
  const has = (re, line) => assert.ok(errors.some((e) => re.test(e) && e.startsWith(`line ${line}:`)), `${re} at line ${line} in:\n${errors.join('\n')}`);
  has(/step S2: missing "summary"/, lineOf(text, '"id": "S2"') - 1);
  has(/stage B: "run" must be one of series, parallel/, lineOf(text, '"id": "B"') - 1);
  has(/step S3: depends_on names "S9"/, lineOf(text, '"depends_on"'));
  has(/src\/money.py: listed twice/, lineOf(text, '"change": "again"') - 3);
  has(/"sketch" needs "lang" and "code"/, lineOf(text, '"path": "src/money.py"') - 1);
});

test('v2 refuses steps outside stages and a missing goal or why', () => {
  const bad = v2({ steps: [] });
  delete bad.goal;
  delete bad.stages[0].why;
  const { errors } = parsePlan(wrap(bad));
  assert.ok(errors.some((e) => e.includes('steps go inside "stages"')));
  assert.ok(errors.some((e) => e.includes('missing "goal"')));
  assert.ok(errors.some((e) => e.includes('stage A: missing "why"')));
});

test('invalid JSON names the line it broke on', () => {
  const text = `${PROSE}\`\`\`plan-files\n{\n  "format": "plan-files/2",\n  "agent": "a"\n  "mailbox": "w1"\n}\n\`\`\`\n`;
  const { errors } = parsePlan(text);
  assert.match(errors[0], new RegExp(`^line ${lineOf(text, '"mailbox"')}: the block is not valid JSON`));
});

test('v1 plans still load, unchanged, with no stages', () => {
  const v1 = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/desk-v2-plans-first.v1-block.json'), 'utf8'));
  const { block, errors } = parsePlan(wrap(v1));
  assert.deepEqual(errors, []);
  assert.equal(block.stages, undefined);
  assert.equal(block.steps.length, 7);
  assert.equal(block.steps[0].summary, undefined);
});

test('the desk v2 plan is valid format 2 and keeps every v1 review key', { skip: !hasDevPlan && 'dev plan not in this copy' }, () => {
  const v1 = parsePlan(wrap(JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/desk-v2-plans-first.v1-block.json'), 'utf8')))).block;
  const { block, errors } = parsePlan(fs.readFileSync(path.join(root, 'docs/plans/2026-11-21-desk-v2-plans-first.md'), 'utf8'));
  assert.deepEqual(errors, []);
  assert.equal(block.format, 'plan-files/2');
  const keys = (b) => b.steps.flatMap((s) => [s.id, ...(s.files || []).map((f) => `${s.id}|${f.path}|${f.action}`)]).sort();
  // Steps added later (stage G) are new keys; every v1 key must still be there so no review mark is orphaned.
  const v2keys = new Set(keys(block));
  assert.deepEqual(keys(v1).filter((k) => !v2keys.has(k)), []);
  for (const s of block.steps) {
    assert.ok(s.summary && s.test, `${s.id} has a summary and a test`);
    for (const f of s.files) assert.ok(f.change, `${s.id} ${f.path} has a change line`);
  }
  for (const st of block.stages) assert.ok(['series', 'parallel'].includes(st.run) && st.why);
});

/** Mark every step and file of the v1 plan, save the sidecar, then swap in the v2 text. */
function markedThenRewritten(status) {
  const dir = fs.mkdtempSync(path.join(tmp, 'plan-'));
  const file = path.join(dir, '2026-11-21-desk-v2-plans-first.md');
  fs.writeFileSync(file, wrap(JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/desk-v2-plans-first.v1-block.json'), 'utf8'))));
  const one = parsePlan(fs.readFileSync(file, 'utf8'));
  const { review } = loadReview(file, one.block, one.sha);
  const expected = {};
  for (const [i, s] of one.block.steps.entries()) {
    const rs = review.steps[s.id];
    rs.verdict = ['accept', 'deny', null][i % 3];
    rs.comment = `step ${s.id} note`;
    for (const [j, f] of s.files.entries()) {
      rs.files[f.path] = { verdict: ['deny', null, 'accept'][j % 3], comment: j % 2 ? '' : `${s.id} ${f.path} note` };
      expected[`${s.id}|${f.path}`] = rs.files[f.path];
    }
    expected[s.id] = { verdict: rs.verdict, comment: rs.comment };
  }
  review.overall_comment = 'overall note';
  review.status = status;
  assert.equal(saveReview(file, review, 0).ok, true);
  fs.copyFileSync(path.join(root, 'docs/plans/2026-11-21-desk-v2-plans-first.md'), file);
  const two = parsePlan(fs.readFileSync(file, 'utf8'));
  assert.notEqual(two.sha, one.sha);
  return { file, two, expected, ...loadReview(file, two.block, two.sha) };
}

test('an unsent review keeps every mark through the v1 to v2 rewrite', { skip: !hasDevPlan && 'dev plan not in this copy' }, () => {
  const { file, two, expected, review, stale, changed } = markedThenRewritten('in_review');
  assert.equal(stale, false);
  assert.equal(changed, true);
  assert.equal(review.round, 1);
  assert.equal(review.overall_comment, 'overall note');
  assert.equal(review.plan_sha256, two.sha);
  for (const s of two.block.steps) {
    const blank = { verdict: null, comment: '' };   // a step or file added in v2 starts unmarked
    assert.deepEqual({ verdict: review.steps[s.id].verdict, comment: review.steps[s.id].comment }, expected[s.id] || blank, s.id);
    for (const f of s.files) assert.deepEqual(review.steps[s.id].files[f.path], expected[`${s.id}|${f.path}`] || blank, `${s.id} ${f.path}`);
  }
  // The next autosave writes the kept marks against the new block.
  assert.equal(saveReview(file, review, review.revision).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(sidecarPath(file), 'utf8')).plan_sha256, two.sha);
});

test('a sent review still starts a new round on the rewrite (accepts carry, denials reset)', { skip: !hasDevPlan && 'dev plan not in this copy' }, () => {
  const { review, stale } = markedThenRewritten('sent');
  assert.equal(stale, true);
  assert.equal(review.round, 2);
  assert.equal(review.steps.S1.verdict, 'accept');
  assert.equal(review.steps.S2.verdict, null);
  assert.equal(review.steps.S2.previous_verdict, 'deny');
  assert.equal(review.steps.S2.previous_comment, 'step S2 note');
});

/** A one-stage parallel plan where S1 and S2 both edit src/money.py, with `coordinate` set from `entry`. */
function shared(entry) {
  const p = v2();
  p.stages[0].steps[1].agent = 'w2';
  p.stages[0].steps[1].files.push({ path: 'src/money.py', action: 'edit', change: 'Also here.' });
  if (entry !== undefined) p.stages[0].coordinate = entry;
  return p;
}

test('a good coordinate list loads, with "how" joined into one string', () => {
  const { block, errors } = parsePlan(wrap(shared([{ path: 'src/money.py', steps: ['S1', 'S2'], via: 'w2', how: ['S1 first,', 'then S2.'] }])));
  assert.deepEqual(errors, []);
  assert.equal(block.stages[0].coordinate[0].how, 'S1 first,\nthen S2.');
});

test('each wrong coordinate shape gives its own line-numbered error', () => {
  const cases = [
    ['not a list', { path: 'src/money.py' }, '"coordinate" must be a list'],
    ['one step', [{ path: 'src/money.py', steps: ['S1'], via: 'w2', how: 'x' }], 'must list at least 2 step ids'],
    ['unknown step', [{ path: 'src/money.py', steps: ['S1', 'S9'], via: 'w2', how: 'x' }], '"S9" is not a step in stage A'],
    ['step from another stage', [{ path: 'src/money.py', steps: ['S1', 'S3'], via: 'w2', how: 'x' }], '"S3" is not a step in stage A'],
    ['path a step does not name', [{ path: 'src/invoice.py', steps: ['S1', 'S2'], via: 'w2', how: 'x' }], 'step S1 does not name src/invoice.py'],
    ['no via', [{ path: 'src/money.py', steps: ['S1', 'S2'], how: 'x' }], 'missing "via"'],
    ['no how', [{ path: 'src/money.py', steps: ['S1', 'S2'], via: 'w2', how: ' ' }], 'missing "how"'],
    ['no path', [{ steps: ['S1', 'S2'], via: 'w2', how: 'x' }], 'missing "path"'],
  ];
  for (const [name, entry, want] of cases) {
    const { block, errors } = parsePlan(wrap(shared(entry)));
    assert.equal(block, null, name);
    assert.ok(errors.some((e) => /^line \d+: /.test(e) && e.includes(want)), `${name}: ${errors.join(' | ')}`);
  }
});

test('every plan in docs/plans still loads', () => {
  const dir = path.join(root, 'docs/plans');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.md')) : [];
  for (const n of names) assert.deepEqual(parsePlan(fs.readFileSync(path.join(dir, n), 'utf8')).errors, [], n);
});
