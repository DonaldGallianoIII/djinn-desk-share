/**
 * The Djinn Desk server: one process on 127.0.0.1 serving the Desk page and its API.
 *
 * Model:  Claude Opus 5.5, 2026-11-21
 * Status: tested on Linux (tests/desk-server.test.mjs); Mac and native Windows untested
 *
 * Security: binds 127.0.0.1 only; every /api call carries the token in the
 * X-Desk-Token header (the page gets it from the URL fragment, which no browser
 * sends to a server); the Host header must be the loopback address, which stops
 * DNS rebinding; a write must come with no Origin or this server's own.
 * The page never uses innerHTML; rendered documents go into a sandboxed iframe.
 *
 * @interacts  listens on a TCP port; writes DESK_HOME/state/server.json (owner-only, config.mjs) while running
 *             and removes it on shutdown; writes state/repos.json and state/unwatched.json (stop watching);
 *             appends state/activity.jsonl; writes plan
 *             review sidecars; runs git, and Python (deskmail, render_doc, token_report); reads the work
 *             log and the transcripts it names for /api/work; reads and appends a watched worktree's
 *             .djinn/reviews.jsonl for the review routes (reviews.mjs); reads team_folder for /api/team (team.mjs);
 *             reads a watched worktree's .djinn/bay run records and ledger for /api/bay (bay.mjs);
 *             reads the Desk's inbox for decision cards and keeps state/cards/ (cards.mjs), mailing answers and
 *             filing answered card mails through deskmail.
 * @deps       node:http, node:fs, node:path, node:crypto, node:child_process, ./config.mjs, ./plans.mjs,
 *             ./worklog.mjs, ./worklog-join.mjs, ./reviews.mjs, ./team.mjs, ./bay.mjs, ./cards.mjs, ./inplan-mail.mjs (review mail lines), ../static/work-csv.js.
 * @complexity a state call stats the plan files (P files) and rereads only the changed ones (createPlanCache), and
 *             reuses the last git scan, never waiting on a running one
 *             once a first scan has landed; a scan CONFIG.pollMs old, or a write, starts a background rescan (see plans.mjs);
 *             a review write, send or decide reads only its own plan file and sidecar;
 *             an activity post is O(1) plus one cached git lookup per new folder; a work call is
 *             buildWork (worklog-join.mjs) after reading only the bytes appended to each transcript file since the last call; a review tree
 *             or mark is O(F + E) git and ledger work (reviews.mjs), F tracked files, E ledger lines; a team call
 *             reads the changed reports in team_folder, async, and adds them all up (team.mjs); a bay call reads
 *             at most BAY_VIEW.runsMax run records and grids the chosen one, a bay test call reads the ledger (bay.mjs);
 *             a state call also collapses copies of one plan (collapseCopies, O(P log P)); a health call is O(1);
 *             a cards call is one readdir of the Desk's inbox plus a parse of each new mail (cards.mjs).
 * @alloc      the last scan, up to CONFIG.activityKeep events, one rendered page per request, the
 *             call reader's per-transcript cache and the team reader's per-file cache, and the card queue's
 *             caches (one entry per inbox file, drafts, answered keys, recent sends; cards.mjs), all living as long
 *             as the server.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CONFIG, loadConfig, stateDir, serverFile, writeServerFile } from './config.mjs';
import { scanPlansAsync, scanLanesFast, readPlans, readPlan, overlaps, collapseCopies, createPlanCache, createOverlapMemo, saveReview, repoKeyFor, loadReview } from './plans.mjs';
import { sharedLines } from './inplan-mail.mjs';
import { workMailLines, readLog } from './worklog.mjs';
import { buildWork, createCallReader, transcriptsOf, loadRates, filterWork, workChoices, workKinds, WORK_STATES, CHARS_PER_TOKEN } from './worklog-join.mjs';
import { workCsv } from '../static/work-csv.js';
import { reviewStates, markReviewed, markUnreviewed, REVIEW_STATES } from './reviews.mjs';
import { createTeamReader, buildTeam } from './team.mjs';
import { bayWorktrees, readRuns, runGrid, runSummary, testDetail, BAY_STATES } from './bay.mjs';
import { createCardQueue } from './cards.mjs';

const STATIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'static');
const STATIC = { '/': 'index.html', '/app.js': 'app.js', '/theme.css': 'theme.css', '/dom.js': 'dom.js', '/markdown.js': 'markdown.js', '/work.js': 'work.js', '/work-csv.js': 'work-csv.js', '/review.js': 'review.js', '/team.js': 'team.js', '/team-csv.js': 'team-csv.js', '/bay.js': 'bay.js', '/drafts.js': 'drafts.js', '/cards.js': 'cards.js', '/card-model.js': 'card-model.js', '/json-lines.js': 'json-lines.js' };
const MS_PER_MIN = 60000;
const MS_PER_HOUR = 3600000;
const HTTP_NOT_MODIFIED = 304;
const ETAG_HEX_CHARS = 20;   // of the state text's sha1; 80 bits is plenty to tell two states apart
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

/**
 * The plan scan cache, stale-while-revalidate: one scan at a time, its last result kept and served at once.
 * Only the very first read, before any scan has landed, waits for one (P2 MEDIUM-10: a write used to zero
 * the cache, so every request after an agent edit waited a full scan, about 2.7 s at 60 worktrees).
 * `kick` starts a scan and never rejects (a failed scan is logged and the last result stays), so a
 * fire-and-forget caller cannot leave an unhandled rejection that ends the process (P2 MEDIUM-1).
 * A write during a scan cannot be seen by that scan, so `invalidate` then asks for one more after it lands;
 * a burst of writes during one scan costs one extra scan, not one each.
 * With `rescanFactor` (snappy S6), a result counts as old only after max(maxAgeMs, rescanFactor x the last
 * scan's duration), so a slow scan is not restarted the moment it lands; `tick` is the timer's call and kicks only
 * then. An invalidate still starts a scan at once.
 * With `fast` (snappy S5), a read before the first scan lands does not wait: it gets fast()'s result once, marked
 * `dirtyPending: true` (the Desk's fast part is the worktree list and plan files, no `git status`), while the
 * first scan runs in the background.
 * @interacts  calls `scan` (the Desk passes scanPlansAsync plus overlaps) and `fast` at most once; `onLand` with
 *             each new result; `log` on a failed kicked scan or a failed fast().
 * @deps       none.
 * @complexity O(1) per call, plus one `scan` when a refresh starts.
 * @alloc      the last scan result and at most one in-flight promise, both replaced on each landing.
 */
