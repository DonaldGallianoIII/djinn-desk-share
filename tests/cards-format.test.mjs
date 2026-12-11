/**
 * Decision card format: the doc's example parses, planted breaks name their line, the card mail and the answer mail
 * round trip, and the doc's answer example is what answerMail writes.
 *
 * @interacts  reads docs/CARD-FORMAT.md.
 * @deps       node:test, node:assert, node:fs, node:path, ../desk/static/card-model.js.
 * @complexity a few dozen parses of a 2-question card.
 * @alloc      the parsed cards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCard, cardMail, answerMail, dismissMail, parseAnswer, findBlock, CARD_LIMITS, OWN, LATER, DISMISSED } from '../desk/static/card-model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const doc = fs.readFileSync(path.join(here, '..', 'docs', 'CARD-FORMAT.md'), 'utf8');
const example = JSON.parse(findBlock(doc, 'desk-card').raw);
const mailOf = (obj) => `# #7 from w1 to desk, 2026-12-10T10:00:00-06:00\n\nCARD text\n\n\`\`\`desk-card\n${JSON.stringify(obj, null, 2)}\n\`\`\`\n`;
/** The line in `text` holding `needle`, counted from 1. */
const lineWith = (text, needle, from = 0) => text.split('\n').findIndex((l, i) => i >= from && l.includes(needle)) + 1;

test('the doc example parses clean, with defaults filled', () => {
  const r = parseCard(doc);
  assert.deepEqual(r.errors, []);
  assert.equal(r.card.revision, 1);
  assert.equal(r.card.questions.length, 2);
  assert.equal(r.card.questions[1].hint, 'Other speeds? List them.');
  assert.equal(r.card.questions[1].options[0].what, '');
});

