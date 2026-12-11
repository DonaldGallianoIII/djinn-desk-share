/**
 * Djinn Desk server, end to end against a temp repo with two worktrees.
 *
 * @interacts  makes a temp folder (repo, worktree, DESK_HOME); runs git and the Python
 *             mailbox; starts the server on a free port and stops it after.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path.
 * @complexity a few dozen requests.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-test-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const { createDesk } = await import('../desk/server/index.mjs');

const repo = path.join(tmp, 'billing-api');
const wt2 = path.join(tmp, 'billing-api-docs');
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', cwd, ...a], { encoding: 'utf8' });

function plan(id, agent, mailbox, steps) {
  return `# ${id}\n\nWhy and how, for people.\n\n\`\`\`plan-files\n${JSON.stringify({ format: 'plan-files/1', plan_id: `billing-api/${id}`, agent, mailbox, repo: 'billing-api', steps }, null, 2)}\n\`\`\`\n`;
}
const A_STEPS = [
  { id: 'S1', title: 'Round totals in one helper', files: [{ path: 'src/money.py', action: 'edit' }, { path: 'src/invoice.py', action: 'edit' }] },
  { id: 'S2', title: 'Tests for half-cent cases', files: [{ path: 'tests/test_money.py', action: 'create' }] },
];

fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
g(tmp, 'init', '-q', '-b', 'main', repo);
fs.writeFileSync(path.join(repo, 'src/money.py'), 'x = 1\n');
fs.writeFileSync(path.join(repo, 'src/invoice.py'), 'y = 1\n');
g(repo, 'add', '.');
g(repo, 'commit', '-qm', 'init');
g(repo, 'worktree', 'add', '-q', '-b', 'docs-lane', wt2);
fs.mkdirSync(path.join(repo, 'docs/plans'), { recursive: true });
fs.mkdirSync(path.join(wt2, 'docs/plans'), { recursive: true });
fs.writeFileSync(path.join(repo, 'docs/plans/a-rounding.md'), plan('a-rounding', 'api-worker', 'w1', A_STEPS));
fs.writeFileSync(path.join(wt2, 'docs/plans/b-docs.md'), plan('b-docs', 'docs-worker', 'w2', [{ id: 'S3', title: 'Document invoice fields', files: [{ path: 'src/invoice.py', action: 'edit' }] }]));
fs.writeFileSync(path.join(repo, 'docs/plans/c-broken.md'), plan('c-broken', 'x', 'w3', [{ id: 'S1', title: 'a', files: [] }, { id: 'S1', title: 'b', files: [{ path: '../etc/passwd', action: 'eat' }] }]));
fs.writeFileSync(path.join(wt2, 'src/money.py'), 'x = 2  # uncommitted in the docs lane\n');

const desk = createDesk({ repos: [repo] });
const info = await desk.start(0);
const base = `http://127.0.0.1:${info.port}`;
const call = (method, url, body, headers = {}) => fetch(base + url, { method, headers: { 'X-Desk-Token': info.token, 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
const state = async () => (await call('GET', '/api/state')).json();
const planA = (s) => s.plans.find((p) => p.name === 'a-rounding.md');

test.after(async () => { await desk.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('refuses a missing token, a foreign host and a foreign origin', async () => {
  assert.equal((await fetch(`${base}/api/state`)).status, 403);
  const status = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: info.port, path: '/api/state', headers: { 'X-Desk-Token': info.token, Host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }));
  assert.equal(status, 421);
  assert.equal((await call('PUT', '/api/review', { key: 'x' }, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await fetch(`${base}/`)).status, 200);
});

test('finds plans in both worktrees and names the broken one', async () => {
  const s = await state();
  assert.equal(s.plans.length, 3);
  const c = s.plans.find((p) => p.name === 'c-broken.md');
  assert.equal(c.block, undefined);
  assert.ok(c.errors.some((e) => e.includes('duplicate id')));
  assert.ok(c.errors.some((e) => e.includes('relative to the repo root')));
  assert.ok(c.errors.some((e) => e.includes('action must be one of')));
});

test('marks OVERLAP across plans and CONFLICT for a file dirty in another worktree', async () => {
  const a = planA(await state());
  assert.deepEqual(a.marks['S1|src/invoice.py'].overlap.map((o) => o.step), ['S3']);
  assert.equal(a.marks['S1|src/money.py'].conflict[0].kind, 'dirty');
  assert.equal(a.marks['S2|tests/test_money.py'], undefined);
});

test('a live edit by another agent shows as CONFLICT editing', async () => {
  const r = await call('POST', '/api/activity', { tool_name: 'Edit', cwd: wt2, session_id: 'abc12345zz', desk_agent: 'docs-worker', tool_input: { file_path: path.join(wt2, 'src/invoice.py') } });
  assert.equal((await r.json()).recorded, true);
  const s = await state();
  assert.ok(planA(s).marks['S1|src/invoice.py'].conflict.some((c) => c.kind === 'editing' && c.agent === 'docs-worker'));
  assert.equal(s.activity.at(-1).rel, 'src/invoice.py');
});

test('autosave writes the sidecar and refuses a stale revision', async () => {
  const a = planA(await state());
  const review = structuredClone(a.review);
  review.steps.S1.verdict = 'accept';
  review.steps.S1.files['src/invoice.py'] = { verdict: 'deny', comment: 'docs-worker owns this file' };
  review.steps.S2.comment = 'Add the negative-amount case.';
  const r1 = await call('PUT', '/api/review', { key: a.key, revision: 0, review });
  assert.equal(r1.status, 200);
  assert.equal((await r1.json()).revision, 1);
  assert.equal((await call('PUT', '/api/review', { key: a.key, revision: 0, review })).status, 409);
  const side = JSON.parse(fs.readFileSync(path.join(repo, 'docs/plans/a-rounding.review.json'), 'utf8'));
  assert.equal(side.format, 'plan-review/1');
  assert.equal(side.steps.S1.files['src/invoice.py'].verdict, 'deny');
});

test('send to agent marks it sent and mails the agent', async () => {
  const a = planA(await state());
  const r = await (await call('POST', '/api/review/send', { key: a.key })).json();
  assert.equal(r.sent, true, r.error);
  assert.match(r.mail, /Denied: S1 src\/invoice\.py/);
  assert.match(r.mail, /Accepted: S1 \(src\/money\.py\)/);
  const box = path.join(process.env.DJINN_DESK_HOME, 'mailbox', 'mail', 'to-w1');
  const files = fs.readdirSync(box).filter((n) => n.endsWith('.md'));
  assert.equal(files.length, 1);
  assert.match(fs.readFileSync(path.join(box, files[0]), 'utf8'), /^# #1 from desk to w1,/);
  assert.equal(planA(await state()).review.status, 'sent');
});

test('a revised plan starts round 2: accepts carry over, denials reset with their comment', async () => {
  const steps = structuredClone(A_STEPS);
  steps[0].files = [{ path: 'src/money.py', action: 'edit' }, { path: 'src/invoice.py', action: 'edit' }];
  steps[0].title = 'Round totals in money.py; invoice.py calls it';
  fs.writeFileSync(path.join(repo, 'docs/plans/a-rounding.md'), plan('a-rounding', 'api-worker', 'w1', steps));
  const a = planA(await state());
  assert.equal(a.stale, true);
  assert.equal(a.review.round, 2);
  assert.equal(a.review.steps.S1.files['src/money.py'].verdict, 'accept');
  assert.equal(a.review.steps.S1.files['src/invoice.py'].verdict, null);
  assert.equal(a.review.steps.S1.files['src/invoice.py'].previous_comment, 'docs-worker owns this file');
});

test('renders a plan and refuses a file outside the watched trees', async () => {
  const ok = await call('GET', `/api/render?file=${encodeURIComponent(path.join(repo, 'docs/plans/a-rounding.md'))}`);
  assert.equal(ok.status, 200);
  assert.match((await ok.json()).html, /<h1[^>]*>a-rounding<\/h1>/);
  const outside = path.join(tmp, 'secret.md');
  fs.writeFileSync(outside, '# secret\n');
  assert.equal((await call('GET', `/api/render?file=${encodeURIComponent(outside)}`)).status, 403);
});

test('mailbox summary and compose', async () => {
  assert.equal((await call('POST', '/api/mail', { to: 'w2', text: 'hello' })).status, 200);
  assert.equal((await call('POST', '/api/mail', { to: '../x', text: 'hello' })).status, 400);
  const m = await (await call('GET', '/api/mail')).json();
  assert.deepEqual(m.inboxes.map((b) => b.name), ['w1', 'w2']);
});

test('a format 2 plan loads through the server with its stages, and the page script is served', async () => {
  const block = { format: 'plan-files/2', plan_id: 'billing-api/d-v2', agent: 'v2-worker', mailbox: 'w4', goal: 'One rounding rule.',
    stages: [{ id: 'A', title: 'Helper', run: 'parallel', why: 'parallel: no shared files',
      steps: [{ id: 'S1', title: 'Helper', summary: 'Add it.', test: 'unit test', files: [{ path: 'src/rates.py', action: 'create', change: 'New helper.' }] }] }] };
  fs.writeFileSync(path.join(repo, 'docs/plans/d-v2.md'), `# d-v2\n\n\`\`\`plan-files\n${JSON.stringify(block, null, 2)}\n\`\`\`\n`);
  const d = (await state()).plans.find((p) => p.name === 'd-v2.md');
  assert.deepEqual(d.errors, []);
  assert.equal(d.block.stages[0].run, 'parallel');
  assert.deepEqual(Object.keys(d.review.steps.S1.files), ['src/rates.py']);
  assert.equal((await fetch(`${base}/markdown.js`)).status, 200);
});

test('an approval mail names the work log start and done lines for each approved step', async () => {
  const d = (await state()).plans.find((p) => p.name === 'd-v2.md');
  const r = await (await call('POST', '/api/review/decide', { key: d.key, decision: 'approve' })).json();
  assert.equal(r.sent, true, r.error);
  assert.match(r.mail, /djinn-desk work start billing-api\/d-v2:S1 --plan billing-api\/d-v2 --step S1/);
  assert.match(r.mail, /djinn-desk work done billing-api\/d-v2:S1/);
});

test('GET /api/work returns task rows from the work log, filters by person, repo and date, and the CSV matches', async () => {
  const fix = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'worklog');
  const log = path.join(process.env.DJINN_DESK_HOME, 'state', 'worklog.jsonl');
  const who = { agent: 'api-worker', user: 'Test Person', host: 'box', repo: 'billing-api', branch: 'feature-x' };
  const lines = [
    { ev: 'session_start', t: '2026-03-04T10:00:00.000Z', session: 'sess-a', ...who, transcript: path.join(fix, 'sess-a.jsonl') },
    { ev: 'task_start', t: '2026-03-04T10:05:00.000Z', session: 'sess-a', task: '=HYPERLINK("x")', plan: 'billing/rounding', step: 'S1', ...who },
    { ev: 'task_done', t: '2026-03-04T10:50:00.000Z', session: 'sess-a', task: '=HYPERLINK("x")', ...who },
    { ev: 'session_end', t: '2026-03-04T12:00:00.000Z', session: 'sess-a' },
    { ev: 'session_start', t: '2026-03-05T09:00:00.000Z', session: 'sess-x', ...who, user: 'Other Person', repo: 'web', transcript: path.join(fix, 'none.jsonl') },
    { ev: 'session_end', t: '2026-03-05T09:30:00.000Z', session: 'sess-x' },
  ];
  fs.writeFileSync(log, lines.map((l) => JSON.stringify({ v: 1, ...l })).join('\n') + '\n');
  const all = await (await call('GET', '/api/work')).json();
  assert.equal(all.rows.length, 3, 'the task, the time outside it in sess-a, and sess-x');
  assert.deepEqual(all.people, ['Other Person', 'Test Person']);
  assert.deepEqual(all.repos, ['billing-api', 'web']);
  assert.equal(all.states.no_stop.word, 'NO STOP');
  const t = all.rows.find((r) => r.kind === 'task');
  assert.equal(t.state, 'done');
  assert.equal(t.calls, 6);
  assert.equal(t.activeMs, 22 * 60000);
  assert.deepEqual([t.reads.count, t.reads.files], [0, 0], 'sess-a has no Read, Grep or Glob uses');
  assert.deepEqual(all.kinds.map((k) => k.kind), ['billing/rounding']);
  const mine = await (await call('GET', '/api/work?person=Test%20Person')).json();
  assert.deepEqual(mine.rows.map((r) => `${r.kind}${r.outside ? ' outside' : ''}`), ['task', 'session outside']);
  assert.equal((await (await call('GET', '/api/work?repo=web')).json()).rows.length, 1);
  const day = Date.parse('2026-03-05T00:00:00.000Z');
  assert.equal((await (await call('GET', `/api/work?from=${day}`)).json()).rows.length, 1);
  assert.equal((await (await call('GET', `/api/work?to=${day}`)).json()).rows.length, 2);
  const csv = await call('GET', '/api/work.csv?person=Test%20Person');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const body = await csv.text();
  const rows = body.trim().split('\r\n');
  assert.equal(rows.length, mine.rows.length + 1, 'header plus the rows the page gets for the same filter');
  assert.match(rows[0], /^State,Kind,Task or session,Task kind,Person,Agent,Repo,Branch,Plan,Step,Start,Stop,Active minutes,Wall minutes,Open minutes,Shared with another task,Calls,/);
  assert.match(rows[2], /^DONE,session outside tasks,sess-a,/);
  assert.match(rows[1], /^DONE,task,"'=HYPERLINK\(""x""\)",billing\/rounding,Test Person,api-worker,billing-api,/, 'a formula-looking cell is defused and quoted');
});

test('review routes: tree with counts per folder, marks append to the ledger, the backlog mark needs a note, unwatched repos refused', async () => {
  const tree = await (await call('GET', `/api/review-tree?repo=${encodeURIComponent(repo)}`)).json();
  assert.equal(tree.counts.not_reviewed, tree.files.length);
  assert.ok(tree.files.some((f) => f.path === 'src/money.py'));
  assert.equal(tree.folders.find((f) => f.path === 'src').counts.not_reviewed, 2);
  assert.equal(tree.states.reviewed.word, 'HUMAN REVIEWED');
  assert.match(tree.head, /^[0-9a-f]{40}$/);
  const m = await call('POST', '/api/review-mark', { repo, paths: ['src'], op: 'reviewed' });
  assert.equal(m.status, 200);
  assert.equal((await m.json()).marked, 2);
  const after = await (await call('GET', `/api/review-tree?repo=${encodeURIComponent(repo)}`)).json();
  assert.equal(after.folders.find((f) => f.path === 'src').counts.reviewed, 2);
  assert.equal((await call('POST', '/api/review-mark', { repo, paths: ['.'], op: 'reviewed' })).status, 400, 'everything needs a note');
  assert.equal((await call('POST', '/api/review-mark', { repo, paths: ['.'], op: 'reviewed', note: 'read in the walk' })).status, 200);
  assert.equal((await call('POST', '/api/review-mark', { repo: tmp, paths: ['x'], op: 'reviewed' })).status, 404);
  assert.equal((await call('GET', `/api/review-tree?repo=${encodeURIComponent(tmp)}`)).status, 404);
  assert.equal((await call('POST', '/api/review-mark', { repo, paths: ['src'], op: 'delete' })).status, 400);
  assert.ok(fs.existsSync(path.join(repo, '.djinn', 'reviews.jsonl')));
});

test('review fix: /api/health answers a few bytes behind the token, and state plans carry their copies list', async () => {
  // djinn-desk status and open probed /api/state with a 1.5 s timeout; a 274 MB state read as STOPPED (2026-11-29).
  const MAX_HEALTH_BYTES = 200;
  assert.equal((await fetch(`${base}/api/health`)).status, 403);
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.ok(text.length < MAX_HEALTH_BYTES, text);
  assert.equal(JSON.parse(text).ok, true);
  assert.deepEqual(planA(await state()).copies, [], 'a plan in one worktree has no copies');
});

test('snappy S1: /api/state carries a Server-Timing header naming its three phases', async () => {
  const r = await call('GET', '/api/state');
  assert.equal(r.status, 200);
  const st = r.headers.get('server-timing') || '';
  for (const phase of ['plans', 'overlaps', 'serialize']) assert.match(st, new RegExp(`${phase};dur=\\d`), st);
  await r.body.cancel();
});

test('snappy S4: an unchanged state answers 304 to its ETag; a new plan file and an activity post change the ETag', async () => {
  const first = await call('GET', '/api/state');
  const etag = first.headers.get('etag');
  assert.match(etag || '', /^"[0-9a-f]+"$/);
  await first.body.cancel();
  const same = await call('GET', '/api/state', undefined, { 'If-None-Match': etag });
  assert.equal(same.status, 304);
  assert.equal(await same.text(), '');
  fs.writeFileSync(path.join(repo, 'docs/plans/d-etag.md'), plan('d-etag', 'etag-worker', 'w4', [{ id: 'S1', title: 'x', files: [{ path: 'src/etag.py', action: 'create' }] }]));
  const afterPlan = await call('GET', '/api/state', undefined, { 'If-None-Match': etag });
  assert.equal(afterPlan.status, 200, 'a new plan file changes the state');
  const etag2 = afterPlan.headers.get('etag');
  assert.notEqual(etag2, etag);
  assert.ok((await afterPlan.json()).plans.some((p) => p.name === 'd-etag.md'));
  await call('POST', '/api/activity', { tool_name: 'Edit', cwd: repo, session_id: 'etag1234zz', desk_agent: 'etag-worker', tool_input: { file_path: path.join(repo, 'src/money.py') } });
  const afterEdit = await call('GET', '/api/state', undefined, { 'If-None-Match': etag2 });
  assert.equal(afterEdit.status, 200, 'an activity post changes the state');
  await afterEdit.body.cancel();
});

test('snappy S5: state says whether dirty files are still pending, and it is false once the git scan landed', async () => {
  const s = await state();
  assert.equal(typeof s.dirtyPending, 'boolean');
  assert.equal(s.dirtyPending, false, 'earlier tests saw CONFLICT dirty marks, so the scan has landed');
  assert.ok(s.lanes.every((l) => typeof l.branch === 'string' && l.branch.length), 'branches come from the worktree list');
  assert.ok(s.lanes.some((l) => l.branch === 'docs-lane'));
});

test('snappy S7: stop watching a repo; its plans leave, an agent edit does not bring it back, a person can', async () => {
  const POLL_MS = 50;
  const POLL_TRIES = 100;
  const home = process.env.DJINN_DESK_HOME;
  const notGit = fs.mkdtempSync(path.join(tmp, 'not-a-repo-'));
  assert.equal((await call('POST', '/api/repos/remove', { path: notGit })).status, 400, 'a folder outside any repo is a 400');
  const r = await call('POST', '/api/repos/remove', { path: repo });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).repos, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'state', 'repos.json'), 'utf8')), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'state', 'unwatched.json'), 'utf8')).length, 1);
  let s = await state();
  for (let i = 0; i < POLL_TRIES && s.plans.length; i++) { await new Promise((res) => setTimeout(res, POLL_MS)); s = await state(); }
  assert.equal(s.plans.length, 0, 'its plans left once the scan landed');
  assert.ok(fs.existsSync(path.join(repo, 'docs/plans/a-rounding.md')), 'nothing on disk was deleted');
  await call('POST', '/api/activity', { tool_name: 'Edit', cwd: repo, session_id: 'unwatch1zz', desk_agent: 'w', tool_input: { file_path: path.join(repo, 'src/money.py') } });
  assert.deepEqual((await state()).repos, [], 'an agent edit does not watch it again');
  const back = await call('POST', '/api/repos', { path: repo });
  assert.equal(back.status, 200);
  assert.equal((await back.json()).repos.length, 1, 'a person adding it watches it again');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'state', 'unwatched.json'), 'utf8')), []);
});
