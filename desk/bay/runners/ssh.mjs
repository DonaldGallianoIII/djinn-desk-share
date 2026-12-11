/**
 * Test Bay ssh runner: git bundles up, the local slot queue runs there, the results folder comes back.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-runners.test.mjs through a loopback transport, and against
 *         localhost when an ssh key and an ssh server are there (skipped with a reason otherwise)
 *
 * The far machine needs git, node and tar (and python with pytest and coverage for pytest groups).
 * Everything goes in one folder in the remote login's home, `bay-<run id>` (config.remoteDir overrides
 * it, and must still start with `bay-`): local.mjs, adapters/ (the shard drivers the shard commands name
 * through $BAY_ADAPTERS), a manifest, bundles/, then the checkouts and results the slot queue makes. fetch pulls `results/`
 * only, as one tar stream, never the checkouts. teardown removes that one folder.
 *
 * Every command is an argv array handed to opts.exec, so a dry run (gcp-spot) prints the same
 * commands a real run would send.
 *
 * @interacts  runs ssh, scp and tar through opts.exec (default: real processes, spawned without blocking, so
 *             a signal handler can run teardown mid call); writes a manifest in a
 *             local temp folder and the fetched results under opts.localRoot; on the far machine,
 *             creates and removes ~/bay-<run id>.
 * @deps       node:child_process, node:fs, node:os, node:path, node:url, ./local.mjs.
 * @complexity prepare: 2 + A + B commands (A adapter files, 3; B bundles); run and fetch: a fixed 3 to 4 commands; transfer
 *             is bundle size up and results size back (a few MB).
 * @alloc      the fetched tar stream in memory, at most SSH.maxResultsBytes.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateRun, LOCAL } from './local.mjs';

export const SSH = {
  slots: LOCAL.slots,
  node: 'node',
  connectTimeoutS: 15,
  commandTimeoutMs: 4 * 60 * 60 * 1000,   // above the spot box's own hard stop
  maxResultsBytes: 256 * 1024 * 1024,
  remotePrefix: 'bay-',
  startupMinutes: 0,
  localRunner: path.join(path.dirname(fileURLToPath(import.meta.url)), 'local.mjs'),
  adaptersDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'adapters'),
  adapterFiles: ['node-bay.mjs', 'node-shard.mjs', 'pytest_bay.py'],   // what the shard commands run on the far side
  remoteAdapters: 'adapters',
};

const SAFE_REMOTE = /^bay-[A-Za-z0-9._-]+$/;

/** Quote one word for a POSIX shell. */
export function shq(s) {
  const v = String(s);
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`;
}

/** One printable line for an argv. */
export function showArgv(argv) { return argv.map(shq).join(' '); }

/**
 * The default exec: run argv for real, without blocking the event loop, so a SIGINT, SIGTERM or SIGHUP
 * handler in `bay run` can tear down while an ssh or gcloud call is in flight (P1 MEDIUM-7: this was
 * spawnSync, and no handler could run until the call returned, up to SSH.commandTimeoutMs later).
 * opts: { input (Buffer), timeoutMs, live (a Set that holds the child while it runs, so teardown can stop
 * it) }. Resolves { status, stdout (Buffer), stderr }; status is null when the child was killed, timed out,
 * or wrote more than SSH.maxResultsBytes.
 *
 * @interacts  spawns argv[0]. Writes opts.input to its stdin.
 * @complexity O(B), B bytes of output.
 * @alloc      the output chunks, at most SSH.maxResultsBytes.
 */
export function realExec(argv, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    opts.live?.add(child);
    const out = [];
    let size = 0;
    let over = false;
    let err = '';
    child.stdout.on('data', (c) => {
      size += c.length;
      if (size > SSH.maxResultsBytes) { over = true; child.kill('SIGTERM'); } else out.push(c);
    });
    child.stderr.on('data', (c) => { err += c; });
    let settled = false;
    const timer = setTimeout(() => child.kill('SIGTERM'), opts.timeoutMs || SSH.commandTimeoutMs);
    const done = (status, why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.live?.delete(child);
      resolve({ status, stdout: Buffer.concat(out), stderr: [err, why].filter(Boolean).join('\n') });
    };
    child.stdin.on('error', () => { /* the child closed its stdin early; its exit status says why */ });
    child.on('error', (e) => done(null, e.message));   // could not start (not on PATH), or could not be killed
    child.on('close', (code, signal) => {
      if (over) done(null, `output over ${SSH.maxResultsBytes} bytes`);
      else done(code, signal ? `killed by ${signal}` : '');
    });
    child.stdin.end(opts.input || undefined);
  });
}

/**
 * The ssh runner. config: { host, slots, memoryMax, memoryCap, remoteDir, node, sshArgs, startupMinutes }.
 * opts: { exec (sync or async; awaited), log, now, runId, localRoot }.
 */
export function createSshRunner(config = {}, opts = {}) {
  const cfg = { ...SSH, ...config };
  if (!cfg.host) throw new Error('ssh runner: config.host is missing');
  const live = new Set();   // ssh and scp children of the default exec still running; teardown stops them
  const exec = opts.exec || ((argv, o) => realExec(argv, { ...o, live }));
  const log = opts.log || ((l) => process.stdout.write(`${l}\n`));
  const now = opts.now || Date.now;
  const runId = String(opts.runId || now());
  const remote = cfg.remoteDir || `${SSH.remotePrefix}${runId}`;
  if (!SAFE_REMOTE.test(remote)) throw new Error(`ssh runner: remote folder must look like bay-<id>, got ${remote}`);
  const localRoot = opts.localRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'djinn-bay-ssh-'));
  const sshBase = ['ssh', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${cfg.connectTimeoutS}`, ...(cfg.sshArgs || [])];
  const scpBase = ['scp', '-q', '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${cfg.connectTimeoutS}`, ...(cfg.sshArgs || [])];
  let bundles = [];
  let setup = null;
  let started = null;
  let stopped = null;
  let prepared = false;

  async function must(argv, what, o) {
    const r = await exec(argv, o);
    if (r.status !== 0) throw new Error(`ssh runner: ${what} failed on ${cfg.host} (exit ${r.status}): ${String(r.stderr).trim()}`);
    return r;
  }
  const onHost = (cmd) => [...sshBase, cfg.host, cmd];
  const upload = (src, dst) => [...scpBase, src, `${cfg.host}:${remote}/${dst}`];

  return {
    name: 'ssh',
    host: cfg.host,
    remoteDir: remote,
    localRoot,

    /** bundles: [{ id, file, ref }] (git bundles only: the far side has no copy of your worktree). */
    async prepare(list, setupCmd = null) {
      started = started ?? now();
      bundles = (list || []).map((b) => {
        if (!b?.id || !b.file || !b.ref) throw new Error(`ssh runner: bundle ${b?.id || '?'} needs id, file and ref (a git bundle)`);
        return b;
      });
      setup = setupCmd || null;
      await must(onHost(`mkdir -p ${shq(`${remote}/bundles`)} ${shq(`${remote}/${SSH.remoteAdapters}`)}`), 'make the remote folder');
      await must(upload(cfg.localRunner, 'local.mjs'), 'send the slot runner');
      for (const f of SSH.adapterFiles) await must(upload(path.join(cfg.adaptersDir, f), `${SSH.remoteAdapters}/${f}`), `send the adapter ${f}`);
      for (const b of bundles) await must(upload(b.file, `bundles/${b.id}.bundle`), `send bundle ${b.id}`);
      prepared = true;
      log(`ssh: ${bundles.length} bundle(s) sent to ${cfg.host}:${remote}`);
    },

    /** shards as for the local runner. Returns the remote results folder as host:path. */
    async run(shards) {
      if (!prepared) throw new Error('ssh runner: run before prepare');
      const manifest = {
        workRoot: '.', setup,
        config: { slots: cfg.slots, memoryMax: cfg.memoryMax ?? LOCAL.memoryMax, memoryCap: cfg.memoryCap ?? LOCAL.memoryCap, adaptersDir: SSH.remoteAdapters },
        bundles: bundles.map((b) => ({ id: b.id, ref: b.ref, file: `bundles/${b.id}.bundle` })),
        shards,
      };
      const mf = path.join(localRoot, 'manifest.json');
      fs.writeFileSync(mf, `${JSON.stringify(manifest, null, 2)}\n`);
      await must(upload(mf, 'manifest.json'), 'send the manifest');
      const r = await must(onHost(`cd ${shq(remote)} && ${shq(cfg.node)} local.mjs --manifest manifest.json`), 'run the slot queue');
      for (const line of String(r.stdout).trim().split('\n').filter(Boolean)) log(`ssh ${cfg.host}: ${line}`);
      stopped = now();
      return `${cfg.host}:${remote}/results`;
    },

    /** Pulls results/ back as one tar stream into localRoot. Returns the local results folder. */
    async fetch() {
      const r = await must(onHost(`tar -C ${shq(remote)} -cf - results`), 'pack the results');
      await must(['tar', '-C', localRoot, '-xf', '-'], 'unpack the results here', { input: r.stdout });
      return path.join(localRoot, 'results');
    },

    /**
     * Stops any ssh or scp call still running (a signal can land mid run), then removes the one remote
     * folder this runner made. Best effort: a gone host is logged, not thrown. The remote slot queue is not
     * killed by closing ssh; it stops when its folder is gone or its shards end.
     */
    async teardown() {
      stopped = stopped ?? now();
      for (const child of live) child.kill('SIGTERM');
      const r = await exec(onHost(`rm -rf -- ${shq(remote)}`));
      if (r.status !== 0) log(`ssh: could not remove ${cfg.host}:${remote} (exit ${r.status}), remove it by hand`);
    },

    estimate(selection, history) {
      return estimateRun(selection, history, { slots: cfg.slots, startupMinutes: cfg.startupMinutes, hourlyRate: 0 });
    },

    record() {
      return { runner: 'ssh', host: cfg.host, slots: cfg.slots, started_at: started && new Date(started).toISOString(), stopped_at: stopped && new Date(stopped).toISOString(), dollars: 0 };
    },
  };
}
