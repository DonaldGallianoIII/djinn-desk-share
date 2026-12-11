/**
 * Decision cards: the desk-card/1 format an agent sends, and the desk-answer/1 reply the Desk mails back. Parse and
 * validate a card, build the card mail, the pick logic the page runs, and the answer mail Save and send writes.
 * One module for the page, the server and the CLI, so what the page shows and what the mail says cannot differ.
 * Plain ES module: no DOM, no node imports.
 *
 * Format and layout: docs/CARD-FORMAT.md; plan: docs/plans/decision-cards-2026-12-07.md (2026-12-10 amendment).
 *
 * Model:  Claude Opus 5.5, 2026-12-10
 * Status: tested by tests/cards-format.test.mjs and tests/card-model.test.mjs
 *
 * A pick is { choice, note }: choice is an option key, OWN ("Something else"), or null (nothing picked yet); note is
 * the text in the box under the options. The Desk adds the Something else option itself; an agent never writes it.
 *
 * @interacts  none; pure.
 * @deps       ./json-lines.js.
 * @complexity parseCard O(n) in the mail's characters plus O(Q * O) over questions and options; the rest O(Q * O).
 *             Q is at most CARD_LIMITS.questionsMax (40), O at most CARD_LIMITS.optionsMax (5).
 * @alloc      the parsed card, its line map, and the strings returned.
 */
import { jsonLines } from './json-lines.js';

export const CARD_FORMAT = 'desk-card/1';
export const ANSWER_FORMAT = 'desk-answer/1';
/** The choice for "Something else": the typed answer is the note. */
export const OWN = 'own';
/** The choice sent for a question left unanswered at Save and send: ask again later. */
export const LATER = 'later';
/** The choice sent for every question when the owner dismisses a card: closed without an answer, do not ask again. */
export const DISMISSED = 'dismissed';
export const OWN_LABEL = 'Something else: I write it in the box below';
export const NOTE_HINT = 'Your own answer, or a note on the option you picked.';

/** Every limit of the format, in characters unless named otherwise. docs/CARD-FORMAT.md repeats them. */
export const CARD_LIMITS = {
  cardIdMax: 120, titleMax: 120, introMax: 1000, metaMax: 200, nameMax: 64,
  questionsMin: 1, questionsMax: 40, questionIdMax: 16, questionMax: 200, topicMax: 60,
  whatMax: 800, exampleMax: 800, whyMax: 2000, suggestionMax: 800, hintMax: 200,
  optionsMin: 2, optionsMax: 5, labelMax: 80, optionWhatMax: 300, noteMax: 4000,
};

const CARD_ID_RE = /^[A-Za-z0-9._/-]+$/;
/** deskmail's mailbox name rule (mail/deskmail.py check_name): NAME_RE, and not dots only ("." or ".."). */
const NAME_RE = /^(?!-)(?!\.+$)[A-Za-z0-9._-]+$/;
const KEY_RE = /^[A-Z]$/;
const CARD_FIELDS = new Set(['format', 'card_id', 'revision', 'reply_to', 'title', 'intro', 'blocks_agent', 'repo', 'branch', 'plan_id', 'questions']);
const QUESTION_FIELDS = new Set(['id', 'question', 'topic', 'what', 'example', 'why_it_matters', 'suggestion', 'options', 'suggested', 'own_answer']);
const OPTION_FIELDS = new Set(['key', 'label', 'what']);
const OWN_FIELDS = new Set(['hint']);
/** Required long text fields of a question, with their limit and the label the page shows. */
const QUESTION_TEXT = [['what', 'whatMax', 'What'], ['example', 'exampleMax', 'Example'], ['why_it_matters', 'whyMax', 'Why it matters'], ['suggestion', 'suggestionMax', 'My suggestion']];
export const QUESTION_LABELS = QUESTION_TEXT.map(([k, , label]) => [k, label]);

/** The fenced block of one language: { raw, line } (line of the block's first JSON line), null if none, or { error }. */
export function findBlock(text, lang) {
  const re = new RegExp('^```' + lang + '[ \\t]*\\r?\\n([\\s\\S]*?)^```[ \\t]*$', 'gm');
  const found = [...String(text).matchAll(re)];
  if (!found.length) return null;
  const line = String(text).slice(0, found[0].index).split('\n').length + 1;
  if (found.length > 1) return { error: `line ${String(text).slice(0, found[1].index).split('\n').length}: more than one ${lang} block; send one per mail` };
  return { raw: found[0][1], line };
}

