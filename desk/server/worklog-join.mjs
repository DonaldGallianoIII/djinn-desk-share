/**
 * The work log reader: turns log lines (desk/server/worklog.mjs) and per-call usage read
 * from Claude Code transcripts into one row per task and one row per session for the time
 * and calls no task owned, with wall time, active time, tokens and estimated cost.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: blind reviewed once (Opus, 2026-11-22), findings fixed; tested by tests/worklog-join.test.mjs on Linux
 *
 * Why transcripts and not the token tracker's rows: the tracker keeps one row per session,
 * model and day, so two tasks in one session on one day cannot be split, and gaps between
 * calls are gone. Here each assistant message is one call, keyed by message id: Claude Code
 * writes one record per content block with the same id and usage, and counting records
 * (as the tracker does) counts a message up to six times.
 *
 * Rules:
 *  - A session lives in spans: a session_start (or any line after an end) opens one,
 *    session_end closes it, so a resumed session does not count the time it was closed.
 *    An open span's last seen time is its newest log line or call; unseen for staleMs, it
 *    counts as ended there (a session killed mid-reply still keeps the calls it made).
 *  - A task runs in intervals. Start opens one in that start's session span; stop or done
 *    closes it; a repeated start in the same session changes nothing; a start from another
 *    session closes the old interval (at its span's end, if that came first) and opens a new
 *    one. An interval never runs past the end of the span it started in.
 *    State: DONE (last marker done), PARKED (last stop), OPEN (an interval still running in a
 *    live span), NO STOP (its session ended or went stale with the task open).
 *  - Every moment and every call of a session span has exactly one owner: the latest started
 *    task interval open at that moment, else the session's own "outside tasks" row. So rows
 *    add up to the session: nested or parallel tasks never count a call or a minute twice.
 *    A task that lost time to a later task is marked `overlapped`; `openMs` keeps its raw
 *    open time.
 *  - Wall is owned time. Active is owned time between consecutive activity points (span
 *    ends, task markers, calls, reply stops) that are at most idleGapMs apart.
 *  - Cost is list price from vendor/usage/rates.json; a call whose model has no rate (or a
 *    rate marked unknown) is counted in unpricedCalls instead of being priced as free.
 *    Each row also splits calls, tokens and cost by model (`models`), for the team report (S8).
 *  - Read tally (S11): each Read, Grep and Glob use in the transcripts (subagents included) is
 *    owned like a call. Per row: reads, distinct files read, repeat reads (the same file and
 *    the same offset and limit again; paging through a file is not a repeat), approx tokens
 *    pulled in (text result characters / CHARS_PER_TOKEN), and non-text reads (an image or a
 *    PDF opened with Read), counted apart and not in the tokens. Paths only: no pattern,
 *    no content is kept. workKinds groups task rows by kind (plan id, else id prefix).
 * `now` is passed in; nothing here reads the clock.
 *
 * @interacts  reads transcripts (paths from session lines) and vendor/usage/rates.json.
 * @deps       node:fs, node:path, ./config.mjs.
 * @complexity buildWork O(L log L + S * (P log P) * K), L log lines; per session span P activity
 *             points (calls dominate: a long session is about 10k) and K task intervals in it
 *             (under 10 in practice). The reader streams each transcript file once,
 *             READ_CONCURRENCY sessions at a time, parsing lines with "usage" and only those tool
 *             result lines that answer a tracked read: about 5.4 s for a 550 MB transcript with 158
 *             subagent files on the first load, async. After that each file is cached with the byte
 *             offset it was read to: a load stats every file of the session (F, up to a few hundred)
 *             and reads only the bytes appended since, in the files that grew, so a reply costs that
 *             reply's bytes. A file that shrank, was replaced or vanished rereads its whole session.
 *             A session that changed re-sorts its calls, O(N log N), N calls (about 10k).
 * @alloc      createCallReader retains, per session: one map of small call objects and one of read
 *             objects (paths, sizes, no content), their sorted arrays (rebuilt only when a file of the
 *             session grew), and per file its offset, size, mtime and inode. A half-written last line
 *             is not kept; it is read again from the offset on the next load. A failed read keeps what
 *             it got and that file is tried again on the next load. Owned by whoever created the reader
 *             (the server keeps one for its life). buildWork allocates its rows and per-span point arrays per call.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';

const PER_MILLION = 1_000_000;
const READ_CONCURRENCY = 4;   // transcripts streamed at once on a first load (a log can name hundreds)
export const CHARS_PER_TOKEN = 4;            // read tally: approx tokens pulled in = result characters / 4 (an estimate, labeled so)
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);
const SYNTHETIC_MODEL = '<synthetic>';
const READ_TOP = 10;                         // top files listed per row
const KIND_COMMON_MAX = 5;                   // files listed per task kind
const TOOL_USE_ID_RE = /"tool_use_id"\s*:\s*"([^"]+)"/g;

/** Display words and shapes, one per state; color is never the only signal (theme.css adds it). */
export const WORK_STATES = {
  open: { word: 'OPEN', shape: '○' },
  done: { word: 'DONE', shape: '●' },
  no_stop: { word: 'NO STOP', shape: '⯃' },
  parked: { word: 'PARKED', shape: '‖' },
};

