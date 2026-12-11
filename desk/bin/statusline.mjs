#!/usr/bin/env node
/**
 * Claude Code status line for Djinn Desk: always shows whether the Desk is running and gives a clickable link to it
 * (an OSC 8 terminal hyperlink; terminals without link support show the plain URL). When the Desk is off it says how
 * to start it. While the Desk runs, it also shows the decision cards waiting (open, how many questions, how many block
 * an agent, how many are broken), so a card is seen with the Desk tab closed. Also shows the model and the folder,
 * which a status line replaces from the default.
 *
 * Wire it in ~/.claude/settings.json:
 *   "statusLine": { "type": "command", "command": "node /path/to/djinn-desk/desk/bin/statusline.mjs" }
 *
 * @interacts reads the Desk's server.json (port, token, pid), state/cards/status.json (written by ../server/cards.mjs)
 *            and the JSON Claude Code sends on stdin
 * @deps node standard library, ../server/config.mjs (readServerFile)
 * @complexity O(1): two small file reads and one process check per redraw
 * @alloc a few short strings
 */
import { readServerFile, stateDir } from '../server/config.mjs';
import fs from 'node:fs';
import path from 'node:path';

const ESC = '\u001b';
/** An OSC 8 hyperlink: clickable in Windows Terminal, iTerm2, VS Code and most modern terminals. */
const link = (url, text) => `${ESC}]8;;${url}${ESC}\\${text}${ESC}]8;;${ESC}\\`;

/**
 * The cards part of the line, in words and shapes (never color): "○ 3 cards open (7 questions) · ■ 1 blocks an agent".
 * Empty when nothing waits or the file is missing.
 */
function cardsText() {
  let s;
  try { s = JSON.parse(fs.readFileSync(path.join(stateDir(), 'cards', 'status.json'), 'utf8')); } catch { return ''; }
  const n = (k) => (Number.isInteger(s[k]) && s[k] > 0 ? s[k] : 0);
  const parts = [];
  if (n('openCards')) parts.push(`○ ${n('openCards')} card${n('openCards') === 1 ? '' : 's'} open (${n('openQuestions')} question${n('openQuestions') === 1 ? '' : 's'})`);
  if (n('blocking')) parts.push(`■ ${n('blocking')} block${n('blocking') === 1 ? 's' : ''} an agent`);
  if (n('broken')) parts.push(`! ${n('broken')} broken`);
  return parts.join(', ');
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let info = {};
  try { info = JSON.parse(input || '{}'); } catch { info = {}; }
  const model = info.model && info.model.display_name ? info.model.display_name : '';
  const dir = info.workspace && info.workspace.current_dir ? path.basename(info.workspace.current_dir) : '';
  const s = readServerFile();
  let desk;
  if (s && s.port && s.token && alive(s.pid)) {
    const url = `http://127.0.0.1:${s.port}/#token=${s.token}`;
    // Shape and word, never color alone: a filled dot and "open" when running.
    // Plain URL text: Claude Code and tmux can strip OSC 8 links, but terminals ctrl+click any visible URL.
    desk = process.env.DESK_STATUS_OSC8 === '1' ? `● ${link(url, `Desk open: 127.0.0.1:${s.port}`)}` : `● Desk ${url}`;
    const cards = cardsText();   // only while the Desk runs: a stopped Desk's counts would be stale
    if (cards) desk += `  ·  ${cards}`;
  } else {
    desk = '○ Desk off (type /desk)';
  }
  process.stdout.write([desk, model, dir].filter(Boolean).join('  ·  '));
});