/** A text field may be one string or a list of lines. Returns the string, or null. */
function textOf(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join('\n');
  return null;
}

/**
 * Parse and validate the desk-card block in a mail (or a card file holding only JSON, when `bare`).
 * Returns { card, errors, line }: card is null when there are errors. Every error starts with "line N:", the line in
 * the text given. Unknown fields are errors, so a typo is caught at send time.
 * @complexity O(n + Q * O), n characters of text
 * @alloc      the card, the line map
 */
export function parseCard(text, { bare = false } = {}) {
  const found = bare ? { raw: String(text), line: 1 } : findBlock(text, 'desk-card');
  if (!found) return { card: null, errors: ['no desk-card block'], line: null };
  if (found.error) return { card: null, errors: [found.error], line: null };
  const { raw, line } = found;
  let c;
  try { c = JSON.parse(raw); } catch (e) {
    const pos = /position (\d+)/.exec(e.message);
    const at = pos ? line + raw.slice(0, Number(pos[1])).split('\n').length - 1 : line;
    return { card: null, errors: [`line ${at}: the block is not valid JSON: ${e.message}`], line };
  }
  if (!c || typeof c !== 'object' || Array.isArray(c)) return { card: null, errors: [`line ${line}: the block must be a JSON object`], line };
  const lines = jsonLines(raw);
  const lineOf = (ptr) => { for (let p = ptr; ; p = p.slice(0, p.lastIndexOf('/'))) { if (lines.has(p)) return line + lines.get(p) - 1; if (!p) return line; } };
  const errors = [];
  const err = (ptr, msg) => errors.push(`line ${lineOf(ptr)}: ${msg}`);
  const L = CARD_LIMITS;
  const str = (ptr, v, max, name, { required = true, oneLine = false, list = false } = {}) => {
    const t = list ? textOf(v) : (typeof v === 'string' ? v : null);
    if (v === undefined) { if (required) err(ptr, `missing "${name}"`); return undefined; }
    if (t === null) { err(ptr, `"${name}" must be text${list ? ' (one string or a list of lines)' : ''}`); return undefined; }
    if (required && !t.trim()) err(ptr, `"${name}" is empty`);
    if (t.length > max) err(ptr, `"${name}" is ${t.length} characters; at most ${max}`);
    if (oneLine && /[\r\n]/.test(t)) err(ptr, `"${name}" must be one line`);
    return t;
  };
  const unknown = (obj, allowed, ptr, where) => { for (const k of Object.keys(obj)) if (!allowed.has(k)) err(`${ptr}/${k}`, `${where}unknown field "${k}"`); };

  unknown(c, CARD_FIELDS, '', '');
  if (c.format !== CARD_FORMAT) err('/format', `"format" must be "${CARD_FORMAT}"`);
  const card = { format: CARD_FORMAT };
  const id = str('/card_id', c.card_id, L.cardIdMax, 'card_id', { oneLine: true });
  if (typeof id === 'string' && id && !CARD_ID_RE.test(id)) err('/card_id', '"card_id" may hold letters, digits, . _ - / only');
  card.card_id = id;
  if (c.revision === undefined) card.revision = 1;
  else if (!Number.isInteger(c.revision) || c.revision < 1) err('/revision', '"revision" must be a whole number, 1 or more');
  else card.revision = c.revision;
  if (c.reply_to !== undefined) {
    const r = str('/reply_to', c.reply_to, L.nameMax, 'reply_to', { oneLine: true });
    if (typeof r === 'string' && !NAME_RE.test(r)) err('/reply_to', '"reply_to" must be a mailbox name: letters, digits, dot, dash, underscore; no leading dash; not dots only');
    card.reply_to = r;
  }
  card.title = str('/title', c.title, L.titleMax, 'title', { oneLine: true });
  card.intro = str('/intro', c.intro, L.introMax, 'intro', { required: false, list: true }) || '';
  if (c.blocks_agent !== undefined && typeof c.blocks_agent !== 'boolean') err('/blocks_agent', '"blocks_agent" must be true or false');
  card.blocks_agent = c.blocks_agent === true;
  for (const k of ['repo', 'branch', 'plan_id']) card[k] = str(`/${k}`, c[k], L.metaMax, k, { required: false, oneLine: true }) || '';

  card.questions = [];
  if (!Array.isArray(c.questions)) err('/questions', c.questions === undefined ? 'missing "questions"' : '"questions" must be a list');
  else if (c.questions.length < L.questionsMin || c.questions.length > L.questionsMax) err('/questions', `"questions" must hold ${L.questionsMin} to ${L.questionsMax}; it has ${c.questions.length}`);
  const qids = new Set();
  for (const [i, q] of (Array.isArray(c.questions) ? c.questions : []).entries()) {
    const ptr = `/questions/${i}`;
    const where = `question ${i + 1}: `;
    if (!q || typeof q !== 'object' || Array.isArray(q)) { err(ptr, `${where}must be an object`); continue; }
    unknown(q, QUESTION_FIELDS, ptr, where);
    const qerr = (p, msg) => err(p, `${where}${msg}`);
    const qstr = (k, max, opts) => { const before = errors.length; const v = str(`${ptr}/${k}`, q[k], max, k, opts); for (let e = before; e < errors.length; e++) errors[e] = errors[e].replace(/^(line \d+: )/, `$1${where}`); return v; };
    const out = {};
    out.id = qstr('id', L.questionIdMax, { oneLine: true });
    if (typeof out.id === 'string') { if (qids.has(out.id)) qerr(`${ptr}/id`, `duplicate id "${out.id}"`); qids.add(out.id); }
    out.question = qstr('question', L.questionMax, { oneLine: true });
    out.topic = qstr('topic', L.topicMax, { required: false, oneLine: true }) || '';
    for (const [k, lim] of QUESTION_TEXT) out[k] = qstr(k, L[lim], { list: true });
    out.options = [];
    if (!Array.isArray(q.options)) qerr(`${ptr}/options`, q.options === undefined ? 'missing "options"' : '"options" must be a list');
    else if (q.options.length < L.optionsMin || q.options.length > L.optionsMax) qerr(`${ptr}/options`, `"options" must hold ${L.optionsMin} to ${L.optionsMax}; it has ${q.options.length}. The Desk adds "Something else" itself`);
    const keys = new Set();
    for (const [j, o] of (Array.isArray(q.options) ? q.options : []).entries()) {
      const op = `${ptr}/options/${j}`;
      if (!o || typeof o !== 'object' || Array.isArray(o)) { qerr(op, `option ${j + 1} must be an object`); continue; }
      unknown(o, OPTION_FIELDS, op, where);
      if (typeof o.key !== 'string' || !KEY_RE.test(o.key)) qerr(`${op}/key`, `option ${j + 1}: "key" must be one capital letter`);
      else if (keys.has(o.key)) qerr(`${op}/key`, `option ${j + 1}: duplicate key "${o.key}"`);
      else keys.add(o.key);
      const label = typeof o.label === 'string' ? o.label : null;
      if (label === null || !label.trim()) qerr(`${op}/label`, `option ${j + 1}: missing "label"`);
      else if (label.length > L.labelMax) qerr(`${op}/label`, `option ${j + 1}: "label" is ${label.length} characters; at most ${L.labelMax}`);
      else if (/[\r\n]/.test(label)) qerr(`${op}/label`, `option ${j + 1}: "label" must be one line`);
      const what = o.what === undefined ? '' : (typeof o.what === 'string' ? o.what : null);
      if (what === null) qerr(`${op}/what`, `option ${j + 1}: "what" must be text`);
      else if (/[\r\n]/.test(what) || what.length > L.optionWhatMax) qerr(`${op}/what`, `option ${j + 1}: "what" must be one line, at most ${L.optionWhatMax} characters`);
      out.options.push({ key: o.key, label: label || '', what: what || '' });
    }
    if (q.suggested === undefined) qerr(ptr, 'missing "suggested"');
    else if (!keys.has(q.suggested)) qerr(`${ptr}/suggested`, `"suggested" must be one of the option keys${keys.size ? ` (${[...keys].join(', ')})` : ''}`);
    out.suggested = q.suggested;
    out.hint = '';
    if (q.own_answer !== undefined) {
      if (!q.own_answer || typeof q.own_answer !== 'object' || Array.isArray(q.own_answer)) qerr(`${ptr}/own_answer`, '"own_answer" must be an object: { "hint": text }');
      else {
        unknown(q.own_answer, OWN_FIELDS, `${ptr}/own_answer`, where);
        const hint = q.own_answer.hint;
        if (hint !== undefined && (typeof hint !== 'string' || hint.length > L.hintMax)) qerr(`${ptr}/own_answer/hint`, `"hint" must be text, at most ${L.hintMax} characters`);
        else out.hint = hint || '';
      }
    }
    card.questions.push(out);
  }
  // Top to bottom, the order a person fixes them in (checks run field by field, not line by line).
  const lineNo = (e) => Number((/^line (\d+)/.exec(e) || [])[1]) || 0;
  errors.sort((a, b) => lineNo(a) - lineNo(b));
  return errors.length ? { card: null, errors, line } : { card, errors, line };
}

