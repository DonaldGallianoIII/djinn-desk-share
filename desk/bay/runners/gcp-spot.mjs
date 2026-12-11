/**
 * Test Bay gcp-spot runner: create a Google spot box, run the batch through the ssh runner, delete the box.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested in dry run only by tests/bay-runners.test.mjs. A real spot run is untested
 *         until a person approves the spend, because it costs money.
 *
 * The box is created with the spot provisioning model, `--max-run-duration` (config.maxRunHours, 3 by
 * default) and `--instance-termination-action=DELETE`, so Google deletes it at the hard stop even if
 * the Desk dies. It carries the labels `djinn-bay=run` and `bay-run=<run id>`, so a stray box is easy to
 * find. teardown deletes it right away; prepare deletes it too when a step after the create fails.
 *
 * Dry run (config.dryRun or opts.dryRun) prints every command, gcloud and the ssh runner's, and runs
 * none. A real run refuses to start unless opts.confirmSpend is true: only `bay run --yes` sets it.
 * The cost line (instance, start, stop, hourly rate from config, minutes, dollars) comes from record().
 *
 * @interacts  runs gcloud, ssh, scp and tar through opts.exec (default: real processes, spawned without
 *             blocking, so a signal handler can run teardown mid call), or only prints
 *             them in dry run; through gcloud, creates and deletes one Compute Engine instance.
 * @deps       node:fs, node:os, node:path, ./ssh.mjs, ./local.mjs.
 * @complexity prepare: 2 gcloud calls plus at most GCP_SPOT.sshWaitTries ssh probes, GCP_SPOT.sshWaitMs
 *             apart, then the ssh runner's; teardown: 1 gcloud call.
 * @alloc      the dry-run command list (a few dozen lines).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSshRunner, realExec, showArgv } from './ssh.mjs';
import { estimateRun } from './local.mjs';

export const GCP_SPOT = {
  zone: 'us-central1-a',
  machineType: 'c2d-highcpu-56',
  imageFamily: 'ubuntu-2404-lts-amd64',
  imageProject: 'ubuntu-os-cloud',
  bootDiskGb: 50,
  maxRunHours: 3,            // open call 5: Google deletes the box at this hard stop
  slots: 56,
  hourlyRate: 0,             // dollars per hour, from config; never fetched live
  startupMinutes: 3,         // boot plus ssh ready, with a baked image
  user: '',                  // the ssh login on the box; empty uses the ssh config's
  sshWaitTries: 30,
  sshWaitMs: 6000,
  nameMax: 63,               // Compute Engine name and label value limit
  dryRunIp: '203.0.113.10',  // a documentation address (TEST-NET-3), never a real box
  msPerMinute: 60 * 1000,
  minutesPerHour: 60,
  centsPerDollar: 100,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (x) => Math.round(x * GCP_SPOT.centsPerDollar) / GCP_SPOT.centsPerDollar;

/** A Compute Engine name or label value: lowercase letters, digits and dashes, starts with a letter (an `r` is put in front otherwise). */
export function gcpName(s) {
  let v = String(s).toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  if (!/^[a-z]/.test(v)) v = `r${v}`;
  return v.slice(0, GCP_SPOT.nameMax).replace(/-+$/, '');
}

/** An exec that prints each command and runs nothing. `commands` keeps every argv for a test to check. */
export function dryRunExec(log) {
  const commands = [];
  const exec = (argv) => {
    commands.push(argv);
    log(`[dry run] ${showArgv(argv)}`);
    const describe = argv[0] === 'gcloud' && argv.includes('describe');
    return { status: 0, stdout: Buffer.from(describe ? `${GCP_SPOT.dryRunIp}\n` : ''), stderr: '' };
  };
  exec.commands = commands;
  return exec;
}

/**
 * The gcp-spot runner. config: { project, zone, machineType, imageFamily, imageProject, bootDiskGb,
 * maxRunHours, hourlyRate, slots, user, sshArgs, memoryMax, startupMinutes, dryRun }.
 * opts: { exec, log, now, runId, localRoot, dryRun, confirmSpend }.
 */
