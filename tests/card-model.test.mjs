/**
 * The pick logic the Cards tab runs (desk/static/card-model.js): nothing is pre-picked, typing with nothing picked
 * picks Something else, Something else with an empty box is not an answer, Take every suggestion fills only the
 * unanswered and keeps notes, and the counts and the sent answer agree with what the page shows.
 *
 * @interacts  reads docs/CARD-FORMAT.md.
 * @deps       node:test, node:assert, node:fs, node:path, ../desk/static/card-model.js.
 * @complexity a few dozen calls on a 2-question card.
 * @alloc      the parsed card.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCard, pickOption, typeNote, questionState, cardCounts, takeSuggestions, cleanPicks, answerBlock, OWN, LATER, CARD_LIMITS } from '../desk/static/card-model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const card = parseCard(fs.readFileSync(path.join(here, '..', 'docs', 'CARD-FORMAT.md'), 'utf8')).card;
const [q1, q2] = card.questions;

test('nothing is pre-picked: a fresh card is all open, and sends as later', () => {
  assert.deepEqual(cardCounts(card, {}), { answered: 0, later: 2, changed: 0, total: 2 });
  assert.equal(questionState(q1, undefined).state, 'open');
  assert.deepEqual(answerBlock(card, {}, 't').answers.map((a) => a.choice), [LATER, LATER]);
});

test('typing in the box with nothing picked picks Something else; with an option picked it is a note', () => {
  const typed = typeNote(undefined, 'ninety six');
  assert.deepEqual(typed, { choice: OWN, note: 'ninety six' });
  assert.deepEqual(questionState(q1, typed), { state: 'answered', choice: OWN, changed: true });
  const noted = typeNote(pickOption(undefined, 'A'), 'keep the gates');
  assert.deepEqual(noted, { choice: 'A', note: 'keep the gates' });
  assert.deepEqual(questionState(q1, noted), { state: 'answered', choice: 'A', changed: false });
  // Clearing the box with nothing else picked leaves Something else checked and the question open.
  assert.equal(questionState(q1, typeNote(typed, '')).state, 'open');
  assert.equal(typeNote(undefined, 'x'.repeat(CARD_LIMITS.noteMax + 1)).note.length, CARD_LIMITS.noteMax);
});

test('Something else with an empty box is not an answer; picking an option keeps the note', () => {
  const own = pickOption(undefined, OWN);
  assert.equal(questionState(q1, own).state, 'open');
  assert.equal(answerBlock(card, { 1: own }, 't').answers[0].choice, LATER);
  assert.deepEqual(pickOption({ choice: OWN, note: 'n' }, 'B'), { choice: 'B', note: 'n' });
});

test('Take every suggestion fills only the unanswered, keeps notes, and leaves changed picks alone', () => {
  const picks = { 1: { choice: 'B', note: 'smaller' }, 2: { choice: null, note: '' } };
  const out = takeSuggestions(card, picks);
  assert.deepEqual(out[1], { choice: 'B', note: 'smaller' });
  assert.deepEqual(out[2], { choice: 'A', note: '' });
  assert.deepEqual(cardCounts(card, out), { answered: 2, later: 0, changed: 1, total: 2 });
  const emptyOwn = takeSuggestions(card, { 1: { choice: OWN, note: ' ' } });
  assert.equal(emptyOwn[1].choice, q1.suggested);
});

test('cleanPicks drops unknown questions and options, and cuts long notes', () => {
  const out = cleanPicks(card, { 1: { choice: 'Z', note: 'kept' }, 2: { choice: 'B', note: 'x'.repeat(CARD_LIMITS.noteMax + 5) }, 9: { choice: 'A', note: '' } });
  assert.deepEqual(Object.keys(out), ['1', '2']);
  assert.deepEqual(out[1], { choice: null, note: 'kept' });
  assert.equal(out[2].note.length, CARD_LIMITS.noteMax);
  assert.equal(questionState(q2, out[2]).changed, true);
});