export function createScanCache(scan, { now = Date.now, log = (m) => console.error(m), onLand = () => {}, fast = null, rescanFactor = 0 } = {}) {
  let cache = null;
  let fastResult = null;
  let lastDurationMs = 0;
  const old = (maxAgeMs) => now() - cache.at >= Math.max(maxAgeMs, rescanFactor * lastDurationMs);
  let inflight = null;
  let wanted = 0;   // bumped by each invalidate; a scan that started before the last bump is behind
  function refresh() {
    if (!inflight) {
      const gen = wanted;
      const started = now();
      inflight = Promise.resolve().then(scan).then((r) => {
        lastDurationMs = now() - started;
        cache = { ...r, at: now() };
        onLand(cache);
        return cache;
      }).finally(() => {
        inflight = null;
        if (gen !== wanted) kick();
      });
    }
    return inflight;
  }
  function kick() { refresh().catch((e) => log(`Djinn Desk: plan scan failed: ${e && e.message}`)); }
  /** The last scan at once; starts a background rescan when it is maxAgeMs old. Waits only before the first scan lands. */
  async function get(maxAgeMs) {
    if (!cache && fast) {
      kick();
      if (!fastResult) {
        try { fastResult = { ...fast(), at: now(), dirtyPending: true }; } catch (e) { log(`Djinn Desk: fast scan failed: ${e && e.message}`); return refresh(); }
      }
      return fastResult;
    }
    if (!cache) return refresh();
    if (old(maxAgeMs)) kick();
    return cache;
  }
  /** The timer's call: start a scan when there is none yet or the last one is old. */
  function tick(maxAgeMs) { if (!cache || old(maxAgeMs)) kick(); }
  /** After a write: start a rescan, or ask for one more when a scan is already running. Readers keep the last result. */
  function invalidate() {
    wanted++;
    if (!inflight) kick();
  }
  return { refresh, kick, get, tick, invalidate, last: () => cache || fastResult, lastDurationMs: () => lastDurationMs };
}

