#!/usr/bin/env node
/**
 * Test Bay local runner: a slot queue of lock files, each slot under a memory cap.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-runners.test.mjs on Linux and WSL
 *
 * This file is also the runner the ssh and gcp-spot runners copy to the far machine, so it imports
 * Node built-ins only. As a command: `node local.mjs --manifest FILE` runs prepare and run from a
 * manifest `{ config, workRoot, bundles, setup, shards }` and prints `results <folder>` last.
 *
 * Slots are lock files `slot-<i>.lock` in one folder (config.slotDir), taken with an exclusive create,
 * so two batches on one machine share the same N slots instead of each taking N. A lock whose pid is
 * gone is stale and is taken over. A shard gets BAY_SLOT_DIR, a slot folder of its own under workRoot: a
 * runner started inside a shard (a test of the bay itself) defaults to it, not to the machine's folder.
 * Without that the nested runner waits for a slot its own parent holds and the batch deadlocks (found
 * dogfooding the bay on djinn-desk, 2026-11-28). The folder goes with workRoot. Each shard runs as `systemd-run --user --scope` with MemoryMax and
 * MemorySwapMax=0 where systemd-run works, and as a plain process elsewhere; the output says which.
 *
 * Each shard runs in its checkout with BAY_RESULTS, BAY_SHARD, BAY_WORKER, BAY_CHECKOUT (the checkout's
 * absolute path) and BAY_ADAPTERS (the Test Bay adapters folder on this machine: config.adaptersDir, by
 * default ../adapters next to this file; the ssh runner copies that folder beside this file's copy).
 *
 * A shard's command writes its JUnit XML and deps files into $BAY_RESULTS (a scratch folder). Only
 * files named like LOCAL.keep are copied into results/<shard>/, next to a trimmed log.txt and a
 * status.json, so the results folder never carries the repo or its data.
 *
 * Process trees: on POSIX each shard starts in a process group of its own (spawn `detached`), so a timeout
 * signals the whole group (`process.kill(-pid)`): the shard's sh, the adapter driver, and the `node --test`
 * or pytest it started. Signalling only the direct child left the driver's own child orphaned with no timer
 * (review pass 1, MEDIUM-8). When the direct child closes, any member of its group still alive gets SIGTERM,
 * then SIGKILL after killGraceMs, and the slot stays held until the group is gone (or reapMaxMs passes, which
 * the log says). A detached group no longer gets the terminal's Ctrl-C, so while shards run this runner
 * forwards SIGINT, SIGTERM and SIGHUP to every live group, and re-raises the signal on itself when no other
 * listener is there. On Windows the tree is killed with `taskkill /T /F` (untested there). A process that
 * starts its own session (setsid, or a detached spawn) leaves the group and is not reached.
 *
 * @interacts  spawns git (fetch a bundle into a checkout), sh, systemd-run, and on Windows taskkill; signals
 *             each shard's process group; adds SIGINT, SIGTERM and SIGHUP listeners while any shard is live and
 *             removes them when the last one is gone; creates and removes its own lock files in
 *             config.slotDir (else $BAY_SLOT_DIR, else the machine's folder in tmp); writes under workRoot
 *             (checkouts/, out/, results/, nested-slots/). teardown removes only the workRoot this runner
 *             made itself (never one passed in).
 * @deps       node:child_process, node:fs, node:os, node:path, node:url.
 * @complexity run: O(S) shards, at most `slots` at once; each lock attempt O(slots) (config, 1 to 64); each
 *             shard close adds at most reapMaxMs / reapPollMs group probes (100) when its group outlives it;
 *             estimateRun O(H + T log T): H history lines, T selected tests (thousands).
 * @alloc      one log tail per running shard, at most 2 * LOCAL.logTailBytes; the set of live shard pids (at
 *             most `slots`); the history maps in estimateRun.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LOCAL = {
  slots: 2,
  memoryMax: '3G',
  memoryCap: 'auto',               // 'auto' | 'systemd' | 'none'
  pollMs: 200,                     // wait between lock attempts when every slot is taken
  shardTimeoutMs: 30 * 60 * 1000,  // one shard is killed after this
  killGraceMs: 5000,               // SIGTERM, then SIGKILL after this
  reapPollMs: 100,                 // wait between probes of a shard's process group after its child closed
  reapMaxMs: 10 * 1000,            // stop waiting for a group past this (a stuck or unreaped process); logged
  forwardSignals: ['SIGINT', 'SIGTERM', 'SIGHUP'], // passed on to live shard groups while a run is going
  logTailBytes: 64 * 1024,         // the trimmed log keeps the last this many bytes
  capProbeTimeoutMs: 5000,
  gitTimeoutMs: 120 * 1000,
  slotDirEnv: 'BAY_SLOT_DIR',     // set for every shard; a runner with no slotDir in config uses it
  nestedSlotsDir: 'nested-slots', // under workRoot, one folder per shard; it goes with workRoot
  keep: [/^junit[\w.-]*\.xml$/i, /^deps-[\w.-]+\.json$/],
  unknownTestMs: 1000,             // a test with no history and no group median
  startupMinutes: 0,
  adaptersDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'adapters'),
  centsPerDollar: 100,
  msPerMinute: 60 * 1000,
  minutesPerHour: 60,
};

const lockName = (i) => `slot-${i}.lock`;
const iso = (ms) => new Date(ms).toISOString();
const round2 = (x) => Math.round(x * LOCAL.centsPerDollar) / LOCAL.centsPerDollar;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Minutes and dollars for a selection. history: ledger lines `[{ test, group, duration_ms }]` (later lines
 * win), or a map `{ test: duration_ms }`. A test with no history counts at its group's median, then the
 * overall median, then LOCAL.unknownTestMs. Items with `run === false` are skipped tests and cost nothing.
 * @returns { minutes, dollars, tests, slots, unknown, startup_minutes, hourly_rate, rate_source }
 */