/** The rate table, as [{ prefix, in, out, w5m, w1h, read }], first prefix match wins. */
export function loadRates(file = loadConfig().rates) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).rates || []; } catch { return []; }
}

/** The first rate row whose prefix matches; null when none does or the row says the price is unknown. */
function rateFor(rates, model) {
  const r = rates.find((x) => (model || '').startsWith(x.prefix));
  return r && !r.unknown ? r : null;
}

/** The byte that ends a transcript line. */
const NEWLINE = 0x0a;

/**
 * One transcript line into `into` (message id -> call) and `reads` (tool_use id -> read). A line that is neither an
 * assistant call nor a result for a tracked read is skipped without parsing (results can be megabytes).
 * Merging is idempotent (largest count, earliest time), so a line seen twice changes nothing.
 * @complexity O(n) in the line's characters
 * @alloc      one call or read object per new id, kept in the maps
 */
function parseLine(line, file, into, reads) {
  // A tool result: parse it only when it answers a read we are tracking. The record's type decides what a line is;
  // a substring cannot, since a result can quote a file that says "usage".
  let r = null;
  if (line.includes('"tool_result"')) {
    let wanted = false;
    for (const mt of line.matchAll(TOOL_USE_ID_RE)) if (reads.has(mt[1])) { wanted = true; break; }
    if (wanted) {
      try { r = JSON.parse(line); } catch { return; }
      if (r && r.type !== 'assistant') { addResults(r, reads); return; }
    }
  }
  if (!r) {
    if (!line.includes('"usage"')) return;
    try { r = JSON.parse(line); } catch { return; }
  }
  const m = r && r.message;
  if (!r || r.type !== 'assistant' || !m || !m.usage || !r.timestamp) return;
  for (const b of Array.isArray(m.content) ? m.content : []) {
    if (!b || b.type !== 'tool_use' || !READ_TOOLS.has(b.name) || !b.id || reads.has(b.id)) continue;
    const input = b.input || {};
    // Paths only: a Read's file, or the folder a Grep or Glob searched. Never a pattern, never content.
    reads.set(b.id, { t: Date.parse(r.timestamp), tool: b.name, file: b.name === 'Read' ? input.file_path || null : null, scope: b.name === 'Read' ? null : input.path || null,
      range: b.name === 'Read' ? `${input.offset ?? ''}:${input.limit ?? ''}` : null, chars: 0, nonText: false });
  }
  const u = m.usage;
  const cc = u.cache_creation || {};
  const split = cc.ephemeral_5m_input_tokens != null || cc.ephemeral_1h_input_tokens != null;
  const c = {
    t: Date.parse(r.timestamp), model: m.model || 'unknown',
    input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0,
    w5m: split ? cc.ephemeral_5m_input_tokens || 0 : u.cache_creation_input_tokens || 0,
    w1h: split ? cc.ephemeral_1h_input_tokens || 0 : 0,
  };
  const key = m.id || r.requestId || r.uuid || `${file}:${r.timestamp}`;
  const prev = into.get(key);
  if (!prev) { into.set(key, c); return; }
  // Records of one message share its usage; keep the largest of each count and the earliest time.
  for (const k of ['input', 'output', 'cacheRead', 'w5m', 'w1h']) prev[k] = Math.max(prev[k], c[k]);
  prev.t = Math.min(prev.t, c.t);
}

