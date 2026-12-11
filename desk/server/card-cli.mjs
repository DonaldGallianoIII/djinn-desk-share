/**
 * `djinn-desk card check|render|send FILE`: the agent's side of decision cards. check validates, render prints the
 * mail body (for `| tc send`), send validates and mails it to the Desk's mailbox through deskmail.
 *
 * Model:  Claude Opus 5.5, 2026-12-10
 * Status: tested by tests/card-cli.test.mjs
 *
 * FILE is the card's JSON, or any text holding one desk-card block. A bad card is refused before any mail is written.
 *
 * @interacts  reads FILE; send runs Python (mail/deskmail.py send) with DESK_MAIL_ROOT set to the Desk's mail root,
 *             which writes one message under <mail root>/mail/to-<CONFIG.cards.mailbox>/.
 * @deps       node:fs, node:child_process, ./config.mjs, ../static/card-model.js.
 * @complexity O(n) in FILE's characters, plus one Python process for send.
 * @alloc      the file text and the mail body.
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { CONFIG, loadConfig } from './config.mjs';
import { parseCard, cardMail } from '../static/card-model.js';

const EXIT_OK = 0;
const EXIT_BAD = 1;
const EXIT_USAGE = 2;
const USAGE = 'usage: djinn-desk card check FILE | render FILE | send FILE --from MAILBOX';

/** Read and validate FILE. Returns { card } or { errors }. */
function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { errors: [`cannot read ${file}: ${e.code || e.message}`] }; }
  text = text.replace(/^\uFEFF/, '');   // a byte order mark, as some Windows editors save one
  const r = parseCard(text, { bare: text.trimStart().startsWith('{') });
  return r.card ? { card: r.card } : { errors: r.errors };
}

/**
 * Run one card subcommand. Returns { code, out, warn } (lines for stdout and stderr), like the other commands.
 * `send` is injectable for tests; the default runs deskmail.
 * @complexity O(n) in FILE's characters
 * @alloc      the mail body
 */
export function cardCommand(args, { send = deskmailSend } = {}) {
  const [sub, file] = args;
  const fromAt = args.indexOf('--from');
  const from = fromAt >= 0 ? args[fromAt + 1] : null;
  if (!['check', 'render', 'send'].includes(sub) || !file || file.startsWith('--') || (sub === 'send' && !from)) {
    return { code: EXIT_USAGE, out: [], warn: [USAGE] };
  }
  const r = load(file);
  if (r.errors) return { code: EXIT_BAD, out: [], warn: [`${file}: ${r.errors.length} problem(s); nothing sent`, ...r.errors] };
  const card = r.card;
  if (sub === 'check') return { code: EXIT_OK, out: [`OK: ${card.card_id}, revision ${card.revision}, ${card.questions.length} question(s)`], warn: [] };
  const body = cardMail(card);
  if (sub === 'render') return { code: EXIT_OK, out: [body], warn: [] };
  const m = send(from, CONFIG.cards.mailbox, body);
  if (!m.ok) return { code: EXIT_BAD, out: [], warn: [`send failed: ${m.error}`] };
  return { code: EXIT_OK, out: [`Sent card ${card.card_id} to ${CONFIG.cards.mailbox}. The answer comes back to ${card.reply_to || from}.`], warn: [] };
}

/** Send one mail with deskmail into the Desk's mail root. Returns { ok, error }. */
function deskmailSend(from, to, text) {
  const cfg = loadConfig();
  try {
    execFileSync(cfg.python, [cfg.deskmail, 'send', '--from', from, '--to', to], { input: text, encoding: 'utf8', timeout: CONFIG.pythonTimeoutMs,
      stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, DESK_MAIL_ROOT: cfg.mailRoot, PYTHONIOENCODING: 'utf-8' } });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.stderr || e.message).trim() };
  }
}