/* ---------- the pick logic the page runs ---------- */

/** The choice a pick sends: an option key, OWN, or LATER (nothing picked; or Something else with an empty box). */
export function choiceOf(pick) {
  const p = pick || {};
  const note = String(p.note || '').trim();
  if (p.choice && p.choice !== OWN) return p.choice;
  if (note) return OWN;   // Something else picked, or nothing picked and the box typed in
  return LATER;
}

/** True when the question has an answer that Save and send will carry as a choice, not as later. */
export function isAnswered(pick) { return choiceOf(pick) !== LATER; }

/** The question's state for the page: 'open' or 'answered'; and whether the answer differs from the suggestion. */
export function questionState(q, pick) {
  const choice = choiceOf(pick);
  return { state: choice === LATER ? 'open' : 'answered', choice, changed: choice !== LATER && choice !== q.suggested };
}

/** Counts for a card's Save and send bar: answered, later (not answered), changed from the suggestion, total. */
export function cardCounts(card, picks) {
  let answered = 0, changed = 0;
  for (const q of card.questions) {
    const s = questionState(q, (picks || {})[q.id]);
    if (s.state === 'answered') answered++;
    if (s.changed) changed++;
  }
  return { answered, later: card.questions.length - answered, changed, total: card.questions.length };
}