export function createDesk({ repos = [], token = crypto.randomBytes(24).toString('hex') } = {}) {
  const cfg = loadConfig();
  const state = stateDir();
  const reposFile = path.join(state, 'repos.json');
  const activityFile = path.join(state, 'activity.jsonl');
  let watched = new Set();
  try { for (const r of JSON.parse(fs.readFileSync(reposFile, 'utf8'))) watched.add(r); } catch { /* none yet */ }
  // Repos the user stopped watching (snappy S7), by repo key; an agent's edit there does not add them back.
  const unwatchedFile = path.join(state, 'unwatched.json');
  const unwatched = new Set();
  try { for (const r of JSON.parse(fs.readFileSync(unwatchedFile, 'utf8'))) unwatched.add(r); } catch { /* none yet */ }
  for (const r of repos) addRepo(r);
  const activity = [];
  let activitySeq = 0;   // rises with every recorded event; the overlap memo and the state ETag key on it
  try {
    const lines = fs.readFileSync(activityFile, 'utf8').trim().split('\n').slice(-CONFIG.activityKeep);
    for (const l of lines) { try { activity.push(JSON.parse(l)); } catch { /* skip a torn line */ } }
  } catch { /* none yet */ }
  const listeners = new Set();
  const calls = createCallReader();   // transcript calls for the Work page, cached for the server's life
  const team = createTeamReader();    // parsed team reports, cached by name, size and modified time
  /** One deskmail send as { ok, error }. */
  const mailOut = async (from, to, text) => { const r = await py([cfg.deskmail, 'send', '--from', from, '--to', to], text); return { ok: r.ok, error: r.stderr.trim() }; };
  // Decision cards from the Desk's inbox (cards.mjs). py() is a function declaration further down, hoisted.
  const cards = createCardQueue({ mailRoot: cfg.mailRoot, stateDir: state, mailbox: CONFIG.cards.mailbox, now: Date.now,
    sendMail: mailOut,
    fileMail: async (file) => { const r = await py([cfg.deskmail, 'file', CONFIG.cards.mailbox, file]); return { ok: r.ok, error: r.stderr.trim() }; },
    coordinator: cfg.cardsCoordinator,   // config.json cards_coordinator; unset sends no copy
    answeredKeep: CONFIG.cards.answeredKeep, mailMaxBytes: CONFIG.cards.mailMaxBytes });
  let cardsToldVersion = 0;   // the queue version the page was last told about
  /**
   * The timer's card check: a new card mail tells the page; a broken unread one mails its sender once. It compares
   * versions, not the scan's own result, because a GET /api/cards may have scanned the new mail first.
   */
  async function cardTick() {
    try {
      cards.scan();
      if (cards.version() !== cardsToldVersion) { cardsToldVersion = cards.version(); broadcast('cards'); }
      await cards.mailErrors(CONFIG.mailFrom);
      await cards.fileSuperseded();   // older revisions of closed cards leave the Desk's unread count
    } catch (e) { console.error(`Djinn Desk: card scan failed: ${e && e.message}`); }
  }

  /**
   * Watch the repo that holds dir. byHand is a person asking (open, start --repo, POST /api/repos): it also undoes a
   * stop. An agent's edit (byHand false) never adds a repo the user stopped watching.
   */
  function addRepo(dir, { byHand = true } = {}) {
    const key = repoKeyFor(path.resolve(dir));
    if (!key) return false;
    if (unwatched.has(key.repo)) {
      if (!byHand) return false;
      unwatched.delete(key.repo);
      fs.writeFileSync(unwatchedFile, JSON.stringify([...unwatched], null, 1));
    }
    const known = [...watched].some((w) => { const k = repoKeyFor(w); return k && k.repo === key.repo; });
    if (!known) {
      watched.add(key.top);
      fs.writeFileSync(reposFile, JSON.stringify([...watched], null, 1));
    }
    return true;
  }

  /**
   * Stop watching the repo that holds dir (snappy S7): it leaves repos.json and goes into unwatched.json. Nothing on
   * disk is deleted. Its plans and lanes leave the state when the scan this starts lands. False when dir is not in a
   * watched repo.
   */
  function removeRepo(dir) {
    const key = repoKeyFor(path.resolve(dir));
    if (!key) return false;
    const drop = [...watched].filter((w) => { const k = repoKeyFor(w); return k && k.repo === key.repo; });
    if (!drop.length) return false;
    for (const w of drop) watched.delete(w);
    fs.writeFileSync(reposFile, JSON.stringify([...watched], null, 1));
    unwatched.add(key.repo);
    fs.writeFileSync(unwatchedFile, JSON.stringify([...unwatched], null, 1));
    invalidate();
    broadcast('plans');
    return true;
  }

  // Scans run in the background (scanPlansAsync, child git processes), one at a time; readers get the last result at
  // once (createScanCache). A big repo (60 worktrees) takes about 2.7 s of git, which blocked every click when it ran inline.
  // When a scan lands with different plans, lanes or shared files, the page is told to reload.
  let usageRun = null;
  let docsCache = null;
  let lastSig = '';
  // Plan entries by file stat, one parse per distinct text, shared by the scan and every state call (snappy S2).
  const planCache = createPlanCache();
  // Overlap marks, recomputed only when plans, lanes or activity changed (snappy S3).
  const overlapMemo = createOverlapMemo();
  const marksFor = (plans, lanes) => overlapMemo.get({ plans, plansVersion: planCache.version, lanes, activity,
    activityVersion: activitySeq, editingNowMs: CONFIG.editingNowMs });
  const scans = createScanCache(async () => {
    const { plans, lanes } = await scanPlansAsync([...watched], planCache);
    return { plans, lanes, ...marksFor(plans, lanes) };
  }, { fast: () => {
    // Before the first git scan lands: worktrees and plan files only, so a cold start draws in well under a second.
    const lanes = scanLanesFast([...watched]);
    const plans = readPlans(lanes, planCache);
    return { plans, lanes, ...marksFor(plans, lanes) };
  }, rescanFactor: CONFIG.rescanFactor, onLand: (s) => {
    const sig = crypto.createHash('sha1').update(JSON.stringify([s.plans.map((p) => [p.key, p.sha, p.review && p.review.revision, p.errors]), s.lanes, s.shared])).digest('hex');
    if (sig !== lastSig) { lastSig = sig; broadcast('plans'); }
  } });
  /** The last scan, or an empty one before the first finishes. Never blocks. */
  function scan() {
    return scans.last() || { at: 0, plans: [], lanes: [], ...overlaps([], [], activity, CONFIG.editingNowMs) };
  }
  /** The last scan with current plan files; a scan maxAgeMs old starts a background rescan but is still served. */
  async function fresh(maxAgeMs) {
    const base = await scans.get(maxAgeMs);
    // Plan files are cheap to read: always current. Only the git part (branches, dirty files) is reused.
    const plans = readPlans(base.lanes, planCache);
    return { ...base, plans, ...marksFor(plans, base.lanes) };
  }
  /** After a write: start a rescan without dropping what readers see meanwhile. Never rejects (scans.kick). */
  function invalidate() { scans.invalidate(); }

  let stateBody = null;   // { key, text, etag, validUntil }: the last state text (snappy S4)
  /**
   * The page's state as JSON text, its ETag, and how long each part took: { body, etag, timing: { plans, overlaps,
   * serialize } } in ms (timing goes out as Server-Timing, snappy S1). The text is kept and sent again while its
   * inputs are unchanged (snappy S4): the plans version, the git scan, the activity count, the overlap memo, the
   * watched repos. It is also rebuilt after CONFIG.pollMs, so `now` is never older than that. The ETag leaves
   * `now` out; the page reads its own clock for EDITING NOW.
   */
  async function publicState() {
    const t0 = performance.now();
    const s = await fresh(CONFIG.pollMs);
    const t1 = performance.now();
    const key = [planCache.version, s.at, activitySeq, overlapMemo.version, [...watched].join('\n')].join('|');
    const nowMs = Date.now();
    if (stateBody && stateBody.key === key && nowMs < stateBody.validUntil) {
      return { body: stateBody.text, etag: stateBody.etag, timing: { plans: t1 - t0, overlaps: 0, serialize: 0 } };
    }
    const body = {
      config: { autosaveDebounceMs: CONFIG.autosaveDebounceMs, editingNowMs: CONFIG.editingNowMs, pollMs: CONFIG.pollMs },
      repos: [...watched],
      // Copies of one plan in many lane worktrees go out once, with the other worktrees listed (collapseCopies).
      plans: collapseCopies(s.plans).map((p) => ({ ...p, marks: s.marks[p.key] || {} })),
      shared: s.shared,
      dirtyPending: !!s.dirtyPending,
      lanes: s.lanes.map((l) => ({ worktree: l.worktree, branch: l.branch, dirty: l.dirty.length })),
      activity: activity.slice(-200),
    };
    const t2 = performance.now();
    // The ETag hashes everything but `now`, so a rebuild that only moved the clock still answers 304.
    const content = JSON.stringify(body);
    const etag = `"${crypto.createHash('sha1').update(content).digest('hex').slice(0, ETAG_HEX_CHARS)}"`;
    const text = `${content.slice(0, -1)},"now":${nowMs}}`;
    stateBody = { key, text, etag, validUntil: nowMs + CONFIG.pollMs };
    const t3 = performance.now();
    return { body: text, etag, timing: { plans: t1 - t0, overlaps: t2 - t1, serialize: t3 - t2 } };
  }

  /** A Server-Timing header value from { name: ms }. */
  function serverTiming(timing) {
    return Object.entries(timing).map(([k, v]) => `${k};dur=${v.toFixed(1)}`).join(', ');
  }

  function broadcast(kind) {
    for (const res of listeners) res.write(`data: ${JSON.stringify({ kind, at: Date.now() })}\n\n`);
  }

  function py(args, input) {
    return new Promise((resolve) => {
      const child = execFile(cfg.python, args, { timeout: CONFIG.pythonTimeoutMs, maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, DESK_MAIL_ROOT: cfg.mailRoot, PYTHONIOENCODING: 'utf-8' } },
      (err, stdout, stderr) => resolve({ ok: !err, stdout, stderr: stderr || (err && err.message) || '' }));
      if (input !== undefined) child.stdin.end(input);
    });
  }

  function allowedDoc(file) {
    const real = fs.realpathSync(file);
    const roots = [cfg.conventions, path.join(cfg.root, 'docs'), ...scan().lanes.map((l) => l.worktree)];
    return roots.some((r) => { try { return real.startsWith(fs.realpathSync(r) + path.sep); } catch { return false; } }) && /\.md$/i.test(real);
  }

  async function render(file) {
    const out = path.join(state, 'render');
    const r = await py([cfg.renderDoc, file, '--out', out]);
    if (!r.ok) return { error: r.stderr.trim() };
    const m = /-> (.+\.html)/.exec(r.stdout);
    if (!m) return { error: 'renderer printed no output path' };
    return { html: fs.readFileSync(m[1].trim(), 'utf8') };
  }

  function listMarkdown(dir, base = dir, out = [], depth = 0) {
    if (depth > 6) return out;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      if (e.name.startsWith('.') || ['node_modules', 'vendor', 'dist', 'build', '__pycache__', 'audits'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) listMarkdown(p, base, out, depth + 1);
      else if (e.name.endsWith('.md')) out.push({ file: p, rel: path.relative(base, p).split(path.sep).join('/') });
    }
    return out;
  }

  function recordActivity(payload) {
    const input = payload.tool_input || {};
    const file = input.file_path || input.notebook_path;
    if (!file) return null;
    const abs = path.resolve(payload.cwd || '.', file);
    const key = repoKeyFor(path.dirname(abs)) || repoKeyFor(payload.cwd || '.');
    const e = {
      t: Date.now(), tool: payload.tool_name, file: abs,
      agent: payload.desk_agent || (payload.session_id ? `session-${String(payload.session_id).slice(0, 8)}` : 'unknown'),
      session: payload.session_id || null,
      repo: key ? key.repo : null,
      worktree: key ? key.top : null,
      rel: key ? path.relative(key.top, abs).split(path.sep).join('/') : null,
    };
    activity.push(e);
    activitySeq++;
    if (activity.length > CONFIG.activityKeep) activity.splice(0, activity.length - CONFIG.activityKeep);
    fs.appendFileSync(activityFile, JSON.stringify(e) + '\n');
    // An edit changes EDITING NOW marks (the overlap memo keys on activitySeq), not git: the dirty files follow on
    // the next timed scan (snappy S6). Only a repo seen for the first time needs a scan now.
    const before = watched.size;
    if (e.worktree) addRepo(e.worktree, { byHand: false });
    if (watched.size !== before) invalidate();
    broadcast('activity');
    return e;
  }

  /**
   * The mail for a whole-plan approval: every step is approved unless the reviewer denied it, and the mail lists both sets by
   * id so an agent never has to guess (2026-11-21: an approval with no step marks read "Accepted: none").
   */
  function approvedMail(p, review) {
    const go = [], skip = [], skipFiles = [];
    for (const s of p.block.steps) {
      const r = review.steps[s.id] || { files: {} };
      if (r.verdict === 'deny') { skip.push(s.id); continue; }
      go.push(s.id);
      for (const f of s.files || []) if ((r.files[f.path] || {}).verdict === 'deny') skipFiles.push(`${s.id} ${f.path}`);
    }
    const rel = path.relative(p.worktree, p.file).split(path.sep).join('/').replace(/\.md$/, '.review.json');
    return [
      `PLAN APPROVED: ${p.block.plan_id} (round ${review.round || 1})`,
      `Approved steps (every step not denied): ${go.join(', ') || 'none'}.`,
      `Denied steps, do not do: ${skip.join(', ') || 'none'}. Denied files: ${skipFiles.join(', ') || 'none'}.`,
      `Comments and full verdicts: ${rel}`,
      `Start now in the plan's build order. Answer every comment. Mail ${CONFIG.coordinatorMailbox} a heartbeat every ${CONFIG.heartbeatMinutes} minutes and a line on each landing.`,
      ...workMailLines(p.block.plan_id, go),
    ].join('\n');
  }

  function reviewMail(p, review) {
    const acc = [], den = [], pend = [];
    let comments = review.overall_comment ? 1 : 0;
    for (const s of p.block.steps) {
      const r = review.steps[s.id] || { files: {} };
      if (r.comment) comments++;
      const files = s.files || [];
      const denied = files.filter((f) => (r.files[f.path] || {}).verdict === 'deny').map((f) => f.path);
      // In an accepted step, a file not denied counts as accepted.
      const accepted = files.filter((f) => { const v = (r.files[f.path] || {}).verdict; return v === 'accept' || (r.verdict === 'accept' && v !== 'deny'); }).map((f) => f.path);
      for (const f of files) if ((r.files[f.path] || {}).comment) comments++;
      if (r.verdict === 'deny') den.push(s.id);
      else if (r.verdict === 'accept') acc.push(accepted.length ? `${s.id} (${accepted.join(', ')})` : s.id);
      else pend.push(s.id);
      if (r.verdict !== 'deny') for (const d of denied) den.push(`${s.id} ${d}`);
    }
    const rel = path.relative(p.worktree, p.file).split(path.sep).join('/').replace(/\.md$/, '.review.json');
    return [
      `Plan review sent: ${p.block.plan_id} (round ${review.round || 1})`,
      `Accepted: ${acc.join(', ') || 'none'}. Denied: ${den.join(', ') || 'none'}. Pending: ${pend.join(', ') || 'none'}.`,
      `${comments} comment(s). Full verdicts: ${rel}`,
      'Do the accepted parts. Revise the denied parts and resubmit the plan. Answer every comment.',
      ...sharedLines(p.block),
    ].join('\n');
  }

  async function readBody(req) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > CONFIG.bodyLimitBytes) throw Object.assign(new Error('body too large'), { status: 413 });
      chunks.push(c);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('body is not JSON'), { status: 400 }); }
  }

  function send(res, status, body, type = 'application/json; charset=utf-8', headers = {}) {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self' about:; img-src 'self' data:", ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  }

  /** Work rows from the log and the transcripts it names; the filters come from the query string. */
  async function workRows(q) {
    const entries = readLog();
    await calls.load(transcriptsOf(entries));
    const now = Date.now();
    const all = buildWork(entries, { now, idleGapMs: CONFIG.idleGapMin * MS_PER_MIN, staleMs: CONFIG.sessionStaleHours * MS_PER_HOUR, rates: loadRates(cfg.rates), calls: calls.get, reads: calls.reads }).rows;
    const num = (k) => (q.get(k) && Number.isFinite(Number(q.get(k))) ? Number(q.get(k)) : null);
    return { now, all, rows: filterWork(all, { person: q.get('person') || null, repo: q.get('repo') || null, from: num('from'), to: num('to') }) };
  }

  /** A watched worktree by path, or null: review routes never touch a folder the Desk does not watch. */
  async function watchedWorktree(dir) {
    if (!dir) return null;
    let real;
    try { real = fs.realpathSync(String(dir)); } catch { return null; }
    const lanes = (await fresh(CONFIG.pollMs)).lanes;
    return lanes.map((l) => l.worktree).find((w) => { try { return fs.realpathSync(w) === real; } catch { return false; } }) || null;
  }

  /** Counts per folder at every depth, for the Review tab's tree. */
  function folderCounts(files) {
    const by = new Map();
    for (const f of files) {
      const parts = f.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        if (!by.has(dir)) by.set(dir, { path: dir, counts: { reviewed: 0, changed: 0, not_reviewed: 0 } });
        by.get(dir).counts[f.state]++;
      }
    }
    return [...by.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /**
   * One plan by key ("<worktree>|<name>"), read from disk now, so a route sees its own last write. Only that plan
   * file and its sidecar are read: no other plan, no overlaps, and no wait on a running scan once one has landed.
   * The worktree must be a lane of the last scan, so a key cannot reach a folder the Desk does not watch.
   */
  async function findPlan(key) {
    const k = String(key || '');
    const { lanes } = await scans.get(CONFIG.pollMs);
    const lane = lanes.find((l) => k.startsWith(`${l.worktree}|`));
    if (!lane) return undefined;
    const p = readPlan(lane, k.slice(lane.worktree.length + 1));
    return p && p.block ? p : undefined;
  }

  const routes = {
    // An If-None-Match that matches the ETag gets 304 and no body; the page fetches with cache: 'no-cache', so the
    // browser revalidates by itself and hands the page its cached copy (snappy S4).
    'GET /api/state': async (b, q, req) => {
      const { body, etag, timing } = await publicState();
      const headers = { 'Server-Timing': serverTiming(timing), ETag: etag, 'Cache-Control': 'private, no-cache' };
      if (req && req.headers['if-none-match'] === etag) return [HTTP_NOT_MODIFIED, '', undefined, headers];
      return [200, body, undefined, headers];
    },
    // A liveness probe for `djinn-desk status` and `open`: no scan, no plan data, a few bytes.
    'GET /api/health': async () => [200, { ok: true, pid: process.pid, scannedAt: (scans.last() || { at: 0 }).at }],
    'PUT /api/review': async (b) => {
      const p = await findPlan(b.key);
      if (!p) return [404, { error: 'no such plan, or its block has errors' }];
      const incoming = { ...b.review, plan_id: p.block.plan_id, plan_sha256: p.sha };
      const r = saveReview(p.file, incoming, b.revision);
      if (!r.ok) return [409, { error: 'changed in another tab or by the agent; reload', current: r.current }];
      invalidate();
      broadcast('plans');
      return [200, { revision: r.review.revision, updated_at: r.review.updated_at }];
    },
    'POST /api/review/send': async (b) => {
      const p = await findPlan(b.key);
      if (!p) return [404, { error: 'no such plan' }];
      const { review } = loadReview(p.file, p.block, p.sha);
      const r = saveReview(p.file, { ...review, status: 'sent' }, review.revision || 0);
      if (!r.ok) return [409, { error: 'changed meanwhile; reload' }];
      const text = reviewMail(p, r.review);
      const m = await py([cfg.deskmail, 'send', '--from', CONFIG.mailFrom, '--to', p.block.mailbox], text);
      invalidate();
      broadcast('plans');
      return [m.ok ? 200 : 502, { sent: m.ok, mail: text, error: m.ok ? undefined : m.stderr.trim() }];
    },
    // A whole-plan decision (2026-11-21). Approve says start; "don't do this plan" carries the reviewer's reason or edits.
    'POST /api/review/decide': async (b) => {
      const p = await findPlan(b.key);
      if (!p) return [404, { error: 'no such plan' }];
      const decision = b.decision === 'approve' ? 'approved' : b.decision === 'reject' ? 'rejected' : null;
      if (!decision) return [400, { error: 'decision must be approve or reject' }];
      const reason = String(b.reason || '').slice(0, CONFIG.decisionReasonMax);
      if (decision === 'rejected' && !reason.trim()) return [400, { error: 'say what to change or why not' }];
      const { review } = loadReview(p.file, p.block, p.sha);
      const r = saveReview(p.file, { ...review, status: decision, decision_reason: reason, decided_at: new Date().toISOString() }, review.revision || 0);
      if (!r.ok) return [409, { error: 'changed meanwhile; reload' }];
      const rel = path.relative(p.worktree, p.file).split(path.sep).join('/').replace(/\.md$/, '.review.json');
      const text = decision === 'approved'
        ? approvedMail(p, r.review)
        : [`PLAN NOT APPROVED: ${p.block.plan_id} (round ${r.review.round || 1}). Do not start it.`,
          `What to change or why: ${reason}`, `Full verdicts: ${rel}`,
          'Revise the plan and resubmit it for review, or drop it if the reason says so.'].join('\n');
      const m = await py([cfg.deskmail, 'send', '--from', CONFIG.mailFrom, '--to', p.block.mailbox], text);
      invalidate();
      broadcast('plans');
      return [m.ok ? 200 : 502, { sent: m.ok, mail: text, error: m.ok ? undefined : m.stderr.trim() }];
    },
    'POST /api/review/close': async (b) => {
      const p = await findPlan(b.key);
      if (!p) return [404, { error: 'no such plan' }];
      const { review } = loadReview(p.file, p.block, p.sha);
      const r = saveReview(p.file, { ...review, status: 'done' }, review.revision || 0);
      invalidate();
      broadcast('plans');
      return [r.ok ? 200 : 409, { ok: r.ok }];
    },
    'POST /api/activity': async (b) => [200, { recorded: !!recordActivity(b) }],
    // Decision cards (cards.mjs): the queue, one card's draft picks, Save and send, and Dismiss.
    'GET /api/cards': async () => [200, { ...cards.list(), autosaveDebounceMs: CONFIG.autosaveDebounceMs, at: Date.now() }],
    // No broadcast on a draft save: the page that saved already shows it, and a redraw would land under the typing.
    'PUT /api/cards/draft': async (b) => cards.saveDraft(b.key, b.revision, b.picks && typeof b.picks === 'object' ? b.picks : {}),
    // via: the page sends X-Desk-Via: page; anything else is recorded as a script (api). A record, not a check.
    'POST /api/cards/send': async (b, q, req) => {
      const [status, out] = await cards.send(b.key, CONFIG.mailFrom, { via: req.headers['x-desk-via'] });
      broadcast('cards');
      broadcast('mail');
      return [status, out];
    },
    // Close a card without answering: the agent is mailed that it was dismissed (cards.mjs send with dismiss).
    'POST /api/cards/dismiss': async (b, q, req) => {
      const [status, out] = await cards.send(b.key, CONFIG.mailFrom, { dismiss: true, via: req.headers['x-desk-via'] });
      broadcast('cards');
      broadcast('mail');
      return [status, out];
    },
    'GET /api/work': async (b, q) => {
      const { now, all, rows } = await workRows(q);
      // Each row's full list of paths feeds the kinds table only; the page gets the top files.
      const slim = rows.map((r) => ({ ...r, reads: { ...r.reads, paths: undefined, all: undefined } }));
      return [200, { rows: slim, kinds: workKinds(rows), ...workChoices(all), states: WORK_STATES, idleGapMin: CONFIG.idleGapMin, charsPerToken: CHARS_PER_TOKEN, total: all.length, at: now }];
    },
    'GET /api/review-tree': async (b, q) => {
      const top = await watchedWorktree(q.get('repo'));
      if (!top) return [404, { error: 'not a watched worktree' }];
      const r = reviewStates(top, { claims: true });
      let head = null;
      try { head = execFileSync('git', ['--no-optional-locks', '-C', top, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* no commit yet */ }
      return [200, { top, head, counts: r.counts, folders: folderCounts(r.files), files: r.files, states: REVIEW_STATES }];
    },
    'POST /api/review-mark': async (b) => {
      const top = await watchedWorktree(b.repo);
      if (!top) return [404, { error: 'not a watched worktree' }];
      if (!['reviewed', 'unreviewed'].includes(b.op)) return [400, { error: 'op must be reviewed or unreviewed' }];
      const paths = Array.isArray(b.paths) ? b.paths.map(String).slice(0, CONFIG.reviewPathsMax) : [];
      if (!paths.length) return [400, { error: 'no paths' }];
      const note = String(b.note || '').slice(0, CONFIG.reviewNoteMax);
      const batch = b.batch ? String(b.batch).slice(0, CONFIG.reviewNoteMax) : null;
      const now = new Date().toISOString();
      // The page says what it showed: the commit for folder and everything marks, the blob for a single file.
      const expect = b.expect && typeof b.expect === 'object' ? Object.fromEntries(Object.entries(b.expect).map(([k, v]) => [String(k), String(v)])) : null;
      const r = b.op === 'reviewed'
        ? markReviewed(top, paths, { note: note || null, batch, now, head: b.head ? String(b.head) : null, expect })
        : markUnreviewed(top, paths, { note: note || null, batch, now });
      if (r.error) return [r.status || 400, { error: r.error }];
      broadcast('review');
      return [200, { marked: r.marked, skipped: r.skipped }];
    },
    // The Team tab: every report/1 in team_folder, added up. config.json is read each time, so setting the folder needs no restart.
    'GET /api/team': async () => {
      const folder = loadConfig().teamFolder;
      if (!folder) return [200, { folder: null, at: Date.now() }];
      const { reports, skipped, error } = await team.read(folder);
      if (error) return [200, { folder, error, skipped, at: Date.now() }];
      const t = buildTeam(reports);
      return [200, { folder, ...t, skipped: [...skipped, ...t.skipped], reviewStates: REVIEW_STATES, charsPerToken: CHARS_PER_TOKEN, at: Date.now() }];
    },
    // The Test Bay tab. No repo: the watched worktrees that hold .djinn/bay. With one: its runs (newest first) and the
    // chosen run (`run`, else the newest) as a grid of lanes by test group.
    'GET /api/bay': async (b, q) => {
      const lanes = (await fresh(CONFIG.pollMs)).lanes;
      const withBay = new Set(bayWorktrees(lanes.map((l) => l.worktree)));
      const worktrees = lanes.filter((l) => withBay.has(l.worktree)).map((l) => ({ worktree: l.worktree, branch: l.branch }));
      if (!q.get('repo')) return [200, { worktrees, states: BAY_STATES, at: Date.now() }];
      const top = await watchedWorktree(q.get('repo'));
      if (!top) return [404, { error: 'not a watched worktree' }];
      const { runs, skipped } = readRuns(top);
      const want = q.get('run');
      const run = want ? runs.find((r) => r.id === want) : runs[0];
      if (want && !run) return [404, { error: `no run ${want}` }];
      return [200, { worktrees, top, runs: runs.map(runSummary), skipped, run: run || null, grid: run ? runGrid(run) : null, states: BAY_STATES, at: Date.now() }];
    },
    'GET /api/bay/test': async (b, q) => {
      const top = await watchedWorktree(q.get('repo'));
      if (!top) return [404, { error: 'not a watched worktree' }];
      const t = String(q.get('test') || '');
      if (!t) return [400, { error: 'no test' }];
      return [200, testDetail(top, t)];
    },
    // For scripts. The page builds its CSV from the rows it shows (work-csv.js), so a download never differs from the screen.
    'GET /api/work.csv': async (b, q) => [200, workCsv((await workRows(q)).rows, WORK_STATES, CHARS_PER_TOKEN), 'text/csv; charset=utf-8'],
    'POST /api/repos': async (b) => [addRepo(String(b.path || '')) ? 200 : 400, { repos: [...watched] }],
    'POST /api/repos/remove': async (b) => [removeRepo(String(b.path || '')) ? 200 : 400, { repos: [...watched] }],
    'GET /api/mail': async () => {
      const r = await py([cfg.deskmail, 'summary', '--json']);
      return r.ok ? [200, JSON.parse(r.stdout)] : [502, { error: r.stderr.trim() }];
    },
    'POST /api/mail': async (b) => {
      const r = await py([cfg.deskmail, 'send', '--from', String(b.from || CONFIG.mailFrom), '--to', String(b.to || '')], String(b.text || ''));
      broadcast('mail');
      return [r.ok ? 200 : 400, r.ok ? { sent: true } : { error: r.stderr.trim() }];
    },
    'GET /api/docs': async () => {
      // Walking every worktree takes seconds on a big repo and blocks the server, so the list is kept for
      // CONFIG.docsCacheMs; a doc render never waits behind a fresh walk while the cache is warm.
      if (!docsCache || Date.now() - docsCache.at > CONFIG.docsCacheMs) {
        const groups = scan().lanes.map((l) => ({ title: `${path.basename(l.worktree)} (${l.branch})`, root: l.worktree, files: listMarkdown(l.worktree) }));
        docsCache = { at: Date.now(), groups };
      }
      return [200, { groups: docsCache.groups }];
    },
    'GET /api/conventions': async () => [200, { groups: [{ title: 'Conventions', root: cfg.conventions, files: listMarkdown(cfg.conventions) }] }],
    'GET /api/render': async (b, q) => {
      const file = q.get('file') || '';
      if (!fs.existsSync(file) || !allowedDoc(file)) return [403, { error: 'only .md files inside a watched worktree or the conventions' }];
      const r = await render(file);
      return [r.error ? 500 : 200, r];
    },
    'GET /api/usage': async (b, q) => {
      const dir = path.join(state, 'usage');
      const page = path.join(dir, 'html', 'index.html');
      if (q.get('refresh') === '1' || !fs.existsSync(page)) {
        // One report at a time: it reads every transcript, and each click used to start another copy.
        if (!usageRun) usageRun = py([cfg.tokenReport, 'all', '--data', path.join(dir, 'data'), '--out', path.join(dir, 'html')]).finally(() => { usageRun = null; });
        const r = await usageRun;
        if (!r.ok) return [500, { error: r.stderr.trim() }];
      }
      return [200, { html: fs.readFileSync(page, 'utf8'), at: fs.statSync(page).mtimeMs }];
    },
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const port = server.address().port;
    const hostOk = [`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host);
    if (!hostOk) return send(res, 421, { error: 'wrong host' });
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const f = path.join(STATIC_DIR, STATIC[url.pathname]);
      return send(res, 200, fs.readFileSync(f, 'utf8'), TYPES[path.extname(f)]);
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    const given = req.headers['x-desk-token'] || '';
    if (given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) return send(res, 403, { error: 'bad token' });
    const origin = req.headers.origin;
    if (req.method !== 'GET' && origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return send(res, 403, { error: 'foreign origin' });
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      listeners.add(res);
      req.on('close', () => listeners.delete(res));
      return undefined;
    }
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return send(res, 404, { error: 'no such endpoint' });
    try {
      const body = req.method === 'GET' ? {} : await readBody(req);
      const [status, out, type, headers] = await handler(body, url.searchParams, req);
      return send(res, status, out, type, headers);
    } catch (e) {
      return send(res, e.status || 500, { error: e.message });
    }
  });

  let ticker = null;
  function start(port = 0) {
    return new Promise((resolve) => {
      server.listen(port, '127.0.0.1', () => {
        const info = { port: server.address().port, token, pid: process.pid, started: new Date().toISOString() };
        ticker = setInterval(() => { scans.tick(CONFIG.pollMs); cardTick(); }, CONFIG.pollMs);
        scans.kick();
        cardTick();
        resolve(info);
      });
    });
  }
  function stop() {
    clearInterval(ticker);
    for (const res of listeners) res.end();
    listeners.clear();
    return new Promise((resolve) => server.close(() => resolve()));
  }
  return { start, stop, token, server };
}

/**
 * The line the server prints when it is up. The link with the token goes only to a terminal: started by
 * `djinn-desk open`, stdout is state/server.log, and the token must not land there (P2 MEDIUM-9).
 * `djinn-desk url` prints the link from server.json.
 * @complexity O(1)
 * @alloc      the string
 */
export function serverStartLine(info, url, toTerminal) {
  return toTerminal ? `Djinn Desk: ${url}` : `Djinn Desk: listening on 127.0.0.1:${info.port}, pid ${info.pid} (djinn-desk url prints the link)`;
}

/** Run as the long-lived server: write server.json (owner-only, config.mjs), remove it on exit. */
export async function runServer({ port = 0, repos = [] } = {}) {
  const desk = createDesk({ repos });
  const info = await desk.start(port);
  writeServerFile(info);
  const url = `http://127.0.0.1:${info.port}/#token=${info.token}`;
  console.log(serverStartLine(info, url, !!process.stdout.isTTY));
  const shutdown = async () => {
    try { const cur = JSON.parse(fs.readFileSync(serverFile(), 'utf8')); if (cur.pid === process.pid) fs.rmSync(serverFile()); } catch { /* gone */ }
    await desk.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { url, info };
}
