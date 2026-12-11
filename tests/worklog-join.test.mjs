/**
 * The work log reader: pairs task and session lines, joins per-call usage from the
 * transcripts, and computes wall and active time with the idle gap rule.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed
 *
 * Fixture: tests/fixtures/worklog/*.jsonl are transcripts in Claude Code's record format
 * (assistant records with message.id, model and usage; a duplicated record; a subagent
 * file; a user prompt that must never surface). The log is written here with known times.
 *
 *   sess-a  10:00 to 12:00  T1 10:05 to 10:50 done; T4 11:00 to 11:40 parked
 *   sess-b  13:00, open     T2 13:05, still open at now = 13:40
 *   sess-c  08:00 to 08:30  T3 08:05 never stopped; T6 08:20, done later from sess-d
 *   sess-d  09:00 to 09:20  no task of its own (a session row)
 *   sess-e  day before, last seen 20:00, no end: a stale session row
 *
 * @interacts  reads the fixtures; writes a log in a temp folder.
 * @deps       node:test, node:assert, node:fs, node:os, node:path, ../desk/server/worklog-join.mjs.
 * @complexity a dozen log lines, nine calls.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'tests', 'fixtures', 'worklog');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-join-'));
process.env.DJINN_DESK_HOME = tmp;
const { buildWork, createCallReader, transcriptsOf, loadRates, WORK_STATES } = await import('../desk/server/worklog-join.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const MIN = 60000;
const DAY = '2026-03-04T';
const at = (hhmm, day = DAY) => `${day}${hhmm}:00.000Z`;
const tr = (s) => path.join(FIX, `${s}.jsonl`);
const who = { agent: 'api-worker', user: 'Test Person', host: 'box', repo: 'billing-api', branch: 'feature-x', cwd: '/work/billing-api' };
const LOG = [
  { ev: 'session_start', t: at('10:00'), session: 'sess-a', ...who, transcript: tr('sess-a') },
  { ev: 'task_start', t: at('10:05'), session: 'sess-a', task: 'billing/rounding:S1', plan: 'billing/rounding', step: 'S1', ...who },
  { ev: 'task_done', t: at('10:50'), session: 'sess-a', task: 'billing/rounding:S1', ...who },
  { ev: 'task_start', t: at('11:00'), session: 'sess-a', task: 'T4', ...who },
  { ev: 'task_stop', t: at('11:40'), session: 'sess-a', task: 'T4', ...who },
  { ev: 'session_end', t: at('12:00'), session: 'sess-a', reason: 'logout' },
  { ev: 'session_start', t: at('13:00'), session: 'sess-b', ...who, agent: 'docs-worker', transcript: tr('sess-b') },
  { ev: 'task_start', t: at('13:05'), session: 'sess-b', task: 'T2', ...who, agent: 'docs-worker' },
  { ev: 'session_stop', t: at('13:21'), session: 'sess-b', transcript: tr('sess-b') },
  { ev: 'session_start', t: at('08:00'), session: 'sess-c', ...who, transcript: tr('sess-c') },
  { ev: 'task_start', t: at('08:05'), session: 'sess-c', task: 'T3', ...who },
  { ev: 'task_start', t: at('08:20'), session: 'sess-c', task: 'T6', ...who },
  { ev: 'session_end', t: at('08:30'), session: 'sess-c', reason: 'other' },
  { ev: 'session_start', t: at('09:00'), session: 'sess-d', ...who, transcript: tr('sess-d') },
  { ev: 'task_done', t: at('09:10'), session: 'sess-d', task: 'T6', ...who },
  { ev: 'session_end', t: at('09:20'), session: 'sess-d', reason: 'other' },
  { ev: 'session_start', t: at('19:00', '2026-03-03T'), session: 'sess-e', ...who, transcript: path.join(FIX, 'missing.jsonl') },
  { ev: 'session_stop', t: at('20:00', '2026-03-03T'), session: 'sess-e' },
];
const NOW = Date.parse(at('13:40'));
const reader = createCallReader();
await reader.load(transcriptsOf(LOG));
const OPTS = { now: NOW, idleGapMs: 15 * MIN, staleMs: 12 * 60 * MIN, rates: loadRates(), calls: reader.get };
const OPUS_CALL = (100 * 4 + 50 * 20 + 200 * 5 + 1000 * 0.2) / 1e6;   // the fixture's usage at claude-opus-5-5 list price (its own row in rates.json since 2026-11-28; before that the claude-opus-5 prefix priced it at Opus 5 rates)
const SONNET_CALL = (100 * 2 + 50 * 10 + 200 * 2.5 + 1000 * 0.2) / 1e6;

const work = buildWork(LOG, OPTS);
const row = (id) => work.rows.find((r) => r.id === id);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

test('a done task: wall start to done, active drops the 23 minute gap, tokens from its calls only', () => {
  const r = row('billing/rounding:S1');
  assert.equal(r.kind, 'task');
  assert.equal(r.state, 'done');
  assert.equal(r.plan, 'billing/rounding');
  assert.equal(r.step, 'S1');
  assert.equal(r.who, 'api-worker');
  assert.equal(r.start, at('10:05'));
  assert.equal(r.stop, at('10:50'));
  assert.equal(r.wallMs, 45 * MIN);
  assert.equal(r.activeMs, 22 * MIN);   // 1 + 4 + 10 + 2 + 3 + 2; 10:22 to 10:45 is idle
  assert.equal(r.calls, 6);             // m3 counted once; the subagent call included; m6 is outside
  assert.equal(r.tokens.output, 300);
  assert.equal(r.tokens.input, 600);
  assert.equal(r.tokens.cacheRead, 6000);
  assert.equal(r.tokens.cacheWrite, 1200);
  near(r.costUsd, 4 * OPUS_CALL + SONNET_CALL);
  assert.equal(r.unpricedCalls, 1);     // claude-unknown-9 has no rate: counted, never priced as free silently
});

test('a parked task is PARKED with its own interval', () => {
  const r = row('T4');
  assert.equal(r.state, 'parked');
  assert.equal(r.wallMs, 40 * MIN);
  assert.equal(r.activeMs, 10 * MIN);
  assert.equal(r.calls, 1);
  near(r.costUsd, OPUS_CALL);
});

test('an open task in a live session runs to now; a stop line counts as activity', () => {
  const r = row('T2');
  assert.equal(r.state, 'open');
  assert.equal(r.stop, null);
  assert.equal(r.wallMs, 35 * MIN);
  assert.equal(r.activeMs, 16 * MIN);   // 5 + 10 + 1; 13:21 to now is idle
  assert.equal(r.calls, 2);
  assert.equal(r.who, 'docs-worker');
});

test('a task still open when its session ended is NO STOP, cut at the session end; T6 took its last ten minutes', () => {
  const r = row('T3');
  assert.equal(r.state, 'no_stop');
  assert.equal(r.stop, at('08:30'));
  assert.equal(r.openMs, 25 * MIN);
  assert.equal(r.wallMs, 15 * MIN);     // 08:20 to 08:30 belongs to T6, started later
  assert.equal(r.activeMs, 15 * MIN);   // points 08:05, 08:10, 08:20 (T6's start is activity)
  assert.equal(r.overlapped, true);
});

test('a task done from a later session is DONE; its time is the interval it actually ran', () => {
  const r = row('T6');
  assert.equal(r.state, 'done');
  assert.equal(r.stop, at('09:10'));
  assert.equal(r.wallMs, 10 * MIN);
  assert.equal(r.activeMs, 10 * MIN);
  assert.equal(r.calls, 0);
  assert.deepEqual(r.sessions, ['sess-c']);
});

test('a session row for time outside tasks, and a full row for a session with no task', () => {
  const sessionRows = work.rows.filter((r) => r.kind === 'session');
  assert.deepEqual(sessionRows.map((r) => r.id).sort(), ['sess-a', 'sess-b', 'sess-c', 'sess-d', 'sess-e']);
  const a = row('sess-a');
  assert.equal(a.outside, true);
  assert.equal(a.wallMs, 35 * MIN);     // 10:00 to 10:05, 10:50 to 11:00, 11:40 to 12:00
  assert.equal(a.activeMs, 15 * MIN);   // the 20 minutes after 11:40 are idle
  assert.equal(a.calls, 0);
  const d = row('sess-d');
  assert.equal(d.outside, false);
  assert.equal(d.state, 'done');
  assert.equal(d.wallMs, 20 * MIN);
  assert.equal(d.activeMs, 2 * MIN);
  assert.equal(d.calls, 2);
  near(d.costUsd, 2 * OPUS_CALL);
  const e = row('sess-e');
  assert.equal(e.state, 'no_stop');       // no end line and not seen for over 12 hours
  assert.equal(e.stop, at('20:00', '2026-03-03T'));
  assert.equal(e.wallMs, 60 * MIN);
  assert.equal(e.activeMs, 0);
  assert.equal(e.calls, 0);                // its transcript is gone: zero, no crash
});

test('rows add up: the calls and span time of every session are counted exactly once', () => {
  const r = createCallReader();
  return r.load(transcriptsOf(LOG)).then(() => {
    for (const s of ['sess-a', 'sess-b', 'sess-c', 'sess-d']) {
      const mine = work.rows.filter((x) => x.sessions.includes(s));
      assert.equal(mine.reduce((n, x) => n + x.calls, 0), r.get(tr(s)).length, s);
    }
    const aRows = work.rows.filter((x) => x.sessions.includes('sess-a'));
    assert.equal(aRows.reduce((n, x) => n + x.wallMs, 0), 120 * MIN, 'sess-a ran 10:00 to 12:00');
  });
});

test('every state has a word and a shape for the page', () => {
  for (const r of work.rows) assert.ok(WORK_STATES[r.state] && WORK_STATES[r.state].word && WORK_STATES[r.state].shape, r.state);
  assert.equal(new Set(Object.values(WORK_STATES).map((s) => s.shape)).size, Object.keys(WORK_STATES).length);
});

test('rows hold no prompt or reply text', () => {
  const s = JSON.stringify(work);
  assert.ok(!s.includes('FIXTURE-PROMPT-TEXT'));
  assert.ok(!s.includes('reply text'));
});

/* ---------- cases from the blind review ---------- */
const TMP_TR = (name, times) => {
  const f = path.join(tmp, `${name}.jsonl`);
  const U = { input_tokens: 1, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  fs.writeFileSync(f, times.map((t, i) => JSON.stringify({ type: 'assistant', timestamp: t, message: { id: `${name}-${i}`, model: 'claude-opus-5-5', usage: U } })).join('\n') + '\n');
  return f;
};
async function run(log, now) {
  const r = createCallReader();
  await r.load(transcriptsOf(log));
  return buildWork(log, { ...OPTS, now: Date.parse(now), calls: r.get }).rows;
}

test('a task restarted in a new session after the first one died gets the work of the new session', async () => {
  const ta = TMP_TR('r-a', [at('10:05')]);
  const tb = TMP_TR('r-b', [at('12:02'), at('12:04'), at('12:06')]);
  const log = [
    { ev: 'session_start', t: at('10:00'), session: 'r-a', ...who, transcript: ta },
    { ev: 'task_start', t: at('10:01'), session: 'r-a', task: 'p:S1', ...who },
    { ev: 'session_end', t: at('10:11'), session: 'r-a' },
    { ev: 'session_start', t: at('12:00'), session: 'r-b', ...who, transcript: tb },
    { ev: 'task_start', t: at('12:01'), session: 'r-b', task: 'p:S1', ...who },
  ];
  let t = (await run(log, at('12:10'))).find((x) => x.id === 'p:S1');
  assert.equal(t.state, 'open');
  assert.equal(t.calls, 4);
  assert.equal(t.wallMs, 19 * MIN);      // 10:01 to 10:11, then 12:01 to now 12:10
  log.push({ ev: 'task_done', t: at('12:08'), session: 'r-b', task: 'p:S1', ...who });
  t = (await run(log, at('12:10'))).find((x) => x.id === 'p:S1');
  assert.equal(t.state, 'done');
  assert.equal(t.calls, 4);
  assert.equal(t.tokens.output, 4000);
  assert.deepEqual(t.sessions, ['r-a', 'r-b']);
});

test('a session killed mid-reply (no Stop, no end) keeps the calls it made before it went stale', async () => {
  const times = Array.from({ length: 24 }, (_, i) => at(`${String(10 + Math.floor((i * 5 + 5) / 60)).padStart(2, '0')}:${String((i * 5 + 5) % 60).padStart(2, '0')}`));
  const f = TMP_TR('killed', times);
  const log = [
    { ev: 'session_start', t: at('10:00'), session: 'k', ...who, transcript: f },
    { ev: 'task_start', t: at('10:01'), session: 'k', task: 'long', ...who },
  ];
  const t = (await run(log, at('03:00', '2026-03-05T'))).find((x) => x.id === 'long');
  assert.equal(t.state, 'no_stop');
  assert.equal(t.calls, 24);
  assert.equal(t.stop, times[23]);
  assert.equal(t.wallMs, Date.parse(times[23]) - Date.parse(at('10:01')));
});

test('a resumed session is open again, and the time it was closed counts for nothing', async () => {
  const f = TMP_TR('resumed', [at('10:05'), at('12:02'), at('12:04')]);
  const log = [
    { ev: 'session_start', t: at('10:00'), session: 'rs', ...who, transcript: f },
    { ev: 'session_end', t: at('10:11'), session: 'rs' },
    { ev: 'session_start', t: at('12:00'), session: 'rs', ...who, transcript: f, source: 'resume' },
  ];
  const s = (await run(log, at('12:05'))).find((x) => x.id === 'rs');
  assert.equal(s.state, 'open');
  assert.equal(s.stop, null);
  assert.equal(s.calls, 3);
  assert.equal(s.wallMs, 16 * MIN);       // 10:00 to 10:11, then 12:00 to now 12:05
});

test('nested tasks in one session never count a call twice; the later one owns the overlap', async () => {
  const f = TMP_TR('nested', [at('10:02'), at('10:12'), at('10:22')]);
  const log = [
    { ev: 'session_start', t: at('10:00'), session: 'n', ...who, transcript: f },
    { ev: 'task_start', t: at('10:01'), session: 'n', task: 'outer', ...who },
    { ev: 'task_start', t: at('10:10'), session: 'n', task: 'inner', ...who },
    { ev: 'task_done', t: at('10:15'), session: 'n', task: 'inner', ...who },
    { ev: 'task_done', t: at('10:30'), session: 'n', task: 'outer', ...who },
    { ev: 'session_end', t: at('10:30'), session: 'n' },
  ];
  const rows = await run(log, at('11:00'));
  const outer = rows.find((x) => x.id === 'outer');
  const inner = rows.find((x) => x.id === 'inner');
  assert.equal(inner.calls, 1);
  assert.equal(outer.calls, 2);
  assert.equal(inner.wallMs, 5 * MIN);
  assert.equal(outer.wallMs, 24 * MIN);
  assert.equal(outer.openMs, 29 * MIN);
  assert.equal(outer.overlapped, true);
  assert.equal(inner.overlapped, false);
});

test('a transcript that could not be read is read again on the next load', async () => {
  const f = TMP_TR('locked', [at('10:02')]);
  fs.chmodSync(f, 0o000);
  const r = createCallReader();
  await r.load([f]);
  const readable = (() => { try { fs.readFileSync(f); return true; } catch { return false; } })();
  if (!readable) assert.equal(r.get(f).length, 0);
  fs.chmodSync(f, 0o644);
  await r.load([f]);
  assert.equal(r.get(f).length, 1);
});

test('the call reader reuses a transcript until it changes, and rereads it when it grows', async () => {
  const r = createCallReader();
  const copy = path.join(tmp, 'sess-copy.jsonl');
  fs.copyFileSync(tr('sess-d'), copy);
  await r.load([copy, path.join(FIX, 'missing.jsonl')]);
  const a = r.get(copy);
  assert.equal(a.length, 2);
  await r.load([copy]);
  assert.equal(r.get(copy), a, 'unchanged file: same array, no reread');
  assert.deepEqual(r.get(path.join(FIX, 'missing.jsonl')), []);
  assert.deepEqual(r.get(path.join(tmp, 'never-loaded.jsonl')), []);
  fs.appendFileSync(copy, fs.readFileSync(tr('sess-c')));
  await r.load([copy]);
  assert.equal(r.get(copy).length, 3);
});

/* ---------- S11: read tally ---------- */
test('read tally per task: reads, distinct files, repeats, approx tokens; subagent reads count; paths only', async () => {
  const { workKinds, CHARS_PER_TOKEN } = await import('../desk/server/worklog-join.mjs');
  const rwho = { ...who, repo: 'docs-site', cwd: '/work/docs-site' };
  const log = [
    { ev: 'session_start', t: at('10:00'), session: 'sess-r', ...rwho, transcript: tr('sess-r') },
    { ev: 'task_start', t: at('10:05'), session: 'sess-r', task: 'docs-site:intro', ...rwho },
    { ev: 'task_done', t: at('10:30'), session: 'sess-r', task: 'docs-site:intro', ...rwho },
    { ev: 'task_start', t: at('10:35'), session: 'sess-r', task: 'docs-site:faq', ...rwho },
    { ev: 'task_done', t: at('10:55'), session: 'sess-r', task: 'docs-site:faq', ...rwho },
    { ev: 'session_end', t: at('11:00'), session: 'sess-r' },
  ];
  const r = createCallReader();
  await r.load(transcriptsOf(log));
  const rows = buildWork(log, { ...OPTS, now: Date.parse(at('12:00')), calls: r.get, reads: r.reads }).rows;
  const intro = rows.find((x) => x.id === 'docs-site:intro');
  assert.equal(CHARS_PER_TOKEN, 4);
  assert.equal(intro.reads.count, 6);            // README three times, Grep, Glob, a subagent Read; Bash is not a read
  assert.equal(intro.reads.files, 2);
  assert.equal(intro.reads.repeats, 1);          // the second whole read of README; the read at offset 10 is a page, not a repeat
  assert.equal(intro.reads.approxTokens, (400 + 400 + 80 + 40 + 800 + 400) / 4);
  assert.deepEqual(intro.reads.top, [['README.md', 3], ['docs/guide.md', 1]]);
  const faq = rows.find((x) => x.id === 'docs-site:faq');
  assert.deepEqual([faq.reads.count, faq.reads.files, faq.reads.repeats, faq.reads.approxTokens, faq.reads.nonText], [3, 3, 0, 150, 1], 'the screenshot read counts as a read and a non-text read, not as text tokens');
  assert.equal(intro.reads.nonText, 0);
  const out = JSON.stringify(rows);
  assert.ok(!out.includes('FIXTURE-FILE-CONTENT'), 'no file contents');
  assert.ok(!out.includes('secret-pattern'), 'no search patterns');
  const [kind] = workKinds(rows);
  assert.equal(kind.kind, 'docs-site');
  assert.equal(kind.tasks, 2);
  assert.equal(kind.avgReads, 4.5);
  assert.equal(kind.avgFiles, 2.5);
  assert.equal(kind.avgApproxTokens, (530 + 150) / 2);
  assert.deepEqual(kind.common[0], { path: 'README.md', tasks: 2, share: 1 });
});