export function estimateRun(selection, history, { slots = LOCAL.slots, startupMinutes = LOCAL.startupMinutes, hourlyRate = 0 } = {}) {
  const last = new Map();
  const groupOf = new Map();
  if (Array.isArray(history)) {
    for (const h of history) {
      if (!h || typeof h.duration_ms !== 'number') continue;
      last.set(h.test, h.duration_ms);
      if (h.group) groupOf.set(h.test, h.group);
    }
  } else if (history) {
    for (const [t, ms] of history instanceof Map ? history : Object.entries(history)) if (typeof ms === 'number') last.set(t, ms);
  }
  const byGroup = new Map();
  for (const [t, ms] of last) {
    const g = groupOf.get(t);
    if (!g) continue;
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g).push(ms);
  }
  const overall = median([...last.values()]);
  const picked = (selection || []).filter((s) => s && s.run !== false);
  let total = 0;
  let unknown = 0;
  for (const s of picked) {
    if (last.has(s.test)) { total += last.get(s.test); continue; }
    unknown++;
    total += median(byGroup.get(s.group) || []) ?? overall ?? LOCAL.unknownTestMs;
  }
  const n = Math.max(1, Number(slots) || 1);
  const minutes = total / n / LOCAL.msPerMinute + startupMinutes;
  return {
    minutes: round2(minutes),
    dollars: round2(hourlyRate ? (minutes / LOCAL.minutesPerHour) * hourlyRate : 0),
    tests: picked.length, slots: n, unknown, startup_minutes: startupMinutes,
    hourly_rate: hourlyRate || 0, rate_source: hourlyRate ? 'config, not live' : 'none',
  };
}

/** Which memory cap works here: { mode: 'systemd' | 'none', note } in plain words. */
export function probeMemoryCap(want = LOCAL.memoryCap) {
  if (want === 'none') return { mode: 'none', note: 'memory cap: off by config, shards run as plain processes' };
  const r = process.platform === 'linux'
    ? spawnSync('systemd-run', ['--user', '--scope', '-q', 'true'], { timeout: LOCAL.capProbeTimeoutMs, stdio: 'ignore' })
    : { status: 1 };
  if (r.status === 0) return { mode: 'systemd', note: 'memory cap: systemd-run --user --scope per shard' };
  if (want === 'systemd') throw new Error('memory cap: config asks for systemd-run, and systemd-run --user --scope does not work on this machine');
  return { mode: 'none', note: 'memory cap: none, systemd-run is not available here, shards run as plain processes' };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const POSIX_GROUPS = process.platform !== 'win32';
const FORWARDER = Symbol('bay-signal-forwarder'); // marks this module's signal listeners

/** True while any process is left in the process group led by pid (POSIX). */
function groupAlive(pid) {
  if (!POSIX_GROUPS || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * Signal a shard's whole process tree. POSIX: the process group led by pid. Windows: taskkill /T /F on the
 * tree under pid, which has no soft signal, so every signal there is a hard kill.
 */
function signalTree(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (!POSIX_GROUPS) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: LOCAL.capProbeTimeoutMs });
    return;
  }
  try { process.kill(-pid, signal); } catch { /* the group is already gone */ }
}