/** True when `text` is one whole JSON value: a last line that ended without a newline, not one still being written. */
function wholeJson(text) {
  if (!text.trim()) return false;
  try { JSON.parse(text); return true; } catch { return false; }
}

/**
 * The calls and reads in one transcript file from byte `offset` on, into `into` and `reads`. Streams bytes: a
 * transcript can pass 500 MB. Lines split on the newline byte, which never falls inside a UTF-8 character.
 * A last line with no newline is left for the next read unless it is already whole JSON.
 * Returns { result, offset }: result 'ok', 'missing' (no such file) or 'error' (anything else: read again later);
 * offset is the end of the last whole line handled, where the next read of this file starts.
 * @complexity O(B) in the B bytes after `offset`
 * @alloc      the pieces of one unfinished line at a time, dropped on return
 */
async function parseFrom(file, offset, into, reads) {
  let stream;
  try { stream = fs.createReadStream(file, { start: offset }); await new Promise((ok, no) => { stream.once('open', ok); stream.once('error', no); }); } catch (e) {
    if (stream) stream.destroy();
    return { result: e && e.code === 'ENOENT' ? 'missing' : 'error', offset };
  }
  let pos = offset;
  let parts = [];    // pieces of the line not yet ended, so a long line is joined once, not once per chunk
  let result = 'ok';
  try {
    for await (const chunk of stream) {
      let start = 0;
      for (let nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, start)) {
        const piece = chunk.subarray(start, nl);
        const buf = parts.length ? Buffer.concat([...parts, piece]) : piece;
        parts = [];
        parseLine(buf.toString('utf8'), file, into, reads);
        pos += buf.length + 1;
        start = nl + 1;
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
    }
    if (parts.length) {
      const buf = Buffer.concat(parts);
      const tail = buf.toString('utf8');
      if (wholeJson(tail)) { parseLine(tail, file, into, reads); pos += buf.length; }
    }
  } catch { result = 'error'; } finally { stream.destroy(); }
  return { result, offset: pos };
}

/** Sizes of the tool results in a user record, added to the reads they answer. Only lengths are kept. */
function addResults(rec, reads) {
  const content = rec && rec.message && Array.isArray(rec.message.content) ? rec.message.content : [];
  for (const b of content) {
    if (!b || b.type !== 'tool_result' || !reads.has(b.tool_use_id)) continue;
    const c = b.content;
    const n = typeof c === 'string' ? c.length : Array.isArray(c) ? c.reduce((a, x) => a + (x && typeof x.text === 'string' ? x.text.length : 0), 0) : 0;
    const nonText = Array.isArray(c) && c.some((x) => x && x.type !== 'text');   // an image or a PDF page
    // Subagent transcripts can hold two result records for one use (the second often empty): keep the larger size.
    const one = reads.get(b.tool_use_id);
    one.chars = Math.max(one.chars, n);
    one.nonText = one.nonText || nonText;   // no text to measure; counted apart, never as zero tokens silently
  }
}

/** The fields that say a file grew or was replaced; null for a file that cannot be stat'ed. */
async function statOf(f) {
  try { const st = await fs.promises.stat(f); return { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino }; } catch { return null; }
}

/**
 * A session's cache, empty, so every file is read from byte 0. `reads` is shared by the main file and its subagent
 * files, so their reads join the parent's.
 */