export function createGcpSpotRunner(config = {}, opts = {}) {
  const cfg = { ...GCP_SPOT, ...config };
  const log = opts.log || ((l) => process.stdout.write(`${l}\n`));
  const now = opts.now || Date.now;
  const dryRun = Boolean(opts.dryRun ?? cfg.dryRun);
  const live = new Set();   // gcloud, ssh and scp children of the default exec still running; teardown stops them
  const exec = dryRun ? (opts.exec?.commands ? opts.exec : dryRunExec(log)) : (opts.exec || ((argv, o) => realExec(argv, { ...o, live })));
  const runId = gcpName(String(opts.runId || now()));
  const instance = gcpName(`djinn-bay-${runId}`);
  const localRoot = opts.localRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'djinn-bay-gcp-'));
  const where = [`--zone=${cfg.zone}`, ...(cfg.project ? [`--project=${cfg.project}`] : [])];
  let inner = null;
  let created = false;
  let started = null;
  let stopped = null;

  async function must(argv, what) {
    const r = await exec(argv);
    if (r.status !== 0) throw new Error(`gcp-spot: ${what} failed (exit ${r.status}): ${String(r.stderr).trim()}`);
    return r;
  }

  function createArgv() {
    return ['gcloud', 'compute', 'instances', 'create', instance, ...where,
      `--machine-type=${cfg.machineType}`,
      '--provisioning-model=SPOT',
      `--max-run-duration=${cfg.maxRunHours}h`,
      '--instance-termination-action=DELETE',
      `--labels=djinn-bay=run,bay-run=${gcpName(runId)}`,
      `--image-family=${cfg.imageFamily}`, `--image-project=${cfg.imageProject}`,
      `--boot-disk-size=${cfg.bootDiskGb}GB`,
      '--format=json'];
  }
  const deleteArgv = () => ['gcloud', 'compute', 'instances', 'delete', instance, ...where, '--quiet'];

  async function deleteBox() {
    if (!created) return;
    const r = await exec(deleteArgv());
    stopped = now();
    if (r.status !== 0) log(`gcp-spot: delete of ${instance} failed (exit ${r.status}); it still deletes itself at the ${cfg.maxRunHours} hour stop. Check: gcloud compute instances list --filter=labels.djinn-bay=run`);
    else { created = false; log(`gcp-spot: ${instance} deleted at ${new Date(stopped).toISOString()}`); }
  }

  return {
    name: 'gcp-spot',
    instance,
    dryRun,
    commands: exec.commands || null,

    async prepare(bundles, setup = null) {
      if (!dryRun && opts.confirmSpend !== true) throw new Error('gcp-spot: a real spot box costs money; refused without confirmSpend (bay run --yes)');
      if (!(cfg.maxRunHours > 0)) throw new Error('gcp-spot: maxRunHours must be above 0, the hard stop is not optional');
      log(`gcp-spot: creating ${instance} (${cfg.machineType}, ${cfg.zone}, spot, hard stop ${cfg.maxRunHours}h, rate ${cfg.hourlyRate}/h from config)`);
      // Marked before the call: a signal that lands while gcloud is creating the box still makes teardown
      // ask for a delete (a delete of a box that never came up fails and is logged, which is harmless).
      created = true;
      await must(createArgv(), `create ${instance}`);
      started = now();
      try {
        const ip = String((await must(['gcloud', 'compute', 'instances', 'describe', instance, ...where,
          '--format=value(networkInterfaces[0].accessConfigs[0].natIP)'], 'read the box address')).stdout).trim();
        if (!ip) throw new Error('gcp-spot: the box has no external address');
        const host = cfg.user ? `${cfg.user}@${ip}` : ip;
        const sshArgs = ['-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${path.join(localRoot, 'known_hosts')}`, ...(cfg.sshArgs || [])];
        inner = createSshRunner({ host, slots: cfg.slots, memoryMax: cfg.memoryMax, memoryCap: cfg.memoryCap, sshArgs }, { exec, log, now, runId, localRoot });
        let up = false;
        const tries = dryRun ? 1 : cfg.sshWaitTries;
        for (let i = 0; i < tries && !up; i++) {
          up = (await exec(['ssh', '-o', 'BatchMode=yes', ...sshArgs, host, 'true'])).status === 0;
          if (!up) await sleep(cfg.sshWaitMs);
        }
        if (!up) throw new Error(`gcp-spot: ssh to ${instance} never came up`);
        await inner.prepare(bundles, setup);
      } catch (e) {
        await deleteBox();
        throw e;
      }
    },

    async run(shards) {
      if (!inner) throw new Error('gcp-spot: run before prepare');
      return inner.run(shards);
    },

    async fetch() {
      if (!inner) throw new Error('gcp-spot: fetch before prepare');
      return inner.fetch();
    },

    /**
     * Stops any gcloud or ssh call still running (a signal can land mid run), then deletes the box. The
     * remote folder and its job go with it, so the ssh runner's own cleanup is not needed.
     */
    async teardown() {
      for (const child of live) child.kill('SIGTERM');
      await deleteBox();
    },

    estimate(selection, history) {
      return estimateRun(selection, history, { slots: cfg.slots, startupMinutes: cfg.startupMinutes, hourlyRate: cfg.hourlyRate });
    },

    /** The cost line for the run record. */
    record() {
      const minutes = started && stopped ? (stopped - started) / GCP_SPOT.msPerMinute : 0;
      return {
        runner: 'gcp-spot', instance, zone: cfg.zone, machine_type: cfg.machineType, dry_run: dryRun,
        started_at: started && new Date(started).toISOString(), stopped_at: stopped && new Date(stopped).toISOString(),
        hourly_rate: cfg.hourlyRate, rate_source: 'config, not live', max_run_hours: cfg.maxRunHours,
        minutes: round2(minutes), dollars: round2((minutes / GCP_SPOT.minutesPerHour) * cfg.hourlyRate),
        cost_cap_dollars: round2(cfg.maxRunHours * cfg.hourlyRate),
      };
    },
  };
}
