/**
 * Paths and settings shared by the Desk server, its CLI and its hook.
 *
 * Model:  Claude Opus 5.5, 2026-11-21
 * Status: tested on Linux (tests/desk-server.test.mjs)
 *
 * DESK_HOME (env DJINN_DESK_HOME, else ~/.djinn-desk) holds everything the Desk
 * writes outside a repo: state/server.json (port, token, pid), state/activity.jsonl, state/worklog.jsonl,
 * state/repos.json, the render and usage caches, and config.json, which the
 * installer writes with the install root, the Python interpreter path and the optional team_folder, and that the
 * owner may give an optional cards_coordinator (the mailbox told about each decision card sent).
 * Without config.json (a developer running from the repo), the install root is
 * this file's grandparent's parent and Python is found on PATH.
 *
 * state/server.json holds the token that drives the Desk, so the state folder is private to its owner (0700) and
 * server.json and server.log are 0600, fixed on each start when an older copy is looser (P2 MEDIUM-9). On native
 * Windows these modes are ignored (Node maps them to a read-only flag at most); the folder relies on the user
 * profile's own ACL there.
 *
 * @interacts  reads DESK_HOME/config.json; creates DESK_HOME/state on demand (0700) and tightens its mode;
 *             writes state/server.json (0600, temp file then rename); opens state/server.log for append (0600).
 * @deps       node:fs, node:os, node:path, node:url.
 * @complexity O(1).
 * @alloc      one small config object per call.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONFIG = {
  decisionReasonMax: 8000,   // longest "don't do this plan" note kept (characters)
  docsCacheMs: 60000,        // how long the Docs file list is reused (walking 60 worktrees takes about 4 s)
  pollMs: 5000,              // plans, worktrees and dirty files re-read this often
  rescanFactor: 2,           // the git scan reruns after max(pollMs, rescanFactor x its last duration): an 11.7 s
                             // scan of 318 worktrees then runs a third of the time, not nonstop (snappy S6)
  editingNowMs: 120000,      // an edit this recent shows as EDITING NOW
  activityKeep: 2000,        // events kept in memory
  autosaveDebounceMs: 600,   // sent to the client; the client debounces saves by this
  bodyLimitBytes: 1_000_000,
  pythonTimeoutMs: 120000,
  mailFrom: 'desk',
  coordinatorMailbox: 'lead', // the coordinator session's mailbox (templates/session-preamble.md)
  heartbeatMinutes: 30,       // how often a working agent mails the coordinator, named in the approval mail
  idleGapMin: 15,             // work log: a gap between calls longer than this is not active time
  reviewPathsMax: 10000,      // paths in one review mark request
  reviewNoteMax: 2000,        // characters kept of a review note or batch id
  sessionStaleHours: 12,      // work log: a session with no end line, unseen this long, counts as ended (NO STOP)
  teamReportsMax: 2000,       // Team tab: newest report files read from team_folder (50 people publishing weekly: 40 weeks)
  teamReportMaxBytes: 20_000_000, // Team tab: a bigger file in team_folder is skipped, not parsed
  teamReadBudgetBytes: 200_000_000, // Team tab: bytes read from team_folder in one visit (unchanged files come from cache)
  // Decision cards (desk/server/cards.mjs). The format's own limits are CARD_LIMITS in desk/static/card-model.js.
  cards: {
    mailbox: 'desk',            // the inbox cards land in: to-desk under the mail root
    answeredKeep: 50,           // sent cards kept for the All filter
    mailMaxBytes: 200_000,      // a bigger card mail is an ERROR, not parsed
    // Who gets one line per Save and send: config.json's cards_coordinator (a mailbox name). Unset: nobody.
  },
};

/** deskmail's mailbox name rule (mail/deskmail.py NAME_RE): letters, digits, dot, dash, underscore; no leading dash. */
const MAILBOX_NAME_RE = /^(?!-)[A-Za-z0-9._-]{1,64}$/;

/** Only the owner may enter the state folder or read the files that carry the token. Ignored on native Windows. */
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
/** Mode bits that let the group or other accounts in. */
const GROUP_OTHER_BITS = 0o077;

/** Make `p` owner-only when it is looser. A chmod that fails (not the owner, a filesystem without modes) is left. */
function tighten(p, mode) {
  try { if (fs.statSync(p).mode & GROUP_OTHER_BITS) fs.chmodSync(p, mode); } catch { /* left as is */ }
}

export function deskHome() {
  return process.env.DJINN_DESK_HOME || path.join(os.homedir(), '.djinn-desk');
}

export function stateDir() {
  const d = path.join(deskHome(), 'state');
  fs.mkdirSync(d, { recursive: true, mode: PRIVATE_DIR_MODE });
  tighten(d, PRIVATE_DIR_MODE);
  return d;
}

/** config.json's team_folder as an absolute path (a leading ~ is the home folder), or null when unset or not a string. */
function teamFolderOf(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = v.trim();
  return path.resolve(t === '~' || t.startsWith('~/') || t.startsWith('~\\') ? path.join(os.homedir(), t.slice(1)) : t);
}

export function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(deskHome(), 'config.json'), 'utf8')); } catch { /* dev run */ }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = cfg.root || path.resolve(here, '..', '..');
  const python = cfg.python || (process.platform === 'win32' ? 'py' : 'python3');
  return {
    root,
    python,
    mailRoot: cfg.mail_root || path.join(deskHome(), 'mailbox'),
    deskmail: path.join(root, 'mail', 'deskmail.py'),
    renderDoc: path.join(root, 'vendor', 'render', 'render_doc.py'),
    tokenReport: path.join(root, 'vendor', 'usage', 'token_report.py'),
    rates: path.join(root, 'vendor', 'usage', 'rates.json'),
    conventions: path.join(root, 'conventions'),
    teamFolder: teamFolderOf(cfg.team_folder),  // shared folder for team reports (S8, S9)
    // The mailbox told in one line about each decision card sent (cards.mjs); null when unset or not a mailbox name.
    cardsCoordinator: typeof cfg.cards_coordinator === 'string' && MAILBOX_NAME_RE.test(cfg.cards_coordinator) ? cfg.cards_coordinator : null,
  };
}

export function serverFile() { return path.join(stateDir(), 'server.json'); }

/** The work log: session and task lines, appended by the session hooks and `djinn-desk work` (desk/server/worklog.mjs). */
export function worklogFile() { return path.join(stateDir(), 'worklog.jsonl'); }

/**
 * Write server.json (port, token, pid) owner-only: a new temp file made 0600, renamed over the old one, so the token
 * is never in a file another account can read, even for a moment, and an old looser server.json is replaced.
 * @complexity O(1)
 * @alloc      none past the call
 */
export function writeServerFile(info) {
  const file = serverFile();
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(info), { mode: PRIVATE_FILE_MODE });
  tighten(tmp, PRIVATE_FILE_MODE);
  fs.renameSync(tmp, file);
  return file;
}

/** Open state/server.log for append, owner-only (an older log made under umask 022 is tightened). Returns the fd. */
export function openServerLog() {
  const file = path.join(stateDir(), 'server.log');
  const fd = fs.openSync(file, 'a', PRIVATE_FILE_MODE);
  tighten(file, PRIVATE_FILE_MODE);
  return fd;
}

export function readServerFile() {
  try { return JSON.parse(fs.readFileSync(serverFile(), 'utf8')); } catch { return null; }
}
