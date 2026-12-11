#!/usr/bin/env node
/**
 * djinn-desk-server: start, open, stop, or check the Djinn Desk server.
 *
 * Model:  Claude Opus 5.5, 2026-11-21
 * Status: tested on Linux and WSL; Mac and native Windows untested
 *
 *   djinn-desk-server start [--port N] [--repo DIR]...   run in the foreground
 *   djinn-desk-server open  [--repo DIR] [--no-browser]   start in the background if needed, add DIR, open the page
 *   djinn-desk-server stop | status | url
 *   djinn-desk-server unwatch [DIR]                         stop watching DIR's repo (nothing on disk is deleted)
 *   djinn-desk work start|stop|done <task> [--plan ID] [--step S] [--note TEXT]   task markers in the work log
 *   djinn-desk reviewed <path>... [--note TEXT] | review-status [--json]          the human review ledger
 *   djinn-desk report [--since 7d|DATE] [--out FILE] [--publish] [--person NAME]  the team report (report/1)
 *   djinn-desk bay plan|run|briefs|history|mark-lane ...                                   the Test Bay (../bay/cli.mjs)
 *   djinn-desk card check|render|send FILE [--from MAILBOX]                              a decision card (../server/card-cli.mjs)
 *
 * @interacts  reads and removes DESK_HOME/state/server.json; spawns a detached server;
 *             work: reads and appends DESK_HOME/state/worklog.jsonl (../server/worklog.mjs);
 *             reviewed, review-status: run git and read or append <repo>/.djinn/reviews.jsonl (../server/reviews.mjs);
 *             report: reads the work log, transcripts and ledgers, writes a JSON and a CSV (../server/report.mjs);
 *             bay: plans and runs test batches, writes the bay ledger, run records and briefs (../bay/cli.mjs, loaded
 *             only for this command), with SIGINT, SIGTERM and SIGHUP handlers on process while it runs;
 *             card: reads FILE, and send writes one mail to the Desk's mailbox through deskmail (../server/card-cli.mjs);
 *             starts the platform browser opener; signals the server pid on stop.
 * @deps       node:child_process, node:fs, node:path, node:url, ../server/*.mjs, ../bay/cli.mjs (lazy),
 *             ../server/card-cli.mjs (lazy).
 * @complexity O(1) apart from the start wait, at most CONFIG_START.waitMs, and bay (see ../bay/cli.mjs).
 * @alloc      none of note.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readServerFile, serverFile, stateDir } from '../server/config.mjs';
import { workCommand } from '../server/worklog.mjs';
import { reviewCommand } from '../server/reviews.mjs';
import { reportCommand } from '../server/report.mjs';

const CONFIG_START = { waitMs: 8000, stepMs: 150, probeTimeoutMs: 1500 };
const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const cmd = args[0] || 'open';
const repos = [];
for (let i = 0; i < args.length; i++) if (args[i] === '--repo') repos.push(path.resolve(args[++i]));
const portArg = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : 0;

/**
 * True when the server in the server file answers with our token. It asks /api/health, a few bytes, never the
 * whole state (a 274 MB /api/state once took 4.8 s, so status said STOPPED and open said 'did not start' while the
 * server ran). The CLI and the server ship together; a server from before the route reads as stopped until restarted.
 */
