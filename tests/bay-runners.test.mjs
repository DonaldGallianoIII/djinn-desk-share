/**
 * Test Bay runners: the local slot queue, the ssh runner, and the gcp-spot runner in dry run.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed
 *
 * No test here starts a cloud machine: gcp-spot runs in dry run only, and a real-mode runner is
 * checked to refuse before it runs anything. The ssh runner runs once through a loopback transport
 * (ssh and scp mapped to sh and cp in a fake home), and once against localhost when an ssh key and
 * an ssh server are both there, skipped with the reason otherwise.
 *
 * @interacts  makes a temp folder (a fixture git repo, a bundle, slot locks, a fake remote home); spawns
 *             git, node, sh, tar, systemd-run where it works, and ssh only for the localhost probe.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path, node:url,
 *             ../desk/bay/runners/*.mjs.
 * @complexity a handful of batches of SHARDS shards, each SHARD_SLEEP_MS long; a few seconds in all.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { runnerFor, runnerNames, RUNNER_METHODS } from '../desk/bay/runners/index.mjs';
import { createLocalRunner, estimateRun } from '../desk/bay/runners/local.mjs';
import { createSshRunner } from '../desk/bay/runners/ssh.mjs';
import { createGcpSpotRunner } from '../desk/bay/runners/gcp-spot.mjs';
import { nodeCommand } from '../desk/bay/cli.mjs';

const SLOTS = 2;
const SHARDS = 5;
const SHARD_SLEEP_MS = 300;
const PROBE_TIMEOUT_MS = 5000;
const CLOCK_STEP_MS = 1000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bay-runners-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A fake clock: each read is CLOCK_STEP_MS after the last. */
function fakeClock(start = Date.UTC(2026, 10, 28, 9, 0, 0)) { let t = start - CLOCK_STEP_MS; return () => (t += CLOCK_STEP_MS); }
const quiet = () => {};

