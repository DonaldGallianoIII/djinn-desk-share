/**
 * The Desk's state folder and the files that carry its token are owner-only, and the token stays out of the log.
 * P2 MEDIUM-9 (2026-11-28): server.json (port, token, pid) was written with no mode into a state folder made with no
 * mode, so under umask 022 another local account could read the token; the token also landed in state/server.log.
 *
 * @interacts  points DJINN_DESK_HOME at a temp folder (removed at the end) and sets umask 022 for the run;
 *             calls stateDir, writeServerFile, openServerLog and serverStartLine. No server.
 * @deps       node:test, node:assert, node:fs, node:os, node:path, ../desk/server/config.mjs, ../desk/server/index.mjs.
 * @complexity a few file writes.
 * @alloc      the temp folder; one log fd, closed in the test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-state-files-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const { stateDir, serverFile, writeServerFile, openServerLog, readServerFile } = await import('../desk/server/config.mjs');
const { serverStartLine } = await import('../desk/server/index.mjs');

/** The umask most Linux and macOS accounts run with: new files 0644, new folders 0755. */
const COMMON_UMASK = 0o022;
const PERM_BITS = 0o777;
const LOOSE_FILE = 0o644;
const LOOSE_DIR = 0o755;
const OWNER_DIR = 0o700;
const OWNER_FILE = 0o600;
const noModes = process.platform === 'win32' && 'file modes are ignored on native Windows';
const oldUmask = process.umask(COMMON_UMASK);
test.after(() => { process.umask(oldUmask); fs.rmSync(tmp, { recursive: true, force: true }); });
const modeOf = (p) => fs.statSync(p).mode & PERM_BITS;
const TOKEN = 'a'.repeat(48);

test('the state folder is made owner-only, and an existing looser one is tightened', { skip: noModes }, () => {
  const d = stateDir();
  assert.equal(modeOf(d), OWNER_DIR);
  fs.chmodSync(d, LOOSE_DIR);
  stateDir();
  assert.equal(modeOf(d), OWNER_DIR);
});

test('server.json is written 0600, replacing an older one that others could read', { skip: noModes }, () => {
  fs.writeFileSync(serverFile(), '{}');
  fs.chmodSync(serverFile(), LOOSE_FILE);
  writeServerFile({ port: 1234, token: TOKEN, pid: 42 });
  assert.equal(modeOf(serverFile()), OWNER_FILE);
  assert.equal(readServerFile().token, TOKEN);
  assert.deepEqual(fs.readdirSync(stateDir()).filter((n) => n.includes('.tmp-')), [], 'no temp file left behind');
});

test('server.log opens 0600, and an older looser log is tightened', { skip: noModes }, () => {
  const log = path.join(stateDir(), 'server.log');
  fs.writeFileSync(log, 'old\n');
  fs.chmodSync(log, LOOSE_FILE);
  const fd = openServerLog();
  try { assert.equal(modeOf(log), OWNER_FILE); } finally { fs.closeSync(fd); }
});

test('the start line carries the token only to a terminal, never to the log', () => {
  const info = { port: 1234, token: TOKEN, pid: 42 };
  const url = `http://127.0.0.1:1234/#token=${TOKEN}`;
  assert.ok(!serverStartLine(info, url, false).includes(TOKEN), 'stdout is state/server.log when started by djinn-desk open');
  assert.match(serverStartLine(info, url, false), /127\.0\.0\.1:1234/);
  assert.ok(serverStartLine(info, url, true).includes(url));
});