function emptySession() { return { files: new Map(), byId: new Map(), reads: new Map(), calls: [], readList: [] }; }

/**
 * True when a file read before cannot be continued from its offset: it vanished or left the subagent list, shrank,
 * was replaced (another inode), or was rewritten in place at the same size. The whole session is then read again.
 */
function mustReread(sess, files, stats) {
  const now = new Map(files.map((f, i) => [f, stats[i]]));
  for (const [f, was] of sess.files) {
    if (!was.read) continue;
    const st = now.get(f);
    if (!st || st.ino !== was.ino || st.size < was.offset || (st.size === was.size && st.mtimeMs !== was.mtimeMs)) return true;
  }
  return false;
}

/**
 * A cached reader of calls per transcript (main file plus <session>/subagents/agent-*.jsonl), sorted by time.
 * `await load(paths)` reads what changed, READ_CONCURRENCY sessions at a time; `get(path)` then returns the calls at
 * once ([] for a missing or unread path), so buildWork stays synchronous.
 * The cache is per file, with the byte offset it was read to (P2 MEDIUM-11: one signature over the whole session
 * reread every file of a live session from byte 0 on each Work load). A file that grew is read from its offset only;
 * transcripts are append-only, and the merge by message id is idempotent, so the result is what a full read gives.
 * A read that failed for a reason other than a missing file keeps what it got, and that file is tried again from
 * its offset on the next load.
 * One gap a full reread would close: a result line read before the tool_use it answers (in another file of the
 * session, read later in the same load) is not seen again, so that one read keeps size 0 until the session rereads.
 */
export function createCallReader() {
  const cache = new Map();     // transcript -> session cache (emptySession)
  const inflight = new Map();  // transcript -> promise of a read in progress
  async function refresh(transcript) {
    const subDir = path.join(path.dirname(transcript), path.basename(transcript, '.jsonl'), 'subagents');
    let subs = [];
    try { subs = (await fs.promises.readdir(subDir)).filter((n) => n.startsWith('agent-') && n.endsWith('.jsonl')).sort().map((n) => path.join(subDir, n)); } catch { /* none */ }
    const files = [transcript, ...subs];
    const stats = await Promise.all(files.map(statOf));
    const hit = cache.get(transcript);
    const sess = hit && !mustReread(hit, files, stats) ? hit : emptySession();
    let changed = sess !== hit;
    for (const [i, f] of files.entries()) {
      const st = stats[i];
      const was = sess.files.get(f) || { offset: 0, size: -1, mtimeMs: -1, ino: null, read: false, failed: false };
      if (!st) { sess.files.set(f, was); continue; }   // missing now, and never read (mustReread covers a read one)
      if (was.read && !was.failed && st.size === was.size && st.mtimeMs === was.mtimeMs) continue;
      const r = await parseFrom(f, was.offset, sess.byId, sess.reads);
      sess.files.set(f, { offset: r.offset, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, read: r.result !== 'missing', failed: r.result === 'error' });
      changed = true;
    }
    if (changed) {
      const sorted = (m) => [...m.values()].filter((c) => !Number.isNaN(c.t)).sort((a, b) => a.t - b.t);
      sess.calls = sorted(sess.byId);
      sess.readList = sorted(sess.reads);
    }
    cache.set(transcript, sess);
  }
  function once(t) {
    if (!inflight.has(t)) inflight.set(t, refresh(t).finally(() => inflight.delete(t)));
    return inflight.get(t);
  }
  return {
    async load(transcripts) {
      const list = [...new Set(transcripts.filter(Boolean))];
      let next = 0;
      const worker = async () => { while (next < list.length) await once(list[next++]); };
      await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, list.length) }, worker));
    },
    get(transcript) { const hit = transcript && cache.get(transcript); return hit ? hit.calls : []; },
    /** The Read, Grep and Glob uses in a loaded transcript, with result sizes: { t, tool, file, scope, chars }. */
    reads(transcript) { const hit = transcript && cache.get(transcript); return hit ? hit.readList : []; },
  };
}

