/**
 * The work log writers: the session hook (desk/hooks/worklog.mjs) and `djinn-desk work`.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed
 *
 * @interacts  makes a temp folder (a git repo and DESK_HOME); spawns the hook and the CLI
 *             with payloads on stdin; reads DESK_HOME/state/worklog.jsonl.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path.
 * @complexity a dozen child processes, each well under a second.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'desk', 'hooks', 'worklog.mjs');
const CLI = path.join(ROOT, 'desk', 'bin', 'djinn-desk.mjs');
const LINE_MAX_BYTES = 4096;
const SECRET_PROMPT = 'please refactor the invoice rounding secret-prompt-text';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-worklog-'));
const repo = path.join(tmp, 'billing-api');
const loose = path.join(tmp, 'not-a-repo');
fs.mkdirSync(loose);
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test Person']);
execFileSync('git', ['-C', repo, 'config', 'user.email', 't@example.invalid']);
execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init']);
execFileSync('git', ['-C', repo, 'checkout', '-q', '-b', 'feature-x']);

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A clean env: no agent names and no session id leaking in from the session running the tests. */
function envFor(home, extra = {}) {
  const env = { ...process.env, DJINN_DESK_HOME: home, ...extra };
  for (const k of ['DESK_AGENT', 'DESK_MAILBOX', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID']) if (!(k in extra)) delete env[k];
  return env;
}
function hook(home, payload, extra = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [HOOK], { input, env: envFor(home, extra), encoding: 'utf8' });
  return { ...r, ms: performance.now() - t0 };
}
function lines(home) {
  try { return fs.readFileSync(path.join(home, 'state', 'worklog.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}
const homeOf = (name) => path.join(tmp, name);

test('SessionStart, Stop and SessionEnd each append one line with the fields the reader needs', () => {
  const home = homeOf('h1');
  const base = { session_id: 'sess-1', transcript_path: path.join(tmp, 'sess-1.jsonl'), cwd: repo };
  const r = hook(home, { ...base, hook_event_name: 'SessionStart', source: 'startup', prompt: SECRET_PROMPT }, { DESK_AGENT: 'api-worker' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(hook(home, { ...base, hook_event_name: 'Stop', last_assistant_message: SECRET_PROMPT }, { DESK_AGENT: 'api-worker' }).status, 0);
  assert.equal(hook(home, { ...base, hook_event_name: 'SessionEnd', reason: 'logout' }, { DESK_AGENT: 'api-worker' }).status, 0);
  const [start, stop, end] = lines(home);
  assert.equal(start.ev, 'session_start');
  assert.equal(start.session, 'sess-1');
  assert.equal(start.agent, 'api-worker');
  assert.equal(start.user, 'Test Person');
  assert.equal(start.host, os.hostname());
  assert.equal(start.repo, 'billing-api');
  assert.equal(start.branch, 'feature-x');
  assert.equal(start.cwd, repo);
  assert.equal(start.transcript, base.transcript_path);
  assert.equal(start.source, 'startup');
  assert.ok(!Number.isNaN(Date.parse(start.t)));
  assert.equal(stop.ev, 'session_stop');
  assert.equal(stop.transcript, base.transcript_path);
  assert.equal(end.ev, 'session_end');
  assert.equal(end.reason, 'logout');
  assert.ok(!fs.readFileSync(path.join(home, 'state', 'worklog.jsonl'), 'utf8').includes('secret-prompt-text'), 'no prompt or message text in the log');
});

test('no agent env vars and a folder outside git still give a line, with nulls', () => {
  const home = homeOf('h2');
  assert.equal(hook(home, { session_id: 'sess-2', cwd: loose, hook_event_name: 'SessionStart', source: 'resume' }).status, 0);
  const [l] = lines(home);
  assert.equal(l.agent, null);
  assert.equal(l.repo, null);
  assert.equal(l.branch, null);
  assert.equal(l.session, 'sess-2');
});

test('DESK_MAILBOX names the agent when DESK_AGENT is unset', () => {
  const home = homeOf('h3');
  hook(home, { session_id: 's3', cwd: loose, hook_event_name: 'SessionStart' }, { DESK_MAILBOX: 'w7' });
  assert.equal(lines(home)[0].agent, 'w7');
});

test('fails open: an unwritable home, a bad payload and an unknown event all exit 0 with no output', () => {
  const blocker = path.join(tmp, 'a-file');
  fs.writeFileSync(blocker, 'not a folder');
  const r1 = hook(blocker, { session_id: 's', cwd: loose, hook_event_name: 'SessionStart' });
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout + r1.stderr, '');
  const home = homeOf('h4');
  const r2 = hook(home, 'not json {');
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout + r2.stderr, '');
  assert.equal(hook(home, { session_id: 's', cwd: loose, hook_event_name: 'PreToolUse' }).status, 0);
  assert.deepEqual(lines(home), []);
});

test('a line stays under 4 KB even with absurd paths, so appends never interleave', () => {
  const home = homeOf('h5');
  hook(home, { session_id: 's5', cwd: loose, transcript_path: 'x'.repeat(20000), hook_event_name: 'Stop' });
  const raw = fs.readFileSync(path.join(home, 'state', 'worklog.jsonl'), 'utf8');
  assert.equal(raw.split('\n').filter(Boolean).length, 1);
  assert.ok(Buffer.byteLength(raw) < LINE_MAX_BYTES, `line is ${Buffer.byteLength(raw)} bytes`);
});

test('the hook runs fast enough to sit on every session start', () => {
  const home = homeOf('h6');
  const r = hook(home, { session_id: 's6', cwd: repo, hook_event_name: 'SessionStart' });
  // The budget is the hook's own git timeouts; node start-up dominates the rest. Printed so a slow machine shows up.
  console.log(`# hook took ${Math.round(r.ms)} ms including node start-up`);
  assert.ok(r.ms < 2000, `${r.ms} ms`);
});

/* ---------- S2: djinn-desk work start | stop | done ---------- */
function work(home, argv, extra = {}, cwd = repo) {
  return spawnSync(process.execPath, [CLI, 'work', ...argv], { env: envFor(home, extra), cwd, encoding: 'utf8' });
}

test('work start and work done append task lines tagged with the session from CLAUDE_CODE_SESSION_ID', () => {
  const home = homeOf('w1');
  const sid = { CLAUDE_CODE_SESSION_ID: 'sess-w1', DESK_AGENT: 'api-worker' };
  const a = work(home, ['start', 'billing/rounding:S1', '--plan', 'billing/rounding', '--step', 'S1'], sid);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(a.stderr, '');
  assert.match(a.stdout, /work start billing\/rounding:S1/);
  const d = work(home, ['done', 'billing/rounding:S1', '--note', 'tests green'], sid);
  assert.equal(d.status, 0, d.stderr);
  assert.equal(d.stderr, '');
  const [s, e] = lines(home);
  assert.deepEqual([s.ev, s.task, s.plan, s.step, s.session, s.agent, s.repo, s.branch, s.user],
    ['task_start', 'billing/rounding:S1', 'billing/rounding', 'S1', 'sess-w1', 'api-worker', 'billing-api', 'feature-x', 'Test Person']);
  assert.deepEqual([e.ev, e.task, e.note, e.session], ['task_done', 'billing/rounding:S1', 'tests green', 'sess-w1']);
});

test('without a session id env var, the newest open session in this folder is used', () => {
  const home = homeOf('w2');
  hook(home, { session_id: 'old', cwd: repo, hook_event_name: 'SessionStart' });
  hook(home, { session_id: 'other-folder', cwd: loose, hook_event_name: 'SessionStart' });
  hook(home, { session_id: 'newer', cwd: repo, hook_event_name: 'SessionStart' });
  hook(home, { session_id: 'ended', cwd: repo, hook_event_name: 'SessionStart' });
  hook(home, { session_id: 'ended', cwd: repo, hook_event_name: 'SessionEnd' });
  assert.equal(work(home, ['start', 't1']).status, 0);
  assert.equal(lines(home).at(-1).session, 'newer');
});

test('no session at all still logs the task, with a warning that it will have no tokens', () => {
  const home = homeOf('w3');
  const r = work(home, ['start', 't1'], {}, loose);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /no session/i);
  assert.equal(lines(home)[0].session, null);
});

test('a second start while a task is open warns and closes nothing', () => {
  const home = homeOf('w4');
  const sid = { CLAUDE_CODE_SESSION_ID: 's4' };
  work(home, ['start', 'a'], sid);
  const again = work(home, ['start', 'a'], sid);
  assert.equal(again.status, 0);
  assert.match(again.stderr, /a is already open/);
  const other = work(home, ['start', 'b'], sid);
  assert.equal(other.status, 0);
  assert.match(other.stderr, /still open: a/);
  assert.deepEqual(lines(home).map((l) => `${l.ev} ${l.task}`), ['task_start a', 'task_start a', 'task_start b']);
});

test('done or stop for a task never started warns and writes nothing; done after stop is fine', () => {
  const home = homeOf('w5');
  const sid = { CLAUDE_CODE_SESSION_ID: 's5' };
  const d = work(home, ['done', 'ghost'], sid);
  assert.equal(d.status, 0);
  assert.match(d.stderr, /ghost was never started/);
  assert.match(work(home, ['stop', 'ghost'], sid).stderr, /ghost was never started/);
  assert.deepEqual(lines(home), []);
  work(home, ['start', 'p'], sid);
  assert.equal(work(home, ['stop', 'p'], sid).stderr, '');
  assert.match(work(home, ['stop', 'p'], sid).stderr, /p is not open/);
  assert.equal(work(home, ['done', 'p'], sid).stderr, '');
  assert.deepEqual(lines(home).map((l) => l.ev), ['task_start', 'task_stop', 'task_done']);
});

test('work with no task id prints usage and exits 2', () => {
  const r = work(homeOf('w6'), ['start']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: djinn-desk work/);
});

test('the approval mail lines name start and done with the plan id and step ids filled in', async () => {
  const { workMailLines } = await import('../desk/server/worklog.mjs');
  const text = workMailLines('billing/rounding', ['S1', 'S3']).join('\n');
  assert.match(text, /djinn-desk work start billing\/rounding:S1 --plan billing\/rounding --step S1/);
  assert.match(text, /djinn-desk work done billing\/rounding:S3/);
  assert.equal(workMailLines('billing/rounding', []).length, 0);
});

/* ---------- cases from the blind review ---------- */
test('a stale session in this folder is never picked; two live ones pick the newest and warn', () => {
  const home = homeOf('w7');
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  const old = new Date(Date.now() - 2 * 24 * 3600000).toISOString();
  fs.writeFileSync(path.join(home, 'state', 'worklog.jsonl'), JSON.stringify({ v: 1, ev: 'session_start', t: old, session: 'crashed-yesterday', cwd: repo }) + '\n');
  const lone = work(home, ['start', 'x']);
  assert.match(lone.stderr, /no session found/);
  assert.equal(lines(home).at(-1).session, null);
  hook(home, { session_id: 'live-1', cwd: repo, hook_event_name: 'SessionStart' });
  hook(home, { session_id: 'live-2', cwd: repo, hook_event_name: 'SessionStart' });
  const two = work(home, ['start', 'y']);
  assert.match(two.stderr, /2 open sessions in this folder; logged under the newest, live-2/);
  assert.equal(lines(home).at(-1).session, 'live-2');
});

test('a line cut to its bare event still fits, even with ids made of characters JSON escapes to 6 bytes', async () => {
  const { formatLine, WORKLOG } = await import('../desk/server/worklog.mjs');
  const nasty = '\u0001'.repeat(600);
  const line = formatLine({ ev: 'task_start', t: new Date(0).toISOString(), session: nasty, task: nasty, note: 'n', cwd: nasty, transcript: nasty });
  assert.ok(Buffer.byteLength(line) < WORKLOG.lineMaxBytes, `${Buffer.byteLength(line)} bytes`);
  assert.equal(JSON.parse(line).cut, true);
});