/** Wait until the group led by pid is gone, polling every reapPollMs, for at most ms. True when gone. */
async function groupGone(pid, ms, pollMs) {
  for (let waited = 0; groupAlive(pid); waited += pollMs) {
    if (waited >= ms) return false;
    await sleep(pollMs);
  }
  return true;
}

/** Take one free slot lock, or null. A lock left by a dead pid is taken over. */
function tryLock(slotDir, slots, shardId) {
  for (let i = 0; i < slots; i++) {
    const p = path.join(slotDir, lockName(i));
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(p, 'wx');
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, shard: shardId }));
        fs.closeSync(fd);
        return { slot: i, file: p };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let holder = null;
        try { holder = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* being written, or just released */ }
        if (holder && !pidAlive(holder.pid)) { try { fs.unlinkSync(p); } catch { /* someone else took it over */ } continue; }
        break;
      }
    }
  }
  return null;
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: LOCAL.gitTimeoutMs });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || '').trim()}`);
  return r.stdout.trim();
}

function tailPush(buf, chunk) {
  const next = Buffer.concat([buf, chunk]);
  return next.length > 2 * LOCAL.logTailBytes ? next.subarray(next.length - LOCAL.logTailBytes) : next;
}

/**
 * The local runner. config: { slots, memoryMax, memoryCap, slotDir, workRoot, shardTimeoutMs, startupMinutes,
 * adaptersDir }.
 * opts: { now: () => ms (the clock, injected), log: (line) => void }.
 */
export function createLocalRunner(config = {}, opts = {}) {
  const cfg = { ...LOCAL, ...config };
  const now = opts.now || Date.now;
  const log = opts.log || ((l) => process.stdout.write(`${l}\n`));
  const slots = Math.max(1, Number(cfg.slots) || LOCAL.slots);
  const ownRoot = !cfg.workRoot;
  const workRoot = cfg.workRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'djinn-bay-'));
  const slotDir = cfg.slotDir || process.env[LOCAL.slotDirEnv] || path.join(os.tmpdir(), 'djinn-bay-slots');
  const resultsDir = path.join(workRoot, 'results');
  const adaptersDir = path.resolve(cfg.adaptersDir);
  const checkouts = new Map();
  let cap = null;
  let started = null;
  let stopped = null;
  let setupCmd = null;
  const live = new Set();      // pids of shard group leaders now running
  let forwarder = null;        // the signal listener, present only while live is not empty

  /**
   * Pass a signal the runner got on to every live shard group. When no listener but runner forwarders is
   * there, the signal would have ended the process: each forwarder unhooks, and the last one re-raises it.
   */
  function onSignal(signal) {
    for (const pid of live) signalTree(pid, signal);
    const listeners = process.listeners(signal);
    if (listeners.some((l) => !l[FORWARDER])) return;
    unhookSignals();
    if (!process.listeners(signal).length) process.kill(process.pid, signal);
  }
  function hookSignals() {
    if (forwarder || !POSIX_GROUPS) return;
    forwarder = (signal) => onSignal(signal);
    forwarder[FORWARDER] = true;
    for (const sig of LOCAL.forwardSignals) process.on(sig, forwarder);
  }
  function unhookSignals() {
    if (!forwarder) return;
    for (const sig of LOCAL.forwardSignals) process.removeListener(sig, forwarder);
    forwarder = null;
  }

  function capInfo() { if (!cap) { cap = probeMemoryCap(cfg.memoryCap); log(cap.note); } return cap; }

  function argvFor(command) {
    if (capInfo().mode === 'systemd') {
      return ['systemd-run', ['--user', '--scope', '-q', '-p', `MemoryMax=${cfg.memoryMax}`, '-p', 'MemorySwapMax=0', '--', 'sh', '-c', command]];
    }
    return process.platform === 'win32' ? ['cmd', ['/d', '/s', '/c', command]] : ['sh', ['-c', command]];
  }

  /**
   * After the direct child closed: SIGTERM what is left of its group, SIGKILL after killGraceMs, and wait
   * until the group is gone, at most reapMaxMs in all. Returns a note for the log, or ''.
   */
  async function reap(pid) {
    if (!groupAlive(pid)) return '';
    signalTree(pid, 'SIGTERM');
    if (await groupGone(pid, cfg.killGraceMs, cfg.reapPollMs)) return '\n[bay] stopped processes the shard left running\n';
    signalTree(pid, 'SIGKILL');
    if (await groupGone(pid, Math.max(0, cfg.reapMaxMs - cfg.killGraceMs), cfg.reapPollMs)) return '\n[bay] killed processes the shard left running\n';
    return `\n[bay] processes of this shard were still there ${cfg.reapMaxMs} ms after SIGKILL; slot released anyway\n`;
  }

  /**
   * Spawn one command in cwd in a process group of its own (POSIX); resolves { exit, signal, tail, timedOut }
   * once the child closed and its whole group is gone, so the caller's slot is held until then.
   */
  function exec(command, cwd, env) {
    const [bin, args] = argvFor(command);
    return new Promise((resolve) => {
      let tail = Buffer.alloc(0);
      let timedOut = false;
      let killTimer = null;
      const child = spawn(bin, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: POSIX_GROUPS });
      const pid = child.pid;
      if (pid) { live.add(pid); hookSignals(); }
      const onData = (c) => { tail = tailPush(tail, c); };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const timer = setTimeout(() => {
        timedOut = true;
        signalTree(pid, 'SIGTERM');
        killTimer = setTimeout(() => signalTree(pid, 'SIGKILL'), cfg.killGraceMs);
        killTimer.unref();
      }, cfg.shardTimeoutMs);
      child.on('error', (e) => { onData(Buffer.from(`\n[bay] could not start: ${e.message}\n`)); });
      child.on('close', async (exit, signal) => {
        clearTimeout(timer);
        const note = pid ? await reap(pid) : '';
        clearTimeout(killTimer);
        if (note) onData(Buffer.from(note));
        live.delete(pid);
        if (!live.size) unhookSignals();
        resolve({ exit, signal, tail, timedOut });
      });
    });
  }

  function trimmed(tail) {
    if (tail.length <= LOCAL.logTailBytes) return tail.toString('utf8');
    return `[bay] log trimmed to the last ${LOCAL.logTailBytes} bytes\n${tail.subarray(tail.length - LOCAL.logTailBytes).toString('utf8')}`;
  }

  async function withSlot(shardId, fn) {
    fs.mkdirSync(slotDir, { recursive: true });
    let lock = null;
    while (!(lock = tryLock(slotDir, slots, shardId))) await sleep(cfg.pollMs);
    try { return await fn(lock.slot); } finally { try { fs.unlinkSync(lock.file); } catch { /* already released */ } }
  }

  return {
    name: 'local',
    workRoot,
    resultsDir,
    slotDir,

    /**
     * bundles: [{ id, file, ref }] (a git bundle and the ref to test) or [{ id, dir }] (an existing checkout).
     * setup: a shell command run once in each new checkout, or null.
     */
    async prepare(bundles, setup = null) {
      started = started ?? now();
      setupCmd = setup || null;
      capInfo();
      fs.mkdirSync(path.join(workRoot, 'checkouts'), { recursive: true });
      for (const b of bundles || []) {
        if (!b || !b.id) throw new Error('bundle needs an id');
        if (b.dir) { checkouts.set(b.id, path.resolve(b.dir)); continue; }
        if (!b.file || !b.ref) throw new Error(`bundle ${b.id}: needs file and ref, or dir`);
        const dir = path.join(workRoot, 'checkouts', b.id);
        fs.mkdirSync(dir, { recursive: true });
        git(dir, ['init', '-q']);
        git(dir, ['fetch', '-q', path.resolve(b.file), b.ref]);
        git(dir, ['checkout', '-q', '--detach', 'FETCH_HEAD']);
        checkouts.set(b.id, dir);
        if (setupCmd) {
          const r = await withSlot(`setup-${b.id}`, () => exec(setupCmd, dir, {}));
          if (r.exit !== 0) throw new Error(`setup failed in ${b.id} (exit ${r.exit}):\n${trimmed(r.tail)}`);
        }
      }
      log(`local: ${checkouts.size} checkout(s) ready, ${slots} slot(s)`);
    },

    /**
     * shards: [{ id, bundle, command, env? }]. Runs them on the slot queue. A failing shard is a result,
     * not an error. Returns the results folder.
     */
    async run(shards) {
      started = started ?? now();
      fs.mkdirSync(resultsDir, { recursive: true });
      const queue = [...(shards || [])];
      const { mode, note } = capInfo();
      const ran = [];
      async function worker() {
        for (let s = queue.shift(); s; s = queue.shift()) {
          const cwd = checkouts.get(s.bundle);
          if (!cwd) throw new Error(`shard ${s.id}: unknown bundle ${s.bundle}`);
          const scratch = path.join(workRoot, 'out', s.id);
          const keepDir = path.join(resultsDir, s.id);
          fs.mkdirSync(scratch, { recursive: true });
          fs.mkdirSync(keepDir, { recursive: true });
          const nested = path.join(workRoot, LOCAL.nestedSlotsDir, s.id);
          const t0 = now();
          const r = await withSlot(s.id, async (slot) => ({ slot, ...(await exec(s.command, cwd, { ...s.env, BAY_RESULTS: scratch, BAY_SHARD: s.id, BAY_WORKER: s.id, BAY_CHECKOUT: cwd, BAY_ADAPTERS: adaptersDir, [LOCAL.slotDirEnv]: nested })) }));
          const t1 = now();
          for (const f of fs.readdirSync(scratch)) {
            if (LOCAL.keep.some((rx) => rx.test(f)) && fs.statSync(path.join(scratch, f)).isFile()) fs.copyFileSync(path.join(scratch, f), path.join(keepDir, f));
          }
          fs.writeFileSync(path.join(keepDir, 'log.txt'), trimmed(r.tail));
          const status = { shard: s.id, bundle: s.bundle, exit: r.exit, signal: r.signal, timed_out: r.timedOut, slot: r.slot, started_at: iso(t0), duration_ms: t1 - t0, cap: mode };
          fs.writeFileSync(path.join(keepDir, 'status.json'), `${JSON.stringify(status, null, 2)}\n`);
          ran.push(status);
        }
      }
      await Promise.all(Array.from({ length: Math.min(slots, queue.length) }, worker));
      fs.writeFileSync(path.join(resultsDir, 'run.json'), `${JSON.stringify({ runner: 'local', host: 'local', slots, cap: mode, cap_note: note, shards: ran.length }, null, 2)}\n`);
      stopped = now();
      log(`local: ${ran.length} shard(s) done, ${ran.filter((x) => x.exit !== 0).length} with a non-zero exit`);
      return resultsDir;
    },

    /** The results are already here. */
    async fetch() { return resultsDir; },

    /** Removes the work folder only when this runner made it; a folder passed in config is left alone. */
    async teardown() {
      stopped = stopped ?? now();
      if (ownRoot) fs.rmSync(workRoot, { recursive: true, force: true });
    },

    estimate(selection, history) {
      return estimateRun(selection, history, { slots, startupMinutes: cfg.startupMinutes, hourlyRate: 0 });
    },

    /** The run record's runner fields. */
    record() {
      return { runner: 'local', cap: cap ? cap.mode : null, slots, started_at: started && iso(started), stopped_at: stopped && iso(stopped), dollars: 0 };
    },
  };
}

/** `node local.mjs --manifest FILE`: the far side of the ssh runner. */
async function main(argv) {
  const i = argv.indexOf('--manifest');
  if (i < 0 || !argv[i + 1]) { process.stderr.write('usage: node local.mjs --manifest FILE\n'); return 2; }
  const m = JSON.parse(fs.readFileSync(argv[i + 1], 'utf8'));
  const base = path.dirname(path.resolve(argv[i + 1]));
  const workRoot = path.resolve(base, m.workRoot || '.');
  const bundles = (m.bundles || []).map((b) => (b.file ? { ...b, file: path.resolve(base, b.file) } : b));
  const config = { ...m.config, workRoot };
  if (config.adaptersDir) config.adaptersDir = path.resolve(base, config.adaptersDir);
  const r = createLocalRunner(config);
  await r.prepare(bundles, m.setup || null);
  const out = await r.run(m.shards || []);
  process.stdout.write(`results ${path.relative(workRoot, out)}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
}