/** Every transcript the log names, for createCallReader().load. */
export function transcriptsOf(entries) { return [...new Set(entries.map((e) => e.transcript).filter(Boolean))]; }

/* ---------- the join ---------- */

function emptyTotals() { return { wallMs: 0, activeMs: 0, calls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, unpricedCalls: 0, models: new Map(), readCount: 0, readChars: 0, readNonText: 0, readFiles: new Map(), readRanges: new Map() }; }

function addRead(tot, r, cwd) {
  tot.readCount++;
  tot.readChars += r.chars;
  if (r.nonText) tot.readNonText++;
  if (!r.file) return;
  const rel = cwd && r.file.startsWith(cwd + path.sep) ? r.file.slice(cwd.length + 1).split(path.sep).join('/') : r.file;
  tot.readFiles.set(rel, (tot.readFiles.get(rel) || 0) + 1);
  // A repeat is the same file and the same range again; reading a long file page by page is not repeating it.
  const key = `${rel}\n${r.range || ''}`;
  tot.readRanges.set(key, (tot.readRanges.get(key) || 0) + 1);
}

/** A row's read tally from its totals: counts, approx tokens, the top files, every distinct path (for kinds) and every
 * [path, reads] pair, most read first (`all`, for the team report). */
function readTally(tot) {
  const files = [...tot.readFiles.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return {
    count: tot.readCount, files: files.length, repeats: [...tot.readRanges.values()].reduce((n, k) => n + k - 1, 0), nonText: tot.readNonText,
    approxTokens: Math.round(tot.readChars / CHARS_PER_TOKEN), top: files.slice(0, READ_TOP), paths: files.map(([f]) => f), all: files,
  };
}

/** One model's share of a row: calls, tokens, cost (unpriced calls counted apart, never priced as free). */
function emptyModel() { return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpricedCalls: 0 }; }

/** A row without its working maps, as the API sends it. `models` is { model: emptyModel() shape }, most output first. */
function finish(tot) {
  const { readCount, readChars, readNonText, readFiles, readRanges, models, ...rest } = tot;
  const byModel = Object.fromEntries([...models.entries()].sort((a, b) => b[1].output - a[1].output || (a[0] < b[0] ? -1 : 1)));
  return { ...rest, models: byModel, reads: readTally(tot) };
}

function addCall(tot, c, rates) {
  tot.calls++;
  tot.tokens.input += c.input; tot.tokens.output += c.output; tot.tokens.cacheRead += c.cacheRead; tot.tokens.cacheWrite += c.w5m + c.w1h;
  if (c.model === SYNTHETIC_MODEL) return;   // Claude Code's own placeholder replies: no tokens, no price
  if (!tot.models.has(c.model)) tot.models.set(c.model, emptyModel());
  const m = tot.models.get(c.model);
  m.calls++; m.input += c.input; m.output += c.output; m.cacheRead += c.cacheRead; m.cacheWrite += c.w5m + c.w1h;
  const r = rateFor(rates, c.model);
  if (!r) { tot.unpricedCalls++; m.unpricedCalls++; return; }
  const usd = (c.input * r.in + c.output * r.out + c.w5m * r.w5m + c.w1h * r.w1h + c.cacheRead * r.read) / PER_MILLION;
  tot.costUsd += usd;
  m.costUsd += usd;
}

function addTotals(into, t) {
  into.wallMs += t.wallMs; into.activeMs += t.activeMs; into.calls += t.calls; into.costUsd += t.costUsd; into.unpricedCalls += t.unpricedCalls;
  into.readCount += t.readCount; into.readChars += t.readChars; into.readNonText += t.readNonText;
  for (const [f, n] of t.readFiles) into.readFiles.set(f, (into.readFiles.get(f) || 0) + n);
  for (const [f, n] of t.readRanges) into.readRanges.set(f, (into.readRanges.get(f) || 0) + n);
  for (const k of Object.keys(into.tokens)) into.tokens[k] += t.tokens[k];
  for (const [name, m] of t.models) {
    if (!into.models.has(name)) into.models.set(name, emptyModel());
    const d = into.models.get(name);
    for (const k of Object.keys(m)) d[k] += m[k];
  }
}

