/**
 * The decision card queue: cards read from the Desk's inbox, the owner's drafts, and Save and send.
 *
 * Model:  Claude Opus 5.5, 2026-12-10
 * Status: tested by tests/desk-cards.test.mjs
 *
 * Cards come from <mail root>/mail/to-<CONFIG.cards.mailbox>/, unread and read/, read only. A message file never
 * changes once written (its name carries the sequence number), so each is parsed once and cached by name; a poll is
 * one readdir per folder. A mail with no desk-card block is not a card and is skipped (it still shows in Mailbox).
 *
 * What the queue keeps, under DESK_HOME/state/cards/ (owner-only, like the rest of state):
 *   drafts.json          the picks being made, by card key, each with a revision for stale-write refusal
 *   answered.jsonl       one line per Save and send or Dismiss (dismissed: true): the card, the picks, the answer, the time,
 *                        and via: "page" when the Desk page sent it, else "api" (a script). A script can send the page's
 *                        header, so via is a record of honest callers, not a security check. This is what makes a
 *                        card SENT; where its mail file sits is a convenience, not the truth
 *   errors-mailed.jsonl  the broken card mails whose sender was mailed the errors, so each sender hears once
 *   status.json          { openCards, openQuestions, blocking, broken }: the counts the Claude Code status line shows
 *                        (desk/bin/statusline.mjs), rewritten only when they change
 *
 * A card key is "<sender>|<card_id>|<revision>". A higher revision of one card_id from one sender replaces the lower
 * one while it is open; the old draft carries over where question ids and option keys still match.
 *
 * @interacts  reads the inbox folders and their message files; reads and writes the state files above (temp
 *             file then rename for drafts.json and status.json); calls the injected sendMail (deskmail send) and fileMail (deskmail
 *             file) on Save and send, and on the timer for older revisions of a closed card (fileSuperseded), and
 *             sendMail once per broken unread card.
 * @deps       node:fs, node:path, ../static/card-model.js.
 * @complexity scan O(F) readdir entries plus one read and parse per new file (n characters each), then one build for
 *             status.json; build O(C log C)
 *             over C card mails; a draft or send O(Q * O) for its card. F and C are the inbox size (hundreds).
 * @alloc      one cache entry per message file in the inbox (its parsed card or errors), the drafts map, the map of
 *             answered keys to their mail files, the set of keys being sent, and the last CONFIG.cards.answeredKeep answered records; all live as long as the queue.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseCard, findBlock, cleanPicks, answerMail, answerBlock, dismissMail, dismissBlock, cardCounts } from '../static/card-model.js';

const MSG_RE = /^(\d{6,})-from-(.+)\.md$/;
const HEADER_TIME_RE = /,\s*(\S+)\s*$/;
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;

/** The key a card is stored and addressed by. */
export function cardKey(from, card) { return `${from}|${card.card_id}|${card.revision}`; }

/** Read a JSON-lines file; a torn line is skipped. */
function readJsonl(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of text.split('\n')) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* torn line */ } }
  return out;
}

/**
 * Make a queue. Every outside effect is injected so tests can drive it.
 * @param {{ mailRoot: string, stateDir: string, mailbox: string, now: () => number,
 *           sendMail: (from: string, to: string, text: string) => Promise<{ok: boolean, error?: string}>,
 *           fileMail: (file: string) => Promise<{ok: boolean, error?: string}>,
 *           coordinator?: string|null, answeredKeep: number, mailMaxBytes: number }} opts
 * @returns {{ scan: () => boolean, list: () => object, saveDraft: Function, send: Function }}
 */
