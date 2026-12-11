/**
 * The status line shows the decision cards waiting, in words and shapes, only while the Desk runs; and the card
 * queue keeps state/cards/status.json in step with the queue.
 *
 * @interacts  makes a temp DESK_HOME under the OS temp dir and leaves it for the OS to clear (agents in this repo write
 *             no delete code); runs desk/bin/statusline.mjs as a child process; drives a card queue on a temp mail root.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path, ../desk/server/cards.mjs,
 *             ../desk/static/card-model.js.
 * @complexity a handful of process runs and small files.
 * @alloc      the temp folder, a few KB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCardQueue } from '../desk/server/cards.mjs';
import { parseCard, cardMail } from '../desk/static/card-model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'statusline-cards-'));
const home = path.join(tmp, 'home');
const state = path.join(home, 'state');
fs.mkdirSync(path.join(state, 'cards'), { recursive: true });
const NO_SUCH_PID = 2 ** 22 + 1;   // above Linux's pid_max default, so no process has it
const line = () => spawnSync(process.execPath, [path.join(root, 'desk', 'bin', 'statusline.mjs')], { env: { ...process.env, DJINN_DESK_HOME: home }, input: '{}', encoding: 'utf8' }).stdout;
const serverFile = (pid) => fs.writeFileSync(path.join(state, 'server.json'), JSON.stringify({ port: 4242, token: 't', pid }));
const status = (s) => fs.writeFileSync(path.join(state, 'cards', 'status.json'), JSON.stringify(s));

test('the line names open cards, questions, blocking and broken ones in words', () => {
  serverFile(process.pid);
  status({ openCards: 3, openQuestions: 7, blocking: 1, broken: 2 });
  assert.match(line(), /○ 3 cards open \(7 questions\), ■ 1 blocks an agent, ! 2 broken/);
  status({ openCards: 1, openQuestions: 1, blocking: 0, broken: 0 });
  const one = line();
  assert.match(one, /○ 1 card open \(1 question\)/);
  assert.doesNotMatch(one, /block|broken/);
});

test('nothing about cards when none wait, the file is missing, or the Desk is off', () => {
  serverFile(process.pid);
  status({ openCards: 0, openQuestions: 0, blocking: 0, broken: 0 });
  assert.doesNotMatch(line(), /card/);
  fs.writeFileSync(path.join(state, 'cards', 'status.json'), 'not json');
  assert.doesNotMatch(line(), /card/);
  status({ openCards: 3, openQuestions: 7, blocking: 1, broken: 0 });
  serverFile(NO_SUCH_PID);
  const off = line();
  assert.match(off, /Desk off/);
  assert.doesNotMatch(off, /card/, 'a stopped Desk shows no stale counts');
});

test('the queue keeps status.json in step: a card in, then sent', async () => {
  const sub = path.join(tmp, 'q');
  const box = path.join(sub, 'mail-root', 'mail', 'to-desk');
  fs.mkdirSync(box, { recursive: true });
  const card = parseCard(fs.readFileSync(path.join(root, 'docs', 'CARD-FORMAT.md'), 'utf8')).card;
  const q = createCardQueue({ mailRoot: path.join(sub, 'mail-root'), stateDir: sub, mailbox: 'desk', now: () => 0,
    sendMail: async () => ({ ok: true }), fileMail: async () => ({ ok: true }), answeredKeep: 5, mailMaxBytes: 200000 });
  const read = () => JSON.parse(fs.readFileSync(path.join(sub, 'cards', 'status.json'), 'utf8'));
  q.scan();
  assert.deepEqual(read(), { openCards: 0, openQuestions: 0, blocking: 0, broken: 0 });
  fs.writeFileSync(path.join(box, '000001-from-w1.md'), `# #1 from w1 to desk, x\n\n${cardMail(card)}\n`);
  q.scan();
  assert.deepEqual(read(), { openCards: 1, openQuestions: 2, blocking: 1, broken: 0 });
  await q.send(q.list().open[0].key, 'desk');
  assert.deepEqual(read(), { openCards: 0, openQuestions: 0, blocking: 0, broken: 0 });
});