const META_KEYS = ['agent', 'user', 'host', 'repo', 'branch', 'cwd', 'transcript'];

/** Sessions from the log, in spans; then each open span's last seen time from its calls, and the stale rule. */
function sessionsOf(sorted, calls, reads, now, staleMs) {
  const out = new Map();
  for (const e of sorted) {
    if (!e.session) continue;
    let s = out.get(e.session);
    if (!s) { s = { id: e.session, spans: [], stops: [], meta: {}, hasStart: false, rest: emptyTotals() }; out.set(e.session, s); }
    const cur = s.spans[s.spans.length - 1];
    if (e.ev === 'session_end') {
      if (cur && cur.b == null) { cur.b = e.ms; cur.ended = true; }
    } else if (!cur || cur.b != null) {
      s.spans.push({ a: e.ms, b: null, last: e.ms });
    } else cur.last = Math.max(cur.last, e.ms);
    if (e.ev === 'session_stop') s.stops.push(e.ms);
    // session_start fields win; other lines only fill gaps (a session the hook joined late).
    const primary = e.ev === 'session_start';
    if (primary) s.hasStart = true;
    for (const k of META_KEYS) if (e[k] != null && (primary || s.meta[k] == null)) s.meta[k] = e[k];
  }
  for (const s of out.values()) {
    s.calls = calls(s.meta.transcript);
    s.reads = reads(s.meta.transcript);
    if (!s.spans.length) continue;
    if (!s.hasStart && s.calls.length) s.spans[0].a = Math.min(s.spans[0].a, s.calls[0].t);
    const cur = s.spans[s.spans.length - 1];
    if (cur.b != null) continue;
    for (const c of s.calls) if (c.t >= cur.a) cur.last = Math.max(cur.last, c.t);
    if (now - cur.last > staleMs) { cur.b = cur.last; cur.stale = true; }
  }
  return out;
}

/** The span of session `s` that holds time t: the latest span starting at or before t. */
function spanAt(s, t) {
  let hit = null;
  for (const sp of s.spans) if (sp.a <= t) hit = sp;
  return hit;
}

/** Close an interval at time m, or at the end of its span if that came first. */
function closeAt(iv, m) {
  const end = iv.span && iv.span.b != null ? iv.span.b : Infinity;
  iv.b = Math.max(iv.a, Math.min(m, end));
}

/** The interval that owns [t0, t1]: the latest started one open over all of it, or null (the session's own row). */
function ownerOf(ivs, t0, t1, endOf) {
  let o = null;
  for (const iv of ivs) if (iv.a <= t0 && endOf(iv) >= t1 && (!o || iv.a >= o.a)) o = iv;
  return o;
}

/** Give every moment and call of one session span to its owner, adding into the owners' totals. */
function attributeSpan(s, sp, ivs, { now, idleGapMs, rates }) {
  const A = sp.a;
  const B = sp.b != null ? sp.b : now;
  const endOf = (iv) => (iv.b != null ? iv.b : B);
  const inSpan = (t) => t >= A && t <= B;
  const spanCalls = s.calls.filter((c) => inSpan(c.t));
  const pts = [A, B, ...ivs.flatMap((iv) => [iv.a, endOf(iv)]), ...spanCalls.map((c) => c.t), ...s.stops].filter(inSpan);
  const points = [...new Set(pts)].sort((x, y) => x - y);
  for (let i = 1; i < points.length; i++) {
    const t0 = points[i - 1], t1 = points[i], d = t1 - t0;
    const o = ownerOf(ivs, t0, t1, endOf);
    const tot = o ? o.tot : s.rest;
    tot.wallMs += d;
    if (d <= idleGapMs) tot.activeMs += d;
  }
  for (const c of spanCalls) {
    // A call at an interval's very end belongs to whatever comes next; at the span's end, to whoever held it.
    const o = ownerOf(ivs.filter((iv) => c.t < endOf(iv) || endOf(iv) === B), c.t, c.t, endOf);
    addCall(o ? o.tot : s.rest, c, rates);
  }
  for (const r of s.reads) {
    if (!inSpan(r.t)) continue;
    const o = ownerOf(ivs.filter((iv) => r.t < endOf(iv) || endOf(iv) === B), r.t, r.t, endOf);
    addRead(o ? o.tot : s.rest, r, s.meta.cwd ? path.resolve(s.meta.cwd) : null);
  }
}

