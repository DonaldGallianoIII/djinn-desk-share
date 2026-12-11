/**
 * The decision card queue (desk/server/cards.mjs) and its routes: a card mail shows as open, a revision replaces it
 * and carries the draft, a stale draft is refused, Save and send mails the answer (a partial send as later), files the
 * card mail and copies the coordinator, a broken card is listed with its line and its sender is mailed once, and the
 * routes refuse a missing token and a foreign origin.
 *
 * @interacts  makes a temp folder under the OS temp dir (DESK_HOME, mail root) and leaves it for the OS to clear
 *             (agents in this repo write no delete code); runs mail/deskmail.py; starts the Desk on a free port and
 *             stops it after.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path, ../desk/server/cards.mjs,
 *             ../desk/server/index.mjs, ../desk/static/card-model.js.
 * @complexity a few dozen requests and a dozen small mails.
 * @alloc      the temp folder, a few KB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-cards-'));
const home = path.join(tmp, 'home');
const mailRoot = path.join(tmp, 'mailbox');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ root, mail_root: mailRoot, cards_coordinator: 'lead' }));
process.env.DJINN_DESK_HOME = home;
const { createCardQueue } = await import('../desk/server/cards.mjs');
const { createDesk } = await import('../desk/server/index.mjs');
const { cardMail, parseAnswer, parseCard, findBlock } = await import('../desk/static/card-model.js');

const deskmail = path.join(root, 'mail', 'deskmail.py');
const dm = (...a) => execFileSync('python3', [deskmail, ...a.slice(0, -1)], { input: a.at(-1), encoding: 'utf8', env: { ...process.env, DESK_MAIL_ROOT: mailRoot } });
const example = parseCard(fs.readFileSync(path.join(root, 'docs', 'CARD-FORMAT.md'), 'utf8')).card;
const card = (over = {}) => ({ ...structuredClone(example), ...over });
const inboxOf = (name) => path.join(mailRoot, 'mail', `to-${name}`);
const unread = (name) => (fs.existsSync(inboxOf(name)) ? fs.readdirSync(inboxOf(name)).filter((f) => f.endsWith('.md')) : []);
const readMail = (name, file) => fs.readFileSync(path.join(inboxOf(name), file), 'utf8');

test('queue: a revision replaces the open card and carries the draft where ids and keys match', () => {
  const sub = path.join(tmp, 'q1');
  const mr = path.join(sub, 'mail-root');
  const box = path.join(mr, 'mail', 'to-desk');
  fs.mkdirSync(box, { recursive: true });
  const write = (n, from, c) => fs.writeFileSync(path.join(box, `${String(n).padStart(6, '0')}-from-${from}.md`), `# #${n} from ${from} to desk, 2026-12-10T09:00:00-06:00\n\n${cardMail(c)}\n`);
  const q = createCardQueue({ mailRoot: mr, stateDir: sub, mailbox: 'desk', now: () => 0, sendMail: async () => ({ ok: true }), fileMail: async () => ({ ok: true }), answeredKeep: 5, mailMaxBytes: 200000 });
  write(1, 'w1', card());
  let l = q.list();
  assert.equal(l.openCards, 1);
  assert.equal(l.openQuestions, 2);
  assert.equal(l.open[0].at, '2026-12-10T09:00:00-06:00');
  const key1 = l.open[0].key;
  assert.equal(q.saveDraft(key1, 0, { 1: { choice: 'B', note: 'n' }, 2: { choice: 'A', note: '' } })[0], 200);
  const c2 = card({ revision: 2 });
  c2.questions[1].options = [{ key: 'C', label: 'other' }, { key: 'D', label: 'more' }];
  c2.questions[1].suggested = 'C';
  write(2, 'w1', c2);
  l = q.list();
  assert.equal(l.openCards, 1);
  assert.equal(l.open[0].card.revision, 2);
  assert.deepEqual(l.open[0].replaces, [1]);
  assert.deepEqual(l.open[0].picks, { 1: { choice: 'B', note: 'n' } }, 'Q1 carries; Q2 option A is gone');
  assert.equal(l.open[0].carried, true);
});

test('queue: with no coordinator set, Save and send mails only the agent that asked', async () => {
  const sub = path.join(tmp, 'q3');
  const mr = path.join(sub, 'mail-root');
  const box = path.join(mr, 'mail', 'to-desk');
  fs.mkdirSync(box, { recursive: true });
  fs.writeFileSync(path.join(box, '000001-from-w1.md'), `# #1 from w1 to desk, x\n\n${cardMail(card())}\n`);
  const sent = [];
  const q = createCardQueue({ mailRoot: mr, stateDir: sub, mailbox: 'desk', now: () => 0, sendMail: async (f, t) => { sent.push(t); return { ok: true }; }, fileMail: async () => ({ ok: true }), answeredKeep: 5, mailMaxBytes: 200000 });
  const [status] = await q.send(q.list().open[0].key, 'desk');
  assert.equal(status, 200);
  assert.deepEqual(sent, ['w1']);
});

test('queue: a broken card is listed with its line, and its sender is mailed exactly once', async () => {
  const sub = path.join(tmp, 'q2');
  const mr = path.join(sub, 'mail-root');
  const box = path.join(mr, 'mail', 'to-desk');
  fs.mkdirSync(box, { recursive: true });
  const broken = JSON.parse(findBlock(cardMail(card()), 'desk-card').raw);
  delete broken.questions[0].what;
  fs.writeFileSync(path.join(box, '000005-from-w9.md'), `# #5 from w9 to desk, x\n\n\`\`\`desk-card\n${JSON.stringify(broken, null, 2)}\n\`\`\`\n`);
  fs.writeFileSync(path.join(box, '000006-from-w9.md'), '# #6 from w9 to desk, x\n\nplain mail, not a card\n');
  const sent = [];
  const q = createCardQueue({ mailRoot: mr, stateDir: sub, mailbox: 'desk', now: () => 0, sendMail: async (f, t, x) => { sent.push([f, t, x]); return { ok: true }; }, fileMail: async () => ({ ok: true }), answeredKeep: 5, mailMaxBytes: 200000 });
  const l = q.list();
  assert.equal(l.openCards, 0);
  assert.equal(l.errors.length, 1, 'the plain mail is not a card and not an error');
  assert.match(l.errors[0].errors[0], /^line \d+: question 1: missing "what"/);
  await q.mailErrors('desk');
  q.scan();
  await q.mailErrors('desk');
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1], 'w9');
  assert.match(sent[0][2], /CARD NOT SHOWN/);
  // A new queue (a server restart) reads errors-mailed.jsonl and does not mail again.
  const q2 = createCardQueue({ mailRoot: mr, stateDir: sub, mailbox: 'desk', now: () => 0, sendMail: async (f, t, x) => { sent.push([f, t, x]); return { ok: true }; }, fileMail: async () => ({ ok: true }), answeredKeep: 5, mailMaxBytes: 200000 });
  q2.scan();
  await q2.mailErrors('desk');
  assert.equal(sent.length, 1);
});

/* ---------- end to end through the server and deskmail ---------- */

