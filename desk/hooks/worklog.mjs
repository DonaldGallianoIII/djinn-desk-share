#!/usr/bin/env node
/**
 * SessionStart, Stop and SessionEnd hook: append one work log line per event, straight to
 * DESK_HOME/state/worklog.jsonl, so the log fills whether or not the Desk is running.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed; tested by feeding payloads on stdin (tests/worklog.test.mjs) on Linux
 *
 * Fails open: a bad payload, an unwritable folder, or missing git all end in exit 0 with no
 * output, so Claude is never blocked. Stop fires after every reply, so a session killed
 * without SessionEnd still has a last seen time. Only named fields are written (see
 * desk/server/worklog.mjs); a payload's prompt or reply text never reaches the log.
 *
 * @interacts  reads stdin; appends DESK_HOME/state/worklog.jsonl; runs git twice on SessionStart.
 * @deps       node 18+, ../server/worklog.mjs.
 * @complexity O(payload size) plus at most two capped git calls (WORKLOG.gitTimeoutMs each).
 * @alloc      the payload and one line.
 */
import { appendLine, whoAndWhere } from '../server/worklog.mjs';

const EVENTS = { SessionStart: 'session_start', Stop: 'session_stop', SessionEnd: 'session_end' };

async function main() {
  let raw = '';
  for await (const c of process.stdin) raw += c;
  const p = JSON.parse(raw);
  const ev = EVENTS[p.hook_event_name];
  if (!ev || !p.session_id) return;
  const t = new Date().toISOString();
  const base = { ev, t, session: String(p.session_id) };
  if (ev === 'session_start') {
    appendLine({ ...base, ...whoAndWhere(p.cwd, process.env), transcript: p.transcript_path || null, source: p.source || null });
  } else if (ev === 'session_stop') {
    appendLine({ ...base, agent: process.env.DESK_AGENT || process.env.DESK_MAILBOX || null, cwd: p.cwd || null, transcript: p.transcript_path || null });
  } else {
    appendLine({ ...base, reason: p.reason || null });
  }
}
main().catch(() => {}).finally(() => process.exit(0));