/** A click on an option row (an option key or OWN): the note stays. */
export function pickOption(pick, choice) { return { choice, note: (pick && pick.note) || '' }; }

/** Typing in the box. With nothing picked yet, typing picks Something else, as the box's label says. */
export function typeNote(pick, note) {
  const choice = pick && pick.choice ? pick.choice : (String(note).trim() ? OWN : null);
  return { choice, note: String(note).slice(0, CARD_LIMITS.noteMax) };
}

/** "Take every suggestion": each unanswered question gets its suggestion; answered ones and every note are kept. */
export function takeSuggestions(card, picks) {
  const out = { ...(picks || {}) };
  for (const q of card.questions) {
    const p = out[q.id] || { choice: null, note: '' };
    if (!isAnswered(p) || (p.choice === OWN && !String(p.note || '').trim())) out[q.id] = { choice: q.suggested, note: p.note || '' };
  }
  return out;
}

/** Keep only picks that still fit the card: known question ids, known option keys or OWN, notes cut to the limit. */
export function cleanPicks(card, picks) {
  const out = {};
  for (const q of card.questions) {
    const p = (picks || {})[q.id];
    if (!p || typeof p !== 'object') continue;
    const keys = new Set(q.options.map((o) => o.key));
    const choice = p.choice === OWN || keys.has(p.choice) ? p.choice : null;
    const note = String(p.note == null ? '' : p.note).slice(0, CARD_LIMITS.noteMax);
    if (choice || note) out[q.id] = { choice, note };
  }
  return out;
}

/* ---------- mails ---------- */

const labelOf = (q, key) => (q.options.find((o) => o.key === key) || {}).label || key;
const indent = (t, pad) => String(t).split('\n').map((l) => pad + l).join('\n');

/**
 * The mail body an agent sends: a plain text copy of the questions for anyone reading the inbox in a terminal, then
 * the desk-card block the Desk reads.
 */
export function cardMail(card) {
  const n = card.questions.length;
  const out = [
    `CARD ${card.card_id}, revision ${card.revision || 1}: ${card.title}`,
    `${n} question${n === 1 ? '' : 's'}.${card.blocks_agent ? ' BLOCKS THE AGENT.' : ''} Answer in Djinn Desk, Cards tab.`,
    '',
  ];
  card.questions.forEach((q, i) => {
    out.push(`Q${i + 1}. ${q.question}`);
    for (const o of q.options) out.push(`   ${o.key}. ${o.label}${o.key === q.suggested ? '  (suggested)' : ''}`);
    out.push('   Or write your own.');
  });
  const block = { format: CARD_FORMAT, ...card };
  for (const k of ['intro', 'repo', 'branch', 'plan_id']) if (!block[k]) delete block[k];
  if (!block.blocks_agent) delete block.blocks_agent;
  block.questions = card.questions.map((q) => {
    const o = { ...q, options: q.options.map((x) => (x.what ? x : { key: x.key, label: x.label })) };
    if (!o.topic) delete o.topic;
    if (o.hint) o.own_answer = { hint: o.hint };
    delete o.hint;
    return o;
  });
  out.push('', '```desk-card', JSON.stringify(block, null, 2), '```');
  return out.join('\n');
}