/**
 * Build the Work rows. opts: { now (ms), idleGapMs, staleMs, rates, calls (transcript -> calls, e.g. reader.get after
 * await reader.load(transcriptsOf(entries))) }. Returns { rows } sorted newest start first; times in rows are ISO
 * strings, durations in ms.
 */
export function buildWork(entries, { now, idleGapMs, staleMs, rates, calls, reads = () => [] }) {
  const sorted = entries.map((e) => ({ ...e, ms: Date.parse(e.t) })).filter((e) => !Number.isNaN(e.ms)).sort((a, b) => a.ms - b.ms);
  const sessions = sessionsOf(sorted, calls, reads, now, staleMs);
  const tasks = new Map();
  const intervals = [];
  for (const e of sorted) {
    if (!e.task || !e.ev || !e.ev.startsWith('task_')) continue;
    let k = tasks.get(e.task);
    if (!k) { k = { id: e.task, intervals: [], open: null, last: null, plan: null, step: null, meta: {}, finishedAt: null }; tasks.set(e.task, k); }
    k.plan = k.plan || e.plan || null;
    k.step = k.step || e.step || null;
    for (const m of META_KEYS) if (e[m] != null && k.meta[m] == null) k.meta[m] = e[m];
    const s = e.session ? sessions.get(e.session) : null;
    if (e.ev === 'task_start') {
      if (k.open && k.open.session !== (e.session || null)) { closeAt(k.open, e.ms); k.open = null; }
      if (!k.open) {
        k.open = { task: k, session: e.session || null, a: e.ms, b: null, span: s ? spanAt(s, e.ms) : null, tot: emptyTotals() };
        k.intervals.push(k.open);
        intervals.push(k.open);
      }
    } else {
      if (k.open) { closeAt(k.open, e.ms); k.open = null; }
      k.finishedAt = e.ms;
    }
    k.last = e.ev;
  }
  // Intervals still open: cut at their span's end if it ended, else they run on (b stays null, meaning now).
  for (const iv of intervals) if (iv.b == null && iv.span && iv.span.b != null) { iv.b = Math.max(iv.a, iv.span.b); iv.cut = true; }

  for (const s of sessions.values()) {
    for (const sp of s.spans) attributeSpan(s, sp, intervals.filter((iv) => iv.span === sp), { now, idleGapMs, rates });
  }
  // A task logged with no session owns its own open time and has no calls.
  for (const iv of intervals) {
    if (iv.span) continue;
    const b = iv.b != null ? iv.b : now;
    iv.tot.wallMs = b - iv.a;
    iv.tot.activeMs = b - iv.a <= idleGapMs ? b - iv.a : 0;
  }

  const rows = [];
  const iso = (ms) => new Date(ms).toISOString();
  for (const k of tasks.values()) {
    if (!k.intervals.length) continue; // done or stop with no start: the CLI refuses these, so only a hand-edited log has them
    const tot = emptyTotals();
    let openMs = 0;
    for (const iv of k.intervals) { addTotals(tot, iv.tot); openMs += (iv.b != null ? iv.b : now) - iv.a; }
    const live = k.intervals.some((iv) => iv.b == null);
    const state = k.last === 'task_done' ? 'done' : k.last === 'task_stop' ? 'parked' : live ? 'open' : 'no_stop';
    const first = k.intervals[0];
    const lastIv = k.intervals[k.intervals.length - 1];
    const meta = { ...k.meta, ...((sessions.get(first.session) || {}).meta || {}) };
    rows.push({
      kind: 'task', id: k.id, state, plan: k.plan, step: k.step, outside: false,
      who: meta.agent || null, user: meta.user || null, host: meta.host || null, repo: meta.repo || null, branch: meta.branch || null,
      start: iso(first.a),
      stop: state === 'open' ? null : iso(state === 'no_stop' ? lastIv.b : k.finishedAt),
      openMs, overlapped: tot.wallMs < openMs, sessions: [...new Set(k.intervals.map((i) => i.session).filter(Boolean))], ...finish(tot),
    });
  }
  for (const s of sessions.values()) {
    if (!s.spans.length) continue;
    const hadTask = intervals.some((iv) => iv.session === s.id);
    if (hadTask && !s.rest.wallMs && !s.rest.calls) continue;
    const lastSp = s.spans[s.spans.length - 1];
    rows.push({
      kind: 'session', id: s.id, state: lastSp.b == null ? 'open' : lastSp.stale ? 'no_stop' : 'done', plan: null, step: null, outside: hadTask,
      who: s.meta.agent || null, user: s.meta.user || null, host: s.meta.host || null, repo: s.meta.repo || null, branch: s.meta.branch || null,
      start: iso(s.spans[0].a), stop: lastSp.b != null ? iso(lastSp.b) : null,
      openMs: s.rest.wallMs, overlapped: false, sessions: [s.id], ...finish(s.rest),
    });
  }
  rows.sort((x, y) => (x.start < y.start ? 1 : x.start > y.start ? -1 : 0));
  return { rows };
}