export function createCardQueue({ mailRoot, stateDir, mailbox, now, sendMail, fileMail, coordinator = null, answeredKeep, mailMaxBytes }) {
  const box = path.join(mailRoot, 'mail', `to-${mailbox}`);
  const dir = path.join(stateDir, 'cards');
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const draftsFile = path.join(dir, 'drafts.json');
  const answeredFile = path.join(dir, 'answered.jsonl');
  const errorsFile = path.join(dir, 'errors-mailed.jsonl');
  const statusFile = path.join(dir, 'status.json');
  let lastStatus = '';

  const parsed = new Map();   // file name -> { file, number, from, at, card, errors, folder }
  let drafts = {};
  try { drafts = JSON.parse(fs.readFileSync(draftsFile, 'utf8')) || {}; } catch { /* none yet */ }
  const answered = new Map();   // card key -> the mail file it was answered from
  let recent = [];
  for (const a of readJsonl(answeredFile)) { answered.set(a.key, a.file); recent.push(a); }
  recent = recent.slice(-answeredKeep);
  const errorsMailed = new Set(readJsonl(errorsFile).map((e) => e.file));
  const sending = new Set();    // card keys with a Save and send in flight: a second send and any draft save wait it out
  let version = 0;   // rises when the inbox shows a new card mail; the server broadcasts on a change

  function append(file, obj) { fs.appendFileSync(file, JSON.stringify(obj) + '\n', { mode: PRIVATE_FILE_MODE }); }
  function writeDrafts() {
    const tmp = `${draftsFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(drafts), { mode: PRIVATE_FILE_MODE });
    fs.renameSync(tmp, draftsFile);
  }

  /** Parse one message file into a cache entry, or null when it holds no desk-card block. */
  function parseFile(full, name, folder) {
    const m = MSG_RE.exec(name);
    const base = { file: name, number: Number(m[1]), from: m[2], folder };
    let size = 0;
    try { size = fs.statSync(full).size; } catch { return null; }
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch { return null; }
    if (!findBlock(text, 'desk-card')) return null;   // not a card, whatever its size
    if (size > mailMaxBytes) return { ...base, at: null, card: null, errors: [`the mail is ${size} bytes; a card mail may be at most ${mailMaxBytes}`] };
    const head = text.slice(0, text.indexOf('\n'));
    const at = (HEADER_TIME_RE.exec(head) || [])[1] || null;
    const r = parseCard(text);
    return { ...base, at, card: r.card, errors: r.card ? null : r.errors };
  }

  /**
   * Read the inbox folders; parse only file names not seen before. Returns true when a new card mail appeared.
   * A file seen in unread and now in read/ only changes its folder.
   */
  function scan() {
    let added = false;
    for (const [folder, d] of [['unread', box], ['read', path.join(box, 'read')]]) {
      let names = [];
      try { names = fs.readdirSync(d); } catch { continue; }
      for (const name of names) {
        if (!MSG_RE.test(name)) continue;
        const seen = parsed.get(name);
        if (seen !== undefined) { if (seen) seen.folder = folder; continue; }
        const e = parseFile(path.join(d, name), name, folder);
        parsed.set(name, e);   // null marks "not a card", so it is not read again
        if (e) added = true;
      }
    }
    if (added) version++;
    publish();
    return added;
  }

  /**
   * Write status.json when the counts changed: what the status line of every session shows, so a card is seen even
   * with the Desk tab closed. Temp file then rename, so a reader never sees half a file.
   */
  function publish() {
    const { open, errors } = build();
    const text = JSON.stringify({ openCards: open.length, openQuestions: open.reduce((n, c) => n + c.card.questions.length, 0),
      blocking: open.filter((c) => c.card.blocks_agent).length, broken: errors.length });
    if (text === lastStatus) return;
    const tmp = `${statusFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, text, { mode: PRIVATE_FILE_MODE });
    fs.renameSync(tmp, statusFile);
    lastStatus = text;
  }

  /** The draft for a card key; a newer revision with no draft of its own takes the last revision's, cleaned. */
  function draftFor(key, card, olderKeys) {
    if (drafts[key]) return drafts[key];
    for (const k of olderKeys) if (drafts[k]) return { picks: cleanPicks(card, drafts[k].picks), revision: 0, carried: true };
    return { picks: {}, revision: 0 };
  }

  /** One entry of the errors list. `mailed` says whether its sender was told (the page says so only when true). */
  function errorEntry(e, errs) { return { file: e.file, from: e.from, at: e.at, folder: e.folder, errors: errs, mailed: errorsMailed.has(e.file) }; }

  /** Open cards (current revisions not yet sent), broken card mails, and the recent sent ones. */
  function build() {
    const groups = new Map();   // "<from>|<card_id>" -> entries, any revision
    const errors = [];
    for (const e of parsed.values()) {
      if (!e) continue;
      if (e.errors) { errors.push(errorEntry(e, e.errors)); continue; }
      const g = `${e.from}|${e.card.card_id}`;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(e);
    }
    const open = [];
    for (const list of groups.values()) {
      list.sort((a, b) => b.card.revision - a.card.revision || b.number - a.number);
      const cur = list[0];
      const key = cardKey(cur.from, cur.card);
      if (answered.has(key)) {
        // The same card_id and revision mailed again after it was answered: say so instead of hiding it.
        for (const e of list) {
          if (e.card.revision === cur.card.revision && e.file !== answered.get(key) && e.number > Number((MSG_RE.exec(answered.get(key) || '') || [])[1] || 0)) {
            errors.push(errorEntry(e, [`card ${e.card.card_id} revision ${e.card.revision} was already answered; to ask again, send it with "revision": ${e.card.revision + 1}`]));
          }
        }
        continue;
      }
      const older = list.slice(1).filter((e) => e.card.revision < cur.card.revision);
      const d = draftFor(key, cur.card, older.map((e) => cardKey(e.from, e.card)));
      open.push({ key, file: cur.file, number: cur.number, from: cur.from, at: cur.at, card: cur.card,
        replyTo: cur.card.reply_to || cur.from, picks: d.picks, draftRevision: d.revision, carried: !!d.carried,
        replaces: [...new Set(older.map((e) => e.card.revision))], counts: cardCounts(cur.card, d.picks) });
    }
    // Cards that block an agent first, then oldest first: the queue is a to-do list.
    open.sort((a, b) => (b.card.blocks_agent - a.card.blocks_agent) || a.number - b.number);
    errors.sort((a, b) => a.file < b.file ? -1 : 1);
    return { open, errors };
  }

  /** The queue for GET /api/cards. openQuestions counts the questions in cards not yet sent. */
  function list() {
    scan();
    const { open, errors } = build();
    const sent = recent.slice().reverse().map((a) => ({ key: a.key, from: a.from, card: a.card, picks: a.picks, to: a.to, sentAt: a.sent_at, dismissed: !!a.dismissed, via: a.via || null, counts: cardCounts(a.card, a.picks) }));
    return { open, errors, sent, openCards: open.length, openQuestions: open.reduce((n, c) => n + c.card.questions.length, 0), version };
  }

  /**
   * Mail each broken, unread card's sender its errors, once per mail file. A mail that fails is tried again on the
   * next tick; only a sent one is recorded. A card already read by someone, or sent by the Desk itself, is not mailed.
   */
  async function mailErrors(from) {
    for (const e of build().errors) {
      if (e.folder !== 'unread' || errorsMailed.has(e.file) || e.from === from) continue;
      const text = [`CARD NOT SHOWN: your decision card in ${e.file} has ${e.errors.length} problem(s). The owner did not see it.`,
        'Fix it and send it again (djinn-desk card check FILE shows the same list):', '', ...e.errors].join('\n');
      const m = await sendMail(from, e.from, text);
      if (!m || !m.ok) continue;
      errorsMailed.add(e.file);
      append(errorsFile, { file: e.file, from: e.from, at: new Date(now()).toISOString() });
    }
  }

  /**
   * File (move to read/) every unread card mail superseded by an answered higher revision of the same card, so the
   * Desk's inbox count drops when a card closes. Older revisions are never open themselves (build shows only the
   * newest), so before this they stayed unread for good. A mail that fails to move is tried again next time.
   * @complexity O(A + F): A answered keys, F cached inbox files.
   */
  async function fileSuperseded() {
    const top = new Map();   // "<from>|<card_id>" -> highest answered revision
    for (const k of answered.keys()) {
      const cut = k.lastIndexOf('|');
      const g = k.slice(0, cut);
      const rev = Number(k.slice(cut + 1));
      if (!(top.get(g) >= rev)) top.set(g, rev);
    }
    for (const e of parsed.values()) {
      if (!e || !e.card || e.folder !== 'unread') continue;
      const rev = top.get(`${e.from}|${e.card.card_id}`);
      if (rev === undefined || e.card.revision >= rev) continue;
      const f = await fileMail(e.file);
      if (f.ok) e.folder = 'read';
    }
  }

  /** An open card by key, or null. */
  function findOpen(key) { return build().open.find((c) => c.key === key) || null; }

  /**
   * Save one card's picks. `revision` is the draft revision the page last saw; a stale one is refused.
   * Returns [status, body].
   */
  function saveDraft(key, revision, picks) {
    scan();
    const c = findOpen(String(key || ''));
    if (!c) return [404, { error: 'no open card with that key; it may have been sent or replaced' }];
    const cur = drafts[c.key] ? drafts[c.key].revision : 0;
    if (sending.has(c.key)) return [409, { error: 'this card is being sent; the change was not saved', current: { revision: cur } }];
    if (Number(revision) !== cur) return [409, { error: 'changed in another tab; reload', current: { revision: cur } }];
    const next = { picks: cleanPicks(c.card, picks), revision: cur + 1, updated_at: new Date(now()).toISOString() };
    drafts[c.key] = next;
    writeDrafts();
    return [200, { revision: next.revision, updated_at: next.updated_at, counts: cardCounts(c.card, next.picks) }];
  }

  /**
   * Save and send: mail the answer built from the saved draft to the card's reply_to, record it, file the card's
   * mail, and tell the coordinator in one line. A failed mail leaves the card open. With `dismiss`, the card is closed
   * without an answer instead: every choice is "dismissed" and the picks are not sent. Returns [status, body].
   */
  async function send(key, from, { dismiss = false, via = 'api' } = {}) {
    scan();
    const c = findOpen(String(key || ''));
    if (!c) return [404, { error: 'no open card with that key; it may have been sent already' }];
    if (sending.has(c.key)) return [409, { error: 'this card is already being sent' }];
    sending.add(c.key);
    try { return await sendOpen(c, from, dismiss, via === 'page' ? 'page' : 'api'); } finally { sending.delete(c.key); }
  }

  /** The body of send(), run while the card's key is held in `sending`. */
  async function sendOpen(c, from, dismiss, via) {
    const sentAt = new Date(now()).toISOString();
    const text = dismiss ? dismissMail(c.card, sentAt) : answerMail(c.card, c.picks, sentAt);
    const m = await sendMail(from, c.replyTo, text);
    if (!m.ok) return [502, { sent: false, error: m.error || 'the mail failed', mail: text }];
    answered.set(c.key, c.file);
    const rec = { key: c.key, from: c.from, to: c.replyTo, file: c.file, card: c.card, picks: dismiss ? {} : c.picks,
      answer: dismiss ? dismissBlock(c.card, sentAt) : answerBlock(c.card, c.picks, sentAt), sent_at: sentAt, dismissed: dismiss, via };
    append(answeredFile, rec);
    recent = [...recent, rec].slice(-answeredKeep);
    publish();
    // The card's drafts at every revision go: an older revision's draft has nothing left to carry into.
    const group = `${c.from}|${c.card.card_id}|`;
    for (const k of Object.keys(drafts)) if (k.startsWith(group)) delete drafts[k];
    writeDrafts();
    const warnings = [];
    if (parsed.get(c.file) && parsed.get(c.file).folder === 'unread') {
      const f = await fileMail(c.file);
      if (f.ok) parsed.get(c.file).folder = 'read';
      else warnings.push(`sent, but the card mail was not moved to read/: ${f.error}`);
    }
    await fileSuperseded();   // the card's older revisions, still unread, close with it
    if (coordinator && coordinator !== c.replyTo) {
      const n = cardCounts(c.card, c.picks);
      const k = await sendMail(from, coordinator, dismiss
        ? `Card ${c.card.card_id} from ${c.from} dismissed: ${n.total} question(s) closed without an answer.`
        : `Card ${c.card.card_id} from ${c.from} answered: ${n.total} question(s), ${n.answered} answered, ${n.changed} changed from the suggestion, ${n.later} sent as later.`);
      if (!k.ok) warnings.push(`sent, but the coordinator line failed: ${k.error}`);
    }
    return [200, { sent: true, to: c.replyTo, mail: text, warnings }];
  }

  return { scan, list, saveDraft, send, mailErrors, fileSuperseded, version: () => version };
}
