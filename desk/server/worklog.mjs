/**
 * The work log: one JSON line per session event (start, stop, end) and per task marker
 * (start, stop, done), in DESK_HOME/state/worklog.jsonl. This module is the one home of
 * the line format; the session hook and `djinn-desk work` write through it.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed; tested by tests/worklog.test.mjs on Linux
 *
 * Line format (v 1). Every line: v, ev, t (ISO time), session.
 *   session_start  + agent, user, host, cwd, repo, branch, transcript, source
 *   session_stop   + agent, cwd, transcript       (one per finished reply: the last seen time)
 *   session_end    + reason
 *   task_start | task_stop | task_done  + task, plan, step, note, agent, user, host, cwd, repo, branch
 * Fields are picked by name, never copied from a hook payload, so no prompt or reply text gets in.
 * A line is kept under CONFIG.lineMaxBytes so one appendFileSync is one write and lines never interleave.
 *
 * @interacts  reads and appends DESK_HOME/state/worklog.jsonl (via config.mjs); runs git in the session's folder.
 * @deps       node:child_process, node:fs, node:os, node:path, ./config.mjs.
 * @complexity gitFacts runs 2 git commands, each capped at WORKLOG.gitTimeoutMs; appendLine O(line);
 *             readLog and workCommand O(L), L log lines (a busy person writes a few hundred a day, mostly
 *             session_stop; a year is under 100k lines, about 20 MB).
 * @alloc      readLog holds every entry for the call; nothing retained between calls.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, worklogFile } from './config.mjs';

export const WORKLOG = {
  version: 1,
  lineMaxBytes: 4000,    // under the 4 KB a single append is written in one piece
  fieldMaxChars: 600,    // a path longer than this is cut; the line must stay whole
  noteMaxChars: 400,
  cutIdMaxChars: 200,    // ids kept on a line cut to its bare event (a JSON escape is at most 6 bytes a character)
  gitTimeoutMs: 120,     // two git calls, so a hook spends at most about a quarter second on git
  sessionEvents: ['session_start', 'session_stop', 'session_end'],
  taskEvents: ['task_start', 'task_stop', 'task_done'],
};

function git(cwd, args) {
  const r = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', timeout: WORKLOG.gitTimeoutMs, windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : '';
}

/**
 * Repo name, branch and git user name for a folder. Any of them null when git is missing, slow, or the folder
 * is not in a repo. The repo name is the main worktree's folder name, so every worktree of a repo shares it.
 */
export function gitFacts(cwd) {
  const out = { repo: null, branch: null, user: null };
  if (!cwd) return out;
  const rev = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--abbrev-ref', 'HEAD']);
  if (rev) {
    const [common, branch] = rev.split('\n');
    const base = path.basename(common);
    out.repo = base === '.git' ? path.basename(path.dirname(common)) : base.replace(/\.git$/, '');
    out.branch = branch && branch !== 'HEAD' ? branch : null;
  }
  out.user = git(cwd, ['config', 'user.name']) || null;
  return out;
}

/** Who and where, the same for hook and CLI lines: agent from DESK_AGENT, else DESK_MAILBOX. */
export function whoAndWhere(cwd, env) {
  return { agent: env.DESK_AGENT || env.DESK_MAILBOX || null, host: os.hostname(), cwd: cwd || null, ...gitFacts(cwd) };
}

function cap(v, n) { return typeof v === 'string' && v.length > n ? v.slice(0, n) : v; }

/** One line, shortened field by field until it fits; a line still too long keeps only its event, time and capped ids. */
export function formatLine(entry) {
  const e = { v: WORKLOG.version, ...entry };
  if (e.note) e.note = cap(String(e.note), WORKLOG.noteMaxChars);
  for (const k of Object.keys(e)) e[k] = cap(e[k], WORKLOG.fieldMaxChars);
  let s = JSON.stringify(e);
  if (Buffer.byteLength(s) > WORKLOG.lineMaxBytes) {
    const { v, ev, t } = e;
    s = JSON.stringify({ v, ev, t, session: cap(e.session, WORKLOG.cutIdMaxChars), task: cap(e.task, WORKLOG.cutIdMaxChars), cut: true });
  }
  return s + '\n';
}

/** Append one entry to the work log (or to `file`). Creates DESK_HOME/state if needed. */
export function appendLine(entry, file = worklogFile()) {
  fs.appendFileSync(file, formatLine(entry));
}

/** Every entry in the log, oldest first. A torn or foreign line is skipped, never fatal. */
export function readLog(file = worklogFile()) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of raw.split('\n')) {
    if (!l) continue;
    try { const e = JSON.parse(l); if (e && e.ev && e.t) out.push(e); } catch { /* torn line */ }
  }
  return out;
}

/* ---------- task markers: djinn-desk work start | stop | done ---------- */

const MS_PER_HOUR = 3600000;
const WORK_USAGE = 'usage: djinn-desk work start|stop|done <task-id> [--plan PLAN_ID] [--step STEP_ID] [--note TEXT]';
const WORK_EVENTS = { start: 'task_start', stop: 'task_stop', done: 'task_done' };

