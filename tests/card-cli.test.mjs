/**
 * `djinn-desk card check|render|send`: a bad card is refused with every error and writes no mail; a good card lands in
 * the Desk's inbox with the readable header and the block; render piped into the vendored tc lands a card parseCard reads.
 *
 * @interacts  makes a temp folder under the OS temp dir (DESK_HOME, mail root, card files) and leaves it there for
 *             the OS to clear (agents in this repo write no delete code); runs the CLI and vendor/tc as child processes.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path, ../desk/static/card-model.js.
 * @complexity a handful of process runs.
 * @alloc      the temp folder, a few KB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCard, findBlock } from '../desk/static/card-model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cli = path.join(root, 'desk', 'bin', 'djinn-desk.mjs');
const tc = path.join(root, 'vendor', 'tc', 'tc');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'card-cli-'));
const home = path.join(tmp, 'home');
const mailRoot = path.join(tmp, 'mailbox');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ root, mail_root: mailRoot }));
const env = { ...process.env, DJINN_DESK_HOME: home, TC_ROOT: mailRoot };
delete env.DESK_MAIL_ROOT;
const run = (args) => spawnSync(process.execPath, [cli, 'card', ...args], { env, encoding: 'utf8' });
const inbox = path.join(mailRoot, 'mail', 'to-desk');
const mails = () => (fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((f) => f.endsWith('.md')) : []);

const example = JSON.parse(findBlock(fs.readFileSync(path.join(root, 'docs', 'CARD-FORMAT.md'), 'utf8'), 'desk-card').raw);
const good = path.join(tmp, 'good.json');
fs.writeFileSync(good, JSON.stringify(example, null, 2));
const bad = path.join(tmp, 'bad.json');
const broken = structuredClone(example);
delete broken.questions[0].suggested;
broken.questions[1].sugested = 'A';
fs.writeFileSync(bad, JSON.stringify(broken, null, 2));

test('a bad card exits 1, prints every error with its line, and writes no mail', () => {
  const r = run(['send', bad, '--from', 'w1']);
  assert.equal(r.status, 1);
  const errs = r.stderr.split('\n').filter((l) => /^line \d+:/.test(l));
  assert.equal(errs.length, 2, r.stderr);
  assert.match(r.stderr, /missing "suggested"/);
  assert.match(r.stderr, /unknown field "sugested"/);
  const lines = errs.map((l) => Number(/^line (\d+)/.exec(l)[1]));
  assert.deepEqual(lines, [...lines].sort((x, y) => x - y), 'errors print top to bottom');
  assert.deepEqual(mails(), []);
  assert.equal(run(['check', bad]).status, 1);
});

test('usage errors exit 2', () => {
  assert.equal(run(['send', good]).status, 2);
  assert.equal(run(['frob', good]).status, 2);
});

test('a good card lands in to-desk with the readable header and the block', () => {
  assert.equal(run(['check', good]).status, 0);
  const r = run(['send', good, '--from', 'w1']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Sent card w1\/2026-12-10-map-size to desk/);
  const files = mails();
  assert.equal(files.length, 1);
  assert.match(files[0], /-from-w1\.md$/);
  const text = fs.readFileSync(path.join(inbox, files[0]), 'utf8');
  assert.match(text, /\nCARD w1\/2026-12-10-map-size, revision 1: Two calls before the sim goes in\n/);
  assert.deepEqual(parseCard(text).errors, []);
});

test('render piped into the vendored tc lands a card parseCard reads', { skip: process.platform !== 'linux' }, () => {
  const body = run(['render', good]);
  assert.equal(body.status, 0, body.stderr);
  const before = mails().length;
  const sent = spawnSync('python3', [tc, 'send', '--from', 'w2', '--to', 'desk'], { env, input: body.stdout, encoding: 'utf8' });
  assert.equal(sent.status, 0, sent.stderr);
  const files = mails().sort();
  assert.equal(files.length, before + 1);
  assert.match(files.at(-1), /-from-w2\.md$/);
  const r = parseCard(fs.readFileSync(path.join(inbox, files.at(-1)), 'utf8'));
  assert.deepEqual(r.errors, []);
  assert.equal(r.card.questions.length, 2);
});

test('a card file saved with a byte order mark is read', () => {
  const bom = path.join(tmp, 'bom.json');
  fs.writeFileSync(bom, `\uFEFF${JSON.stringify(example, null, 2)}`);
  const r = run(['check', bom]);
  assert.equal(r.status, 0, r.stderr);
});