async function alive(info) {
  if (!info) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${info.port}/api/health`, { headers: { 'X-Desk-Token': info.token }, signal: AbortSignal.timeout(CONFIG_START.probeTimeoutMs) });
    await r.body?.cancel();
    return r.ok;
  } catch { return false; }
}

function urlOf(info) { return `http://127.0.0.1:${info.port}/#token=${info.token}`; }

function openBrowser(url) {
  const isWsl = process.platform === 'linux' && fs.existsSync('/proc/version') && /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'));
  const [bin, a] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
    : process.platform === 'darwin' ? ['open', [url]]
      : isWsl ? ['cmd.exe', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : ['xdg-open', [url]];
  try { spawn(bin, a, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); return true; } catch { return false; }
}

async function addRepos(info) {
  for (const r of repos) {
    await fetch(`http://127.0.0.1:${info.port}/api/repos`, { method: 'POST', headers: { 'X-Desk-Token': info.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: r }) }).catch(() => {});
  }
}

async function main() {
  if (cmd === 'work') {
    const r = workCommand(args.slice(1), { env: process.env, cwd: process.cwd(), now: new Date().toISOString() });
    for (const l of r.out) console.log(l);
    for (const l of r.warn) console.error(`warning: ${l}`.replace('warning: usage', 'usage'));
    process.exit(r.code);
  }
  if (cmd === 'reviewed' || cmd === 'review-status') {
    const r = reviewCommand(cmd, args.slice(1), { cwd: process.cwd(), now: new Date().toISOString() });
    for (const l of r.out) console.log(l);
    for (const l of r.warn) console.error(l.startsWith('usage') ? l : `warning: ${l}`);
    process.exit(r.code);
  }
  if (cmd === 'report') {
    const r = await reportCommand(args.slice(1), { now: new Date().toISOString() });
    for (const l of r.out) console.log(l);
    for (const l of r.warn) console.error(l.startsWith('usage') ? l : `warning: ${l}`);
    process.exit(r.code);
  }
  if (cmd === 'bay') {
    const { bayCommand } = await import('../bay/cli.mjs');
    // process and process.exit turn on the SIGINT, SIGTERM and SIGHUP handlers that tear the runner down
    // and remove the temp checkouts once, then exit 128 plus the signal's number (P1 MEDIUM-7).
    const r = await bayCommand(args.slice(1), { cwd: process.cwd(), now: Date.now, log: (l) => console.log(l), signals: process, exit: (code) => process.exit(code) });
    for (const l of r.out) console.log(l);
    for (const l of r.warn) console.error(l.startsWith('usage') ? l : `warning: ${l}`);
    process.exit(r.code);
  }
  if (cmd === 'card') {
    const { cardCommand } = await import('../server/card-cli.mjs');
    const r = cardCommand(args.slice(1));
    for (const l of r.out) console.log(l);
    for (const l of r.warn) console.error(l);
    process.exit(r.code);
  }
  if (cmd === 'start') {
    const { runServer } = await import('../server/index.mjs');
    await runServer({ port: portArg, repos });
    return;
  }
  if (cmd === 'open' || cmd === 'url') {
    let info = readServerFile();
    if (!(await alive(info))) {
      const log = (await import('../server/config.mjs')).openServerLog(); // owner-only log (P2 MEDIUM-9); the server prints no token here
      const child = spawn(process.execPath, [path.join(here, 'djinn-desk.mjs'), 'start', ...(portArg ? ['--port', String(portArg)] : [])],
        { detached: true, stdio: ['ignore', log, log], windowsHide: true });
      child.unref();
      const until = Date.now() + CONFIG_START.waitMs;
      do { await new Promise((r) => setTimeout(r, CONFIG_START.stepMs)); info = readServerFile(); } while (!(await alive(info)) && Date.now() < until);
      if (!(await alive(info))) { console.error(`Djinn Desk did not start. See ${path.join(stateDir(), 'server.log')}`); process.exit(1); }
    }
    if (!repos.length && cmd === 'open') repos.push(process.cwd());
    await addRepos(info);
    const url = urlOf(info);
    console.log(`Djinn Desk: ${url}`);
    if (cmd === 'open' && !args.includes('--no-browser') && !openBrowser(url)) console.log('No browser opener found; open the link above.');
    return;
  }
  if (cmd === 'unwatch') {
    // Stop watching a repo (snappy S7). It asks the running server, which keeps repos.json and unwatched.json.
    const dir = path.resolve(args[1] && !args[1].startsWith('--') ? args[1] : process.cwd());
    const info = readServerFile();
    if (!(await alive(info))) { console.error('Djinn Desk is not running. Start it with djinn-desk open, then unwatch.'); process.exit(1); }
    const r = await fetch(`http://127.0.0.1:${info.port}/api/repos/remove`, { method: 'POST', headers: { 'X-Desk-Token': info.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: dir }) });
    if (!r.ok) { console.error(`Not a watched repo: ${dir}`); process.exit(1); }
    console.log(`Stopped watching the repo of ${dir}. Nothing on disk was deleted; djinn-desk open --repo ${dir} watches it again.`);
    return;
  }
  if (cmd === 'status') {
    const info = readServerFile();
    const ok = await alive(info);
    console.log(ok ? `RUNNING on 127.0.0.1:${info.port} (pid ${info.pid})` : 'STOPPED');
    process.exit(ok ? 0 : 1);
  }
  if (cmd === 'stop') {
    const info = readServerFile();
    if (!info) { console.log('STOPPED (no server file)'); return; }
    try { process.kill(info.pid, 'SIGTERM'); console.log(`stopped pid ${info.pid}`); } catch { console.log('STOPPED (process already gone)'); }
    try { fs.rmSync(serverFile()); } catch { /* the server removed it */ }
    return;
  }
  console.error('usage: djinn-desk-server start|open|url|status|stop [--repo DIR] [--port N] [--no-browser]\n       djinn-desk unwatch [DIR]\n       djinn-desk work start|stop|done <task-id> [--plan ID] [--step S] [--note TEXT]\n       djinn-desk reviewed <path>... [--note TEXT] | review-status [--json]\n       djinn-desk report [--since 7d|YYYY-MM-DD] [--out FILE] [--publish] [--person NAME]\n       djinn-desk bay plan|run|briefs|history|mark-lane (see djinn-desk bay)\n       djinn-desk card check|render|send FILE [--from MAILBOX]');
  process.exit(2);
}
main();