/* ---------- the Work page's filters ---------- */

/** Rows matching the page's filters: person (git user name), repo, and a start time in [from, to) as epoch ms. */
export function filterWork(rows, { person, repo, from, to } = {}) {
  return rows.filter((r) => (!person || r.user === person) && (!repo || r.repo === repo)
    && (from == null || Date.parse(r.start) >= from) && (to == null || Date.parse(r.start) < to));
}

/** A task's kind: its plan id, else its id before the last ':' or '/', else the id itself. */
export function kindOf(row) {
  if (row.plan) return row.plan;
  const cut = Math.max(row.id.lastIndexOf(':'), row.id.lastIndexOf('/'));
  return cut > 0 ? row.id.slice(0, cut) : row.id;
}

/**
 * Per task kind, over the task rows given (so the page's filters apply): task count, average reads, distinct files
 * and approx read tokens, and the files read in the most tasks of that kind with their share (0 to 1).
 */
export function workKinds(rows) {
  const by = new Map();
  for (const r of rows) {
    if (r.kind !== 'task') continue;
    const k = kindOf(r);
    if (!by.has(k)) by.set(k, { kind: k, tasks: 0, reads: 0, files: 0, tokens: 0, fileTasks: new Map() });
    const g = by.get(k);
    g.tasks++; g.reads += r.reads.count; g.files += r.reads.files; g.tokens += r.reads.approxTokens;
    for (const f of r.reads.paths) g.fileTasks.set(f, (g.fileTasks.get(f) || 0) + 1);
  }
  return [...by.values()].sort((a, b) => b.tasks - a.tasks || (a.kind < b.kind ? -1 : 1)).map((g) => ({
    kind: g.kind, tasks: g.tasks, avgReads: g.reads / g.tasks, avgFiles: g.files / g.tasks, avgApproxTokens: g.tokens / g.tasks,
    common: [...g.fileTasks.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, KIND_COMMON_MAX)
      .map(([f, n]) => ({ path: f, tasks: n, share: n / g.tasks })),
  }));
}

/** The filter choices: every person and repo in the unfiltered rows, sorted. */
export function workChoices(rows) {
  const sorted = (k) => [...new Set(rows.map((r) => r[k]).filter(Boolean))].sort();
  return { people: sorted('user'), repos: sorted('repo') };
}
