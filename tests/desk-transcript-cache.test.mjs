/**
 * The Work tab's transcript cache is per file with a byte offset: growth rereads only the new bytes of the file
 * that grew, not the whole session.
 * P2 MEDIUM-11 (2026-11-28): one signature over the main transcript and every subagent file meant any growth
 * re-parsed every file of the session from byte 0 (about 5.4 s for 550 MB with 158 subagent files).
 *
 * How the tests see what was reread without a byte counter: after the first load they change bytes the reader
 * should never look at again (overwrite old lines in place, or make an unchanged file unreadable). A reader that
 * rereads from byte 0 loses those calls; one that resumes at its offset keeps them.
 *
 * @interacts  writes transcripts in Claude Code's record shape into a temp folder (removed at the end) and loads
 *             them with createCallReader. No server.
 * @deps       node:test, node:assert, node:fs, node:os, node:path, ../desk/server/worklog-join.mjs.
 * @complexity a handful of short transcripts.
 * @alloc      the temp folder.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-transcript-cache-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const { createCallReader } = await import('../desk/server/worklog-join.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const USAGE = { input_tokens: 1, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
/** One assistant record as a transcript line, ending in a newline. */
const callLine = (id, minute) => `${JSON.stringify({ type: 'assistant', timestamp: `2026-03-04T10:${String(minute).padStart(2, '0')}:00.000Z`, message: { id, model: 'claude-opus-5-5', usage: USAGE } })}\n`;
const NO_ACCESS = 0o000;
const READABLE = 0o644;

/** A session folder: the main transcript and one subagent file, with the given lines. */
function session(name, mainLines, subLines) {
  const main = path.join(tmp, `${name}.jsonl`);
  const sub = path.join(tmp, name, 'subagents', 'agent-s1.jsonl');
  fs.mkdirSync(path.dirname(sub), { recursive: true });
  fs.writeFileSync(main, mainLines.join(''));
  fs.writeFileSync(sub, subLines.join(''));
  return { main, sub };
}

test('a file that grew is read from where the last load stopped, not from byte 0', async () => {
  const { main } = session('grow', [callLine('m1', 1), callLine('m2', 2)], []);
  const r = createCallReader();
  await r.load([main]);
  assert.equal(r.get(main).length, 2);
  // Overwrite the old lines in place (same inode, same length) with blanks, then append one call.
  const fd = fs.openSync(main, 'r+');
  try { fs.writeSync(fd, ' '.repeat(fs.fstatSync(fd).size - 1) + '\n', 0); } finally { fs.closeSync(fd); }
  fs.appendFileSync(main, callLine('m3', 3));
  await r.load([main]);
  assert.deepEqual(r.get(main).map((c) => c.t), [1, 2, 3].map((m) => Date.parse(`2026-03-04T10:0${m}:00.000Z`)),
    'the two old calls are kept from the cache and only the appended one was read');
});

test('a subagent file that grew does not reread the main transcript', async (t) => {
  const { main, sub } = session('subgrow', [callLine('m1', 1), callLine('m2', 2)], [callLine('s1', 3)]);
  const r = createCallReader();
  await r.load([main]);
  assert.equal(r.get(main).length, 3);
  fs.chmodSync(main, NO_ACCESS);
  try {
    const readable = (() => { try { fs.readFileSync(main); return true; } catch { return false; } })();
    if (readable) { t.skip('running as a user who can read a 000 file (root)'); return; }
    fs.appendFileSync(sub, callLine('s2', 4));
    await r.load([main]);
    assert.equal(r.get(main).length, 4, 'the main file was not touched, so its calls stay, and the new subagent call joins');
  } finally { fs.chmodSync(main, READABLE); }
});

test('a half-written last line waits for its newline and then counts once', async () => {
  const { main } = session('partial', [callLine('m1', 1)], []);
  const r = createCallReader();
  await r.load([main]);
  const whole = callLine('m2', 2);
  const half = Math.floor(whole.length / 2);
  fs.appendFileSync(main, whole.slice(0, half));
  await r.load([main]);
  assert.equal(r.get(main).length, 1, 'the half line is not a call yet');
  fs.appendFileSync(main, whole.slice(half));
  await r.load([main]);
  assert.equal(r.get(main).length, 2);
  await r.load([main]);
  assert.equal(r.get(main).length, 2, 'and is not counted again');
});

test('a file that shrank or was replaced rereads its whole session', async () => {
  const { main, sub } = session('replace', [callLine('m1', 1), callLine('m2', 2)], [callLine('s1', 3)]);
  const r = createCallReader();
  await r.load([main]);
  assert.equal(r.get(main).length, 3);
  fs.writeFileSync(main, callLine('n1', 5));
  await r.load([main]);
  assert.equal(r.get(main).length, 2, 'the new main file and the subagent file, nothing left from the old main file');
  const tmpCopy = `${sub}.new`;
  fs.writeFileSync(tmpCopy, callLine('s9', 6) + callLine('s10', 7));
  fs.renameSync(tmpCopy, sub);
  await r.load([main]);
  assert.equal(r.get(main).length, 3, 'a replaced subagent file is read again in full');
});
