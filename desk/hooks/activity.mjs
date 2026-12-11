#!/usr/bin/env node
/**
 * PostToolUse hook: tell the local Desk server which file this session just wrote.
 *
 * Model:  Claude Opus 5.5, 2026-11-21
 * Status: tested by feeding a payload on stdin and in a live Claude Code session on Linux
 *
 * Fails open: no server, a slow server, or a bad payload all end in exit 0 with no
 * output, so Claude is never blocked or slowed by more than CONFIG.timeoutMs.
 * The agent name comes from DESK_AGENT (set by session templates), else the mailbox
 * name in DESK_MAILBOX, else the server labels it by session id.
 *
 * @interacts  reads stdin and DESK_HOME/state/server.json; one POST to 127.0.0.1.
 * @deps       node 18+ (fetch, AbortSignal.timeout), node:fs, node:os, node:path.
 * @complexity O(payload size).
 * @alloc      the payload.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG = { timeoutMs: 300 };

async function main() {
  let raw = '';
  for await (const c of process.stdin) raw += c;
  const payload = JSON.parse(raw);
  const home = process.env.DJINN_DESK_HOME || path.join(os.homedir(), '.djinn-desk');
  const info = JSON.parse(fs.readFileSync(path.join(home, 'state', 'server.json'), 'utf8'));
  const agent = process.env.DESK_AGENT || process.env.DESK_MAILBOX;
  await fetch(`http://127.0.0.1:${info.port}/api/activity`, {
    method: 'POST',
    headers: { 'X-Desk-Token': info.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, desk_agent: agent || undefined, tool_response: undefined }),
    signal: AbortSignal.timeout(CONFIG.timeoutMs),
  });
}
main().catch(() => {}).finally(() => process.exit(0));