/** The desk-answer/1 block for a card and its picks. `answeredAt` is an ISO time the caller reads. */
export function answerBlock(card, picks, answeredAt) {
  return {
    format: ANSWER_FORMAT, card_id: card.card_id, revision: card.revision || 1, answered_at: answeredAt,
    answers: card.questions.map((q) => {
      const p = (picks || {})[q.id] || {};
      const choice = choiceOf(p);
      return { id: q.id, choice, suggested: q.suggested, note: String(p.note || '').trim().slice(0, CARD_LIMITS.noteMax) };
    }),
  };
}

/**
 * The reply mail Save and send writes: readable lines first, then one desk-answer block the agent parses.
 * @complexity O(Q * O)
 * @alloc      the mail text
 */
export function answerMail(card, picks, answeredAt) {
  const block = answerBlock(card, picks, answeredAt);
  const c = cardCounts(card, picks);
  const out = [
    `ANSWER to card ${card.card_id}, revision ${card.revision || 1}: ${card.title}`,
    `${c.answered} of ${c.total} answered. ${c.changed} changed from the suggestion.${c.later ? ` ${c.later} not answered, sent as later: ask again.` : ''}`,
    '',
  ];
  card.questions.forEach((q, i) => {
    const a = block.answers[i];
    out.push(`Q${i + 1}. ${q.question}`);
    if (a.choice === LATER) out.push('    Not answered: ask again later.');
    else if (a.choice === OWN) out.push(`    Something else (CHANGED, you suggested ${q.suggested}):`, indent(a.note, '      '));
    else out.push(`    ${a.choice}. ${labelOf(q, a.choice)}  ${a.choice === q.suggested ? '(your suggestion)' : `(CHANGED, you suggested ${q.suggested})`}`);
    if (a.note && a.choice !== OWN) out.push(`    Note: ${a.note.split('\n').join('\n          ')}`);
  });
  out.push('', '```desk-answer', JSON.stringify(block, null, 2), '```');
  return out.join('\n');
}

/**
 * The reply mail Dismiss writes: the card is closed without an answer, every question's choice is DISMISSED, and the
 * agent should not ask again unless something changes. Same desk-answer/1 block, so an agent parses it the same way.
 * @complexity O(Q)
 * @alloc      the mail text
 */
export function dismissMail(card, answeredAt) {
  const block = dismissBlock(card, answeredAt);
  const out = [
    `DISMISSED card ${card.card_id}, revision ${card.revision || 1}: ${card.title}`,
    'The owner closed this card without answering. Do not ask these again unless something changes; if you are blocked on one, pick the safest path or stop and say so.',
    '',
    ...card.questions.map((q, i) => `Q${i + 1}. ${q.question}\n    Dismissed.`),
    '', '```desk-answer', JSON.stringify(block, null, 2), '```',
  ];
  return out.join('\n');
}

/** The desk-answer/1 block for a dismissed card: every answer's choice is DISMISSED, with no note. */
export function dismissBlock(card, answeredAt) {
  return { format: ANSWER_FORMAT, card_id: card.card_id, revision: card.revision || 1, answered_at: answeredAt,
    answers: card.questions.map((q) => ({ id: q.id, choice: DISMISSED, suggested: q.suggested, note: '' })) };
}

/** Parse the desk-answer block in a reply mail. Returns { answer, errors }. For agents and tests. */
export function parseAnswer(text) {
  const found = findBlock(text, 'desk-answer');
  if (!found) return { answer: null, errors: ['no desk-answer block'] };
  if (found.error) return { answer: null, errors: [found.error] };
  let a;
  try { a = JSON.parse(found.raw); } catch (e) { return { answer: null, errors: [`line ${found.line}: the block is not valid JSON: ${e.message}`] }; }
  const errors = [];
  if (!a || a.format !== ANSWER_FORMAT) errors.push(`line ${found.line}: "format" must be "${ANSWER_FORMAT}"`);
  if (!a || !Array.isArray(a.answers)) errors.push(`line ${found.line}: "answers" must be a list`);
  return errors.length ? { answer: null, errors } : { answer: a, errors };
}