// A fixture repo with one shard script. Each shard appends "start" and "end" to an events file, so the
// order of lines in that file shows how many shards ran at once; it writes a JUnit file, a deps file,
// and a stray data file that must not come back.
const repo = path.join(tmp, 'fixture');
fs.mkdirSync(repo);
fs.writeFileSync(path.join(repo, 'shard.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const [events, name, code] = process.argv.slice(2);
fs.appendFileSync(events, 'start ' + name + '\\n');
await new Promise((r) => setTimeout(r, ${SHARD_SLEEP_MS}));
const out = process.env.BAY_RESULTS;
fs.writeFileSync(path.join(out, 'junit.xml'), '<testsuite name="' + name + '" tests="1" failures="' + (code === '0' ? 0 : 1) + '"/>');
fs.writeFileSync(path.join(out, 'deps-' + process.env.BAY_WORKER + '.json'), JSON.stringify({ [name]: ['shard.mjs'] }));
fs.writeFileSync(path.join(out, 'data.csv'), 'private,rows\\n');
console.log('ran ' + name);
fs.appendFileSync(events, 'end ' + name + '\\n');
process.exit(Number(code));
`);
for (const a of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Test Person'], ['config', 'user.email', 't@example.invalid'], ['add', '.'], ['commit', '-q', '-m', 'fixture']]) execFileSync('git', ['-C', repo, ...a]);
const bundleFile = path.join(tmp, 'lane-a.bundle');
execFileSync('git', ['-C', repo, 'bundle', 'create', '-q', bundleFile, 'main']);

function peak(eventsFile) {
  let now = 0;
  let max = 0;
  for (const l of fs.readFileSync(eventsFile, 'utf8').trim().split('\n')) { now += l.startsWith('start') ? 1 : -1; max = Math.max(max, now); }
  return max;
}
function shardsFor(events, prefix, failing = new Set()) {
  return Array.from({ length: SHARDS }, (_, i) => ({ id: `${prefix}${i}`, bundle: 'lane-a', command: `node shard.mjs ${events} ${prefix}${i} ${failing.has(i) ? 1 : 0}` }));
}

test('every runner has the whole interface', () => {
  assert.deepEqual(runnerNames(), ['local', 'ssh', 'gcp-spot']);
  const made = [
    runnerFor('local', { workRoot: path.join(tmp, 'iface') }, { log: quiet }),
    runnerFor('ssh', { host: 'example.invalid' }, { log: quiet, localRoot: tmp }),
    runnerFor('gcp-spot', { dryRun: true }, { log: quiet, localRoot: tmp }),
  ];
  for (const r of made) for (const m of RUNNER_METHODS) assert.equal(typeof r[m], 'function', `${r.name}.${m}`);
  assert.throws(() => runnerFor('aws'), /unknown runner "aws"; pick one of local, ssh, gcp-spot/);
});

test('local runner runs a batch on 2 slots, never more than 2 at once, and keeps only results', async () => {
  const lines = [];
  const events = path.join(tmp, 'events-1.txt');
  const slotDir = path.join(tmp, 'slots-1');
  const r = createLocalRunner({ slots: SLOTS, slotDir }, { log: (l) => lines.push(l), now: fakeClock() });
  await r.prepare([{ id: 'lane-a', file: bundleFile, ref: 'main' }], null);
  const out = await r.run(shardsFor(events, 's', new Set([2])));
  assert.equal(peak(events), SLOTS, 'both slots used, never a third');
  assert.ok(lines.some((l) => /^memory cap: /.test(l)), 'the output says which memory cap ran');
  for (let i = 0; i < SHARDS; i++) {
    const files = fs.readdirSync(path.join(out, `s${i}`)).sort();
    assert.deepEqual(files, ['deps-s' + i + '.json', 'junit.xml', 'log.txt', 'status.json'], 'no repo files, no data');
    const st = JSON.parse(fs.readFileSync(path.join(out, `s${i}`, 'status.json'), 'utf8'));
    assert.equal(st.exit, i === 2 ? 1 : 0);
    assert.ok(st.slot >= 0 && st.slot < SLOTS);
    assert.match(fs.readFileSync(path.join(out, `s${i}`, 'log.txt'), 'utf8'), new RegExp(`ran s${i}`));
  }
  assert.deepEqual(fs.readdirSync(slotDir), [], 'every slot lock released');
  const run = JSON.parse(fs.readFileSync(path.join(out, 'run.json'), 'utf8'));
  assert.equal(run.shards, SHARDS);
  assert.equal(await r.fetch(), out);
  const rec = r.record();
  assert.equal(rec.runner, 'local');
  assert.equal(rec.started_at, '2026-11-28T09:00:00.000Z');
  const root = r.workRoot;
  await r.teardown();
  assert.equal(fs.existsSync(root), false, 'its own work folder is gone after teardown');
});

test('two batches on one machine share the same slots through the lock files', async () => {
  const events = path.join(tmp, 'events-2.txt');
  const slotDir = path.join(tmp, 'slots-2');
  const make = (name) => createLocalRunner({ slots: SLOTS, slotDir, memoryCap: 'none', workRoot: path.join(tmp, `work-${name}`) }, { log: quiet });
  const a = make('a');
  const b = make('b');
  await a.prepare([{ id: 'lane-a', dir: repo }]);
  await b.prepare([{ id: 'lane-a', dir: repo }]);
  await Promise.all([a.run(shardsFor(events, 'a')), b.run(shardsFor(events, 'b'))]);
  assert.equal(peak(events), SLOTS);
  await a.teardown();
  assert.equal(fs.existsSync(path.join(tmp, 'work-a')), true, 'a work folder passed in config is left alone');
});

test('a runner started inside a shard gets its own slot folder, so a bay testing the bay never deadlocks', async () => {
  // Dogfood 2026-11-28: bay-cli and bay-runners start runners of their own. With the machine's one slot
  // folder, the inner runner waited for a slot its parent shard held, and both files hit the 10 minute kill.
  const NESTED_TIMEOUT_MS = 20000;
  const slotDir = path.join(tmp, 'slots-nested');
  const workRoot = path.join(tmp, 'work-nested');
  const script = path.join(tmp, 'nested.mjs');
  const localUrl = new URL('../desk/bay/runners/local.mjs', import.meta.url).href;
  fs.writeFileSync(script, `
import { createLocalRunner } from ${JSON.stringify(localUrl)};
const inner = createLocalRunner({ slots: 1, memoryCap: 'none' }, { log: () => {} });
await inner.prepare([{ id: 'here', dir: '.' }]);
await inner.run([{ id: 'inner', bundle: 'here', command: 'true' }]);
await inner.teardown();
console.log('inner slotDir ' + inner.slotDir);
console.log('env slotDir ' + process.env.BAY_SLOT_DIR);
`);
  const outer = createLocalRunner({ slots: 1, slotDir, memoryCap: 'none', workRoot, shardTimeoutMs: NESTED_TIMEOUT_MS }, { log: quiet });
  await outer.prepare([{ id: 'lane-a', dir: repo }]);
  const out = await outer.run([{ id: 'outer', bundle: 'lane-a', command: `node ${JSON.stringify(script)}` }]);
  const st = JSON.parse(fs.readFileSync(path.join(out, 'outer', 'status.json'), 'utf8'));
  const log = fs.readFileSync(path.join(out, 'outer', 'log.txt'), 'utf8');
  assert.equal(st.timed_out, false, `the inner runner finished: ${log}`);
  assert.equal(st.exit, 0, log);
  const inner = /inner slotDir (.+)/.exec(log)[1];
  assert.equal(inner, /env slotDir (.+)/.exec(log)[1], 'the inner runner defaults to BAY_SLOT_DIR');
  assert.notEqual(inner, slotDir, 'not the parent\'s slot folder');
  assert.ok(inner.startsWith(workRoot + path.sep), 'the inner slot folder lives under the parent\'s work folder');
});

test('a lock left by a dead process is taken over', async () => {
  const slotDir = path.join(tmp, 'slots-3');
  fs.mkdirSync(slotDir);
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(slotDir, 'slot-0.lock'), JSON.stringify({ pid: Number(dead.stdout), shard: 'old' }));
  const r = createLocalRunner({ slots: 1, slotDir, memoryCap: 'none', workRoot: path.join(tmp, 'work-stale'), pollMs: 10 }, { log: quiet });
  await r.prepare([{ id: 'lane-a', dir: repo }]);
  const out = await r.run([{ id: 'only', bundle: 'lane-a', command: `node shard.mjs ${path.join(tmp, 'events-3.txt')} only 0` }]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'only', 'status.json'), 'utf8')).exit, 0);
});

test('the estimate matches a hand-worked number', () => {
  const history = [
    { test: 't1', group: 'api', duration_ms: 60000 },
    { test: 't2', group: 'api', duration_ms: 120000 },
    { test: 't3', group: 'ui', duration_ms: 30000 },
    { test: 't1', group: 'api', duration_ms: 90000 },   // later line wins
  ];
  const sel = [
    { test: 't1', group: 'api', run: true },
    { test: 't2', group: 'api', run: true },
    { test: 't3', group: 'ui', run: false },            // skipped: costs nothing
    { test: 'new1', group: 'api', run: true },          // api median of 90000 and 120000 = 105000
  ];
  // (90000 + 120000 + 105000) / 3 slots = 105000 ms = 1.75 min, plus 3 startup = 4.75 min; at $2/h = $0.158
  const e = estimateRun(sel, history, { slots: 3, startupMinutes: 3, hourlyRate: 2 });
  assert.equal(e.minutes, 4.75);
  assert.equal(e.dollars, 0.16);
  assert.equal(e.tests, 3);
  assert.equal(e.unknown, 1);
  assert.equal(e.rate_source, 'config, not live');
  const local = createLocalRunner({ slots: 3, workRoot: path.join(tmp, 'est'), memoryCap: 'none' }, { log: quiet }).estimate(sel, history);
  assert.deepEqual([local.minutes, local.dollars], [1.75, 0]);
});

/**
 * Loopback transport: ssh HOST CMD runs CMD with sh in a fake home, scp copies into it. tar runs for real.
 * This drives the ssh runner's whole path without an ssh server.
 */
function loopbackExec(home, seen) {
  return (argv, o = {}) => {
    seen.push(argv);
    let bin = argv[0];
    let args = argv.slice(1);
    if (bin === 'ssh') { bin = 'sh'; args = ['-c', argv[argv.length - 1]]; }
    if (bin === 'scp') { bin = 'cp'; const [src, dst] = argv.slice(-2); args = [src, path.join(home, dst.slice(dst.indexOf(':') + 1))]; }
    const r = spawnSync(bin, args, { cwd: home, input: o.input });
    return { status: r.status, stdout: r.stdout || Buffer.alloc(0), stderr: String(r.stderr || '') };
  };
}

test('ssh runner: bundles up, slot queue there, results back, remote folder removed (loopback)', async () => {
  const home = path.join(tmp, 'fake-home');
  fs.mkdirSync(home);
  const seen = [];
  const r = createSshRunner({ host: 'box.example.invalid', slots: SLOTS, memoryCap: 'none' }, { exec: loopbackExec(home, seen), log: quiet, runId: 'r1', localRoot: path.join(tmp, 'ssh-local') });
  fs.mkdirSync(path.join(tmp, 'ssh-local'));
  await r.prepare([{ id: 'lane-a', file: bundleFile, ref: 'main' }]);
  const events = path.join(tmp, 'events-ssh.txt');
  const remoteOut = await r.run(shardsFor(events, 'x', new Set([0])));
  assert.equal(remoteOut, 'box.example.invalid:bay-r1/results');
  assert.equal(peak(events), SLOTS);
  const out = await r.fetch();
  assert.equal(out, path.join(tmp, 'ssh-local', 'results'));
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'ssh-local')).sort(), ['manifest.json', 'results'], 'only the results came back, no checkouts');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'x0', 'status.json'), 'utf8')).exit, 1);
  assert.ok(fs.existsSync(path.join(out, 'x4', 'junit.xml')));
  assert.equal(fs.existsSync(path.join(out, 'x4', 'data.csv')), false);
  await r.teardown();
  assert.equal(fs.existsSync(path.join(home, 'bay-r1')), false);
  assert.ok(seen.every((a) => a[0] !== 'ssh' || a.includes('BatchMode=yes')));
  assert.throws(() => createSshRunner({ host: 'h', remoteDir: '../home' }, { log: quiet }), /must look like bay-<id>/);
});

test('review fix: ssh runner ships the adapters, so a node shard runs on the far side with no Desk there (loopback)', async () => {
  const nodeRepo = path.join(tmp, 'node-fixture');
  fs.mkdirSync(nodeRepo);
  fs.writeFileSync(path.join(nodeRepo, 't.test.mjs'), "import test from 'node:test';\ntest('t', () => {});\n");
  for (const a of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Test Person'], ['config', 'user.email', 't@example.invalid'], ['add', '.'], ['commit', '-q', '-m', 'fixture']]) execFileSync('git', ['-C', nodeRepo, ...a]);
  const nodeBundle = path.join(tmp, 'node.bundle');
  execFileSync('git', ['-C', nodeRepo, 'bundle', 'create', '-q', nodeBundle, 'main']);
  const home = path.join(tmp, 'fake-home-2');
  fs.mkdirSync(home);
  const seen = [];
  const local = path.join(tmp, 'ssh-local-2');
  fs.mkdirSync(local);
  const r = createSshRunner({ host: 'box.example.invalid', slots: 1, memoryCap: 'none' }, { exec: loopbackExec(home, seen), log: quiet, runId: 'r2', localRoot: local });
  await r.prepare([{ id: 'lane-n', file: nodeBundle, ref: 'main' }]);
  const command = nodeCommand(['t.test.mjs'], 'n1');
  const deskDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'desk');
  assert.ok(!command.includes(deskDir), 'the shard command names no path on this machine');
  for (const f of ['node-bay.mjs', 'node-shard.mjs', 'pytest_bay.py']) assert.ok(fs.existsSync(path.join(home, 'bay-r2', 'adapters', f)), `${f} was sent`);
  await r.run([{ id: 'n1', bundle: 'lane-n', command }]);
  const out = await r.fetch();
  const junit = fs.readFileSync(path.join(out, 'n1', 'junit-n1.xml'), 'utf8');
  assert.match(junit, /<testcase classname="node" name="t\.test\.mjs"[^>]*\/>/, `the test passed on the far side: ${fs.readFileSync(path.join(out, 'n1', 'log.txt'), 'utf8')}`);
  await r.teardown();
});

test('review fix: the local runner gives each shard BAY_CHECKOUT and BAY_ADAPTERS', async () => {
  const r = createLocalRunner({ slots: 1, workRoot: path.join(tmp, 'env-root'), memoryCap: 'none' }, { log: quiet });
  await r.prepare([{ id: 'lane-a', file: bundleFile, ref: 'main' }]);
  await r.run([{ id: 'e1', bundle: 'lane-a', command: 'printf "%s\\n%s\\n" "$BAY_CHECKOUT" "$BAY_ADAPTERS" > "$BAY_RESULTS/junit-env.xml"' }]);
  const [checkout, adapters] = fs.readFileSync(path.join(r.resultsDir, 'e1', 'junit-env.xml'), 'utf8').trim().split('\n');
  assert.equal(checkout, path.join(tmp, 'env-root', 'checkouts', 'lane-a'));
  assert.ok(fs.existsSync(path.join(adapters, 'node-shard.mjs')), adapters);
});

function localhostSshReason() {
  const keys = ['id_ed25519', 'id_rsa', 'id_ecdsa'].map((k) => path.join(os.homedir(), '.ssh', k));
  if (!keys.some((k) => fs.existsSync(k))) return 'no ssh key in ~/.ssh';
  const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', 'localhost', 'true'], { timeout: PROBE_TIMEOUT_MS, encoding: 'utf8' });
  if (r.status !== 0) return `ssh localhost does not answer without a prompt (${(r.stderr || r.error?.message || '').trim().split('\n').pop()})`;
  return null;
}

test('ssh runner against localhost', { skip: localhostSshReason() || false }, async () => {
  const local = path.join(tmp, 'ssh-real');
  fs.mkdirSync(local);
  const r = createSshRunner({ host: 'localhost', slots: SLOTS, memoryCap: 'none' }, { log: quiet, runId: `t${process.pid}`, localRoot: local });
  try {
    await r.prepare([{ id: 'lane-a', file: bundleFile, ref: 'main' }]);
    await r.run([{ id: 'one', bundle: 'lane-a', command: 'node shard.mjs /dev/null one 0' }]);
    const out = await r.fetch();
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'one', 'status.json'), 'utf8')).exit, 0);
  } finally { await r.teardown(); }
});

test('gcp-spot dry run prints spot, the hard stop, the delete action, the label, and a delete at the end', async () => {
  const lines = [];
  const r = createGcpSpotRunner({ dryRun: true, zone: 'us-central1-b', machineType: 'c2d-highcpu-56', hourlyRate: 0.6, project: 'demo-project' },
    { log: (l) => lines.push(l), now: fakeClock(), runId: 'Night-07', localRoot: path.join(tmp, 'gcp') });
  fs.mkdirSync(path.join(tmp, 'gcp'));
  await r.prepare([{ id: 'lane-a', file: bundleFile, ref: 'main' }], 'npm ci');
  await r.run([{ id: 'one', bundle: 'lane-a', command: 'pytest -q' }]);
  await r.fetch();
  await r.teardown();
  const cmds = r.commands.map((a) => a.join(' '));
  const create = cmds[0];
  assert.match(create, /^gcloud compute instances create djinn-bay-night-07 /);
  for (const flag of ['--provisioning-model=SPOT', '--max-run-duration=3h', '--instance-termination-action=DELETE', '--labels=djinn-bay=run,bay-run=night-07', '--zone=us-central1-b', '--project=demo-project']) {
    assert.ok(create.includes(flag), `create carries ${flag}`);
  }
  assert.match(cmds[cmds.length - 1], /^gcloud compute instances delete djinn-bay-night-07 --zone=us-central1-b --project=demo-project --quiet$/);
  assert.ok(cmds.some((c) => c.startsWith('scp ') && c.includes('203.0.113.10:bay-night-07/bundles/lane-a.bundle')), 'the ssh path runs too');
  assert.ok(cmds.some((c) => c.startsWith('ssh ') && c.includes('local.mjs --manifest manifest.json')));
  assert.equal(lines.filter((l) => l.startsWith('[dry run] ')).length, cmds.length, 'every command printed');
  const rec = r.record();
  assert.equal(rec.instance, 'djinn-bay-night-07');
  assert.equal(rec.hourly_rate, 0.6);
  assert.equal(rec.rate_source, 'config, not live');
  assert.equal(rec.cost_cap_dollars, 1.8);
  assert.ok(rec.started_at && rec.stopped_at && rec.minutes > 0);
  const e = r.estimate([{ test: 'a', run: true }], { a: 56 * 60000 }, {});
  assert.deepEqual([e.minutes, e.dollars], [4, 0.04], '1 min on 56 slots + 3 startup, at $0.60/h');
});

test('gcp-spot real mode refuses without confirmSpend and runs nothing', async () => {
  const ran = [];
  const r = createGcpSpotRunner({}, { exec: (a) => { ran.push(a); return { status: 1, stdout: Buffer.alloc(0), stderr: '' }; }, log: quiet, localRoot: tmp });
  await assert.rejects(r.prepare([]), /costs money; refused without confirmSpend/);
  assert.deepEqual(ran, []);
});

test('gcp-spot deletes the box when a step after the create fails', async () => {
  const ran = [];
  const exec = (a) => { ran.push(a.join(' ')); return { status: 0, stdout: Buffer.alloc(0), stderr: '' }; };
  const r = createGcpSpotRunner({}, { exec, log: quiet, localRoot: tmp, confirmSpend: true, runId: 'x1' });
  await assert.rejects(r.prepare([]), /no external address/);
  assert.match(ran[ran.length - 1], /^gcloud compute instances delete djinn-bay-x1 /);
});