/** The id a task gets from a plan step: `<plan_id>:<step id>`, the form the approval mail hands out. */
export function stepTaskId(planId, stepId) { return `${planId}:${stepId}`; }

/** The task's last event in the log, or null if it was never started. */
function lastTaskEvent(entries, task) {
  let last = null;
  for (const e of entries) if (e.task === task && WORKLOG.taskEvents.includes(e.ev)) last = e;
  return last;
}

/**
 * The session a `work` command belongs to: CLAUDE_CODE_SESSION_ID (set by Claude Code in its shells), then
 * CLAUDE_SESSION_ID, then the newest session started in this folder (or a folder above it) that has not ended and
 * was seen within CONFIG.sessionStaleHours of `nowMs`. Returns { session, others }: others counts the other
 * candidates, so the caller can warn that the pick was a guess.
 */
export function sessionFor(entries, cwd, env, nowMs) {
  const fromEnv = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID;
  if (fromEnv) return { session: fromEnv, others: 0 };
  const staleMs = CONFIG.sessionStaleHours * MS_PER_HOUR;
  const seen = new Map();
  const ended = new Set();
  for (const e of entries) {
    if (!e.session) continue;
    seen.set(e.session, e.t > (seen.get(e.session) || '') ? e.t : seen.get(e.session));
    if (e.ev === 'session_end') ended.add(e.session);
    else if (e.ev === 'session_start') ended.delete(e.session); // a resumed session is open again
  }
  const here = path.resolve(cwd);
  const found = new Map();
  for (const e of entries) {
    if (e.ev !== 'session_start' || !e.cwd || ended.has(e.session)) continue;
    if (nowMs - Date.parse(seen.get(e.session)) > staleMs) continue;
    const there = path.resolve(e.cwd);
    if (here !== there && !here.startsWith(there + path.sep)) continue;
    if (!found.has(e.session) || e.t > found.get(e.session)) found.set(e.session, e.t);
  }
  let best = null;
  for (const [id, t] of found) if (!best || t >= best.t) best = { id, t };
  return { session: best ? best.id : null, others: Math.max(0, found.size - 1) };
}

/**
 * Run `djinn-desk work ...`. Returns { code, out, warn } for the CLI to print; never throws on a log problem it can
 * report. Warnings never block: a worker that runs a marker twice or out of order still gets on with the work.
 * `now` is the ISO time of the call, passed in so the logic reads no clock.
 */
export function workCommand(argv, { env, cwd, now, file = worklogFile() }) {
  const [verb, task] = argv;
  const flag = (name) => { const i = argv.indexOf(name); return i > 0 && i + 1 < argv.length ? argv[i + 1] : null; };
  if (!WORK_EVENTS[verb] || !task || task.startsWith('--')) return { code: 2, out: [], warn: [WORK_USAGE] };
  const entries = readLog(file);
  const warn = [];
  const last = lastTaskEvent(entries, task);
  if (verb !== 'start' && !last) return { code: 0, out: [], warn: [`${task} was never started; nothing logged. Run: djinn-desk work start ${task}`] };
  if (verb === 'stop' && last.ev !== 'task_start') return { code: 0, out: [], warn: [`${task} is not open (last: ${last.ev.replace('task_', '')}); nothing logged`] };
  const { session, others } = sessionFor(entries, cwd, env, Date.parse(now));
  if (others) warn.push(`${others + 1} open sessions in this folder; logged under the newest, ${session.slice(0, 8)}. Run from the session itself (Claude Code sets CLAUDE_CODE_SESSION_ID) to be sure`);
  if (!session) warn.push('no session found (no CLAUDE_CODE_SESSION_ID and no open session in this folder); the task is logged without one and will show no tokens');
  if (verb === 'start') {
    if (last && last.ev === 'task_start') warn.push(`${task} is already open since ${last.t}; logged the start again, nothing closed`);
    const open = new Set();
    for (const e of entries) {
      if (!WORKLOG.taskEvents.includes(e.ev) || e.task === task || e.session !== session) continue;
      if (e.ev === 'task_start') open.add(e.task); else open.delete(e.task);
    }
    if (session && open.size) warn.push(`still open: ${[...open].join(', ')} (starting ${task} closes nothing; run work done or work stop for it)`);
  }
  const entry = { ev: WORK_EVENTS[verb], t: now, session, task, plan: flag('--plan'), step: flag('--step'), note: flag('--note'), ...whoAndWhere(cwd, env) };
  appendLine(entry, file);
  return { code: 0, out: [`work ${verb} ${task}${session ? ` (session ${session.slice(0, 8)})` : ''} logged`], warn };
}

/** The approval mail's work log lines: one start and done pair per approved step, ids filled in. */
export function workMailLines(planId, stepIds) {
  if (!stepIds.length) return [];
  return [
    'Work log: run the start line before a step\'s first edit and the done line when you report it done.',
    ...stepIds.map((s) => `  djinn-desk work start ${stepTaskId(planId, s)} --plan ${planId} --step ${s}   then   djinn-desk work done ${stepTaskId(planId, s)}`),
  ];
}