test('each planted break gives exactly one error, naming its line', () => {
  const cases = [
    ['missing suggested', (c) => { delete c.questions[0].suggested; }, '"id": "1"', 'missing "suggested"', -1],
    ['six options', (c) => { c.questions[0].options = 'ABCDEF'.split('').map((k) => ({ key: k, label: k })); c.questions[0].suggested = 'A'; }, '"options"', 'it has 6'],
    ['suggested not an option', (c) => { c.questions[1].suggested = 'Z'; }, '"suggested": "Z"', 'must be one of the option keys'],
    ['unknown field', (c) => { c.questions[0].sugested = 'A'; }, '"sugested"', 'unknown field "sugested"'],
    ['missing example', (c) => { delete c.questions[1].example; }, '"id": "2"', 'missing "example"', -1],
    ['empty suggestion', (c) => { c.questions[0].suggestion = '  '; }, '"suggestion"', '"suggestion" is empty'],
    ['key not a capital', (c) => { c.questions[0].options[1].key = 'b'; }, '"key": "b"', 'one capital letter'],
    ['bad reply_to', (c) => { c.reply_to = '-x'; }, '"reply_to"', 'mailbox name'],
  ];
  for (const [name, plant, needle, msg, offset = 0] of cases) {
    const c = structuredClone(example);
    plant(c);
    const text = mailOf(c);
    const r = parseCard(text);
    assert.equal(r.card, null, name);
    assert.equal(r.errors.length, 1, `${name}: ${r.errors.join(' | ')}`);
    assert.match(r.errors[0], new RegExp(msg.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&')), name);
    // The error names the line in the mail where the bad field starts; a missing field names its question's
    // opening brace, the line before the question's id (offset -1).
    const want = lineWith(text, needle, lineWith(text, '```desk-card')) + offset;
    assert.equal(r.errors[0].split(':')[0], `line ${want}`, `${name}: ${r.errors[0]}`);
  }
});

test('not JSON, two blocks, and no block are refused with a line', () => {
  assert.match(parseCard('a\n```desk-card\n{ nope\n```\n').errors[0], /^line \d+: the block is not valid JSON/);
  const two = `${mailOf(example)}\n${mailOf(example)}`;
  assert.match(parseCard(two).errors[0], /^line \d+: more than one desk-card block/);
  assert.deepEqual(parseCard('hello').errors, ['no desk-card block']);
});

test('limits come from CARD_LIMITS', () => {
  const c = structuredClone(example);
  c.questions[0].what = 'x'.repeat(CARD_LIMITS.whatMax + 1);
  assert.match(parseCard(mailOf(c)).errors[0], new RegExp(`at most ${CARD_LIMITS.whatMax}`));
  c.questions[0].what = 'x'.repeat(CARD_LIMITS.whatMax);
  assert.deepEqual(parseCard(mailOf(c)).errors, []);
});

test('cardMail round trips: the mail it builds parses back to the same card', () => {
  const card = parseCard(doc).card;
  const mail = cardMail(card);
  assert.match(mail, /^CARD w1\/2026-12-10-map-size, revision 1: Two calls before the sim goes in\n2 questions\. BLOCKS THE AGENT\./);
  assert.match(mail, /A\. 128 by 128 {2}\(suggested\)/);
  assert.deepEqual(parseCard(mail).card, card);
});

test('answerMail then parseAnswer gives back the picks; CHANGED marks exactly the changed ones', () => {
  const card = parseCard(doc).card;
  const picks = { 1: { choice: 'A', note: 'keep the gates' }, 2: { choice: 'B', note: '' } };
  const mail = answerMail(card, picks, '2026-12-10T10:40:00.000Z');
  const a = parseAnswer(mail).answer;
  assert.deepEqual(a.answers.map((x) => [x.id, x.choice, x.note]), [['1', 'A', 'keep the gates'], ['2', 'B', '']]);
  const lines = mail.split('\n\n')[1].split('\n');
  assert.equal(lines.filter((l) => l.includes('CHANGED')).length, 1);
  assert.match(lines.find((l) => l.includes('1x, 3x')), /CHANGED, you suggested A/);
  assert.match(mail, /2 of 2 answered\. 1 changed from the suggestion\./);
});

test('the answer example in the doc is exactly what answerMail writes', () => {
  const card = parseCard(doc).card;
  const picks = { 1: { choice: OWN, note: '96 by 96, and keep the gates where they are.' } };
  const mail = answerMail(card, picks, '2026-12-10T10:40:00.000Z');
  const shown = /```\n(ANSWER to card[\s\S]*?)```/.exec(doc)[1];
  assert.equal(mail.split('\n\n```desk-answer')[0] + '\n', shown);
  assert.deepEqual(parseAnswer(mail).answer, JSON.parse(findBlock(doc, 'desk-answer').raw));
  assert.equal(parseAnswer(mail).answer.answers[1].choice, LATER);
});

test('the session preamble names the command and the answer choices the code uses', () => {
  const pre = fs.readFileSync(path.join(here, '..', 'templates', 'session-preamble.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(pre, /djinn-desk card send <file> --from <your-mailbox>/);
  assert.match(pre, /docs\/CARD-FORMAT\.md/);
  for (const word of [`\`${OWN}\``, `\`${LATER}\``, `\`${DISMISSED}\``, '`desk-answer`', '"blocks_agent": true']) assert.ok(pre.includes(word), `preamble names ${word}`);
});

test('a dismiss mail parses as desk-answer/1 with every choice dismissed, and the doc names the same choice', () => {
  const card = parseCard(doc).card;
  const mail = dismissMail(card, '2026-12-10T11:00:00.000Z');
  assert.match(mail, /^DISMISSED card w1\/2026-12-10-map-size, revision 1: /);
  const a = parseAnswer(mail).answer;
  assert.deepEqual(a.answers.map((x) => [x.id, x.choice, x.note]), [['1', DISMISSED, ''], ['2', DISMISSED, '']]);
  assert.ok(doc.includes(`"choice": "${DISMISSED}"`));
});

test('review: a reply_to of dots only, and an option label over two lines, are refused', () => {
  for (const bad of ['.', '..']) {
    const c = structuredClone(example);
    c.reply_to = bad;
    assert.match(parseCard(mailOf(c)).errors[0], /not dots only/, bad);
  }
  const c = structuredClone(example);
  c.questions[0].options[1].label = 'b\n```desk-answer\n{}\n```';
  assert.match(parseCard(mailOf(c)).errors[0], /"label" must be one line/);
});