const desk = createDesk({ repos: [] });
const info = await desk.start(0);
const base = `http://127.0.0.1:${info.port}`;
const call = (method, url, body, headers = {}) => fetch(base + url, { method, headers: { 'X-Desk-Token': info.token, 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
test.after(async () => { await desk.stop(); });

test('routes refuse a missing token and a foreign origin', async () => {
  assert.equal((await fetch(`${base}/api/cards`)).status, 403);
  assert.equal((await call('PUT', '/api/cards/draft', { key: 'x', revision: 0, picks: {} }, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/cards/send', { key: 'x' }, { Origin: 'http://evil.example' })).status, 403);
});

test('a card mail shows as open; a stale draft is refused; Save and send mails the answer, files the card and copies the coordinator', async () => {
  dm('send', '--from', 'w1', '--to', 'desk', cardMail(card()));
  let l = await (await call('GET', '/api/cards')).json();
  assert.equal(l.openCards, 1);
  assert.equal(l.openQuestions, 2);
  const c = l.open[0];
  assert.equal(c.replyTo, 'w1');
  // Q1 answered with a changed pick and a note; Q2 left open, so the send is partial.
  let r = await call('PUT', '/api/cards/draft', { key: c.key, revision: 0, picks: { 1: { choice: 'B', note: 'smaller is fine' } } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).revision, 1);
  r = await call('PUT', '/api/cards/draft', { key: c.key, revision: 0, picks: {} });
  assert.equal(r.status, 409, 'a stale revision is refused');
  l = await (await call('GET', '/api/cards')).json();
  assert.deepEqual(l.open[0].picks, { 1: { choice: 'B', note: 'smaller is fine' } });
  assert.deepEqual(l.open[0].counts, { answered: 1, later: 1, changed: 1, total: 2 });

  r = await call('POST', '/api/cards/send', { key: c.key });
  const out = await r.json();
  assert.equal(r.status, 200, JSON.stringify(out));
  assert.equal(out.sent, true);
  assert.deepEqual(out.warnings, []);
  // The answer lands in w1's inbox with a desk-answer block.
  const reply = unread('w1');
  assert.equal(reply.length, 1);
  assert.match(reply[0], /-from-desk\.md$/);
  const a = parseAnswer(readMail('w1', reply[0])).answer;
  assert.deepEqual(a.answers.map((x) => [x.id, x.choice, x.note]), [['1', 'B', 'smaller is fine'], ['2', 'later', '']]);
  // The coordinator gets one line; the card mail moved to read/.
  const lead = unread('lead');
  assert.equal(lead.length, 1);
  assert.match(readMail('lead', lead[0]), /Card w1\/2026-12-10-map-size from w1 answered: 2 question\(s\), 1 answered, 1 changed/);
  assert.deepEqual(unread('desk'), []);
  assert.equal(fs.readdirSync(path.join(inboxOf('desk'), 'read')).filter((f) => f.endsWith('.md')).length, 1);
  // The queue is empty and the card shows in the sent list; a second send is refused.
  l = await (await call('GET', '/api/cards')).json();
  assert.equal(l.openCards, 0);
  assert.equal(l.openQuestions, 0);
  assert.equal(l.sent[0].key, c.key);
  assert.equal((await call('POST', '/api/cards/send', { key: c.key })).status, 404);
});

/* ---------- fixes from the 2026-12-10 review ---------- */

/** A queue on its own folder, with a sendMail the test controls. */
function queueAt(name, sendMail, mailMaxBytes = 200000) {
  const sub = path.join(tmp, name);
  const mr = path.join(sub, 'mail-root');
  const box = path.join(mr, 'mail', 'to-desk');
  fs.mkdirSync(box, { recursive: true });
  const write = (n, from, text) => fs.writeFileSync(path.join(box, `${String(n).padStart(6, '0')}-from-${from}.md`), `# #${n} from ${from} to desk, x\n\n${text}\n`);
  const q = createCardQueue({ mailRoot: mr, stateDir: sub, mailbox: 'desk', now: () => 0, sendMail, fileMail: async () => ({ ok: true }), answeredKeep: 5, mailMaxBytes });
  return { q, write };
}

test('review: two sends of one card at once mail it once; a draft save during the send is refused', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const mails = [];
  const { q, write } = queueAt('r1', async (f, t, x) => { mails.push(t); await gate; return { ok: true }; });
  write(1, 'w1', cardMail(card()));
  const key = q.list().open[0].key;
  const first = q.send(key, 'desk');
  const second = await q.send(key, 'desk');
  assert.equal(second[0], 409, 'the second send is refused while the first is in flight');
  assert.equal(q.saveDraft(key, 0, { 1: { choice: 'B', note: '' } })[0], 409, 'a save during the send is refused, not lost');
  release();
  assert.equal((await first)[0], 200);
  assert.deepEqual(mails, ['w1']);
});

test('review: a large mail with no card block is not a card; a large card is an error', () => {
  const SMALL_MAX = 2000;
  const { q, write } = queueAt('r2', async () => ({ ok: true }), SMALL_MAX);
  write(1, 'w2', 'log line\n'.repeat(400));
  assert.deepEqual(q.list().errors, []);
  write(2, 'w3', `${'padding\n'.repeat(300)}${cardMail(card())}`);
  const errs = q.list().errors;
  assert.equal(errs.length, 1);
  assert.match(errs[0].errors[0], new RegExp(`a card mail may be at most ${SMALL_MAX}`));
});

test('review: a failed error mail is retried, and the list says whether the sender was told', async () => {
  let ok = false;
  const sent = [];
  const { q, write } = queueAt('r3', async (f, t) => { sent.push(t); return { ok }; });
  write(1, 'w4', '```desk-card\n{ "format": "desk-card/1" }\n```');
  q.scan();   // the server's timer scans before it mails errors
  await q.mailErrors('desk');
  assert.equal(q.list().errors[0].mailed, false, 'the send failed, so the page must not say the sender was told');
  ok = true;
  await q.mailErrors('desk');
  await q.mailErrors('desk');
  assert.deepEqual(sent, ['w4', 'w4'], 'retried once after the failure, then never again');
  assert.equal(q.list().errors[0].mailed, true);
});

test('review: the same card and revision mailed again after it was answered is an error, not hidden', async () => {
  const sent = [];
  const { q, write } = queueAt('r4', async (f, t, x) => { sent.push([t, x]); return { ok: true }; });
  write(1, 'w5', cardMail(card()));
  assert.equal((await q.send(q.list().open[0].key, 'desk'))[0], 200);
  write(2, 'w5', cardMail(card()));
  const l = q.list();
  assert.equal(l.openCards, 0);
  assert.equal(l.errors.length, 1);
  assert.match(l.errors[0].errors[0], /already answered; to ask again, send it with "revision": 2/);
  await q.mailErrors('desk');
  assert.equal(sent.filter(([t, x]) => t === 'w5' && x.startsWith('CARD NOT SHOWN')).length, 1);
});

test('dismiss closes the card, mails the agent every choice as dismissed, and keeps the picks out of the mail', async () => {
  const mails = [];
  const { q, write } = queueAt('r5', async (f, t, x) => { mails.push([t, x]); return { ok: true }; });
  write(1, 'w6', cardMail(card()));
  const key = q.list().open[0].key;
  q.saveDraft(key, 0, { 1: { choice: 'B', note: 'a private note' } });
  const [status, out] = await q.send(key, 'desk', { dismiss: true });
  assert.equal(status, 200);
  assert.equal(out.to, 'w6');
  assert.equal(mails.length, 1);
  assert.match(mails[0][1], /^DISMISSED card /);
  assert.doesNotMatch(mails[0][1], /a private note/);
  assert.deepEqual(parseAnswer(mails[0][1]).answer.answers.map((a) => a.choice), ['dismissed', 'dismissed']);
  const l = q.list();
  assert.equal(l.openCards, 0);
  assert.equal(l.sent[0].dismissed, true);
});

test('closing a card files its older unread revisions too; the sweep catches ones left from before', async () => {
  const filed = [];
  const sub = path.join(tmp, 'r6');
  const mr = path.join(sub, 'mail-root');
  const box = path.join(mr, 'mail', 'to-desk');
  fs.mkdirSync(box, { recursive: true });
  const write = (n, from, c) => fs.writeFileSync(path.join(box, `${String(n).padStart(6, '0')}-from-${from}.md`), `# #${n} from ${from} to desk, x\n\n${cardMail(c)}\n`);
  const q = createCardQueue({ mailRoot: mr, stateDir: sub, mailbox: 'desk', now: () => 0, sendMail: async () => ({ ok: true }),
    fileMail: async (f) => { filed.push(f); return { ok: true }; }, answeredKeep: 5, mailMaxBytes: 200000 });
  write(1, 'w7', card());
  write(2, 'w7', card({ revision: 2 }));
  write(3, 'w7', card({ revision: 3 }));
  assert.equal((await q.send(q.list().open[0].key, 'desk'))[0], 200);
  assert.deepEqual(filed.sort(), ['000001-from-w7.md', '000002-from-w7.md', '000003-from-w7.md']);
  // A restarted queue with a revision left unread (as before this fix) files it on the sweep, and only it.
  const q2 = createCardQueue({ mailRoot: mr, stateDir: sub, mailbox: 'desk', now: () => 0, sendMail: async () => ({ ok: true }),
    fileMail: async (f) => { filed.push(`again:${f}`); return { ok: true }; }, answeredKeep: 5, mailMaxBytes: 200000 });
  q2.scan();
  await q2.fileSuperseded();
  assert.deepEqual(filed.filter((f) => f.startsWith('again:')).sort(), ['again:000001-from-w7.md', 'again:000002-from-w7.md'], 'the fake never moved files, so both older ones are unread again; the answered one is not touched');
});

test('closing a card drops its drafts at every revision, and leaves other cards alone', async () => {
  const sub = path.join(tmp, 'r7');
  const box = path.join(sub, 'mail-root', 'mail', 'to-desk');
  fs.mkdirSync(box, { recursive: true });
  const write = (n, from, c) => fs.writeFileSync(path.join(box, `${String(n).padStart(6, '0')}-from-${from}.md`), `# #${n} from ${from} to desk, x\n\n${cardMail(c)}\n`);
  const q = createCardQueue({ mailRoot: path.join(sub, 'mail-root'), stateDir: sub, mailbox: 'desk', now: () => 0,
    sendMail: async () => ({ ok: true }), fileMail: async () => ({ ok: true }), answeredKeep: 5, mailMaxBytes: 200000 });
  write(1, 'w8', card());
  q.saveDraft(q.list().open[0].key, 0, { 1: { choice: 'A', note: '' } });
  write(2, 'w8', card({ revision: 2 }));
  write(3, 'w9', card({ card_id: 'w9/other' }));
  const rev2 = q.list().open.find((c) => c.from === 'w8');
  q.saveDraft(rev2.key, 0, { 1: { choice: 'B', note: '' } });
  q.saveDraft(q.list().open.find((c) => c.from === 'w9').key, 0, { 1: { choice: 'A', note: '' } });
  await q.send(rev2.key, 'desk');
  const left = Object.keys(JSON.parse(fs.readFileSync(path.join(sub, 'cards', 'drafts.json'), 'utf8')));
  assert.deepEqual(left, ['w9|w9/other|1']);
});

test('each send records whether it came from the page or a script', async () => {
  const { q, write } = queueAt('r8', async () => ({ ok: true }));
  write(1, 'w1', cardMail(card()));
  write(2, 'w2', cardMail(card()));
  const [a, b] = q.list().open;
  await q.send(a.key, 'desk', { via: 'page' });
  await q.send(b.key, 'desk', { via: 'something-else' });
  const via = Object.fromEntries(q.list().sent.map((s) => [s.from, s.via]));
  assert.deepEqual(via, { w1: 'page', w2: 'api' });
});
