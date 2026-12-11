/**
 * Plans: find plan files, parse their `plan-files` block, keep their review sidecars,
 * and work out which files two plans or two lanes both want.
 *
 * Model:  Claude Opus 5.5, 2026-11-21; in-plan marks and `coordinate` by Claude Opus 5.5, 2026-11-26
 * Status: tested on Linux (tests/desk-server.test.mjs, tests/plan-format.test.mjs)
 *
 * A plan is docs/plans/<name>.md inside any worktree of a watched repo. Its machine
 * part is one fenced block, language `plan-files`, holding JSON in format plan-files/1
 * (a flat step list) or plan-files/2 (stages holding steps, each with a summary, a test,
 * and per-file change text and code sketches). A v2 block gets a flat `steps` list after
 * parsing, so review keys (step id, file path) are the same in both formats.
 * Its review is docs/plans/<name>.review.json (format plan-review/1), written here,
 * read by the agent. See docs/PLAN-FORMAT.md for both formats.
 *
 * @interacts  reads plan files and sidecars; writes sidecars (temp file then rename);
 *             runs `git worktree list` and `git status` in watched repos.
 * @deps       node:fs, node:path, node:crypto, node:child_process, ../static/json-lines.js (re-exported as before).
 * @complexity scan O(W * P) for W worktrees (tens) and P plans each (tens); parse O(n) in
 *             a block's characters (tens of KB);
 *             overlap O(F) over F planned files across all open plans (hundreds);
 *             in-plan pairs O(P^2 * F) per parallel stage, P steps (a few to ten).
 *             With a plan cache (createPlanCache) a read is O(W + P) stats, and only changed files are read
 *             and parsed, once per distinct text.
 * @alloc      one parsed plan per file per scan, or per distinct text with a plan cache; the overlap index,
 *             rebuilt each scan.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { jsonLines } from '../static/json-lines.js';

export const PLAN_FORMAT = 'plan-files/1';
export const PLAN_FORMAT_V2 = 'plan-files/2';
const RUN_MODES = new Set(['series', 'parallel']);
export const REVIEW_FORMAT = 'plan-review/1';
const ACTIONS = new Set(['create', 'edit', 'delete', 'rename']);
/** A coordinate entry joins at least two steps; one step has nobody to coordinate with. */
const COORDINATE_MIN_STEPS = 2;
/** File actions that remove the path another step writes: coordination cannot make them safe. */
const DESTRUCTIVE = new Set(['delete', 'rename']);
const PLANS_DIR = path.join('docs', 'plans');
const BLOCK_RE = /^```plan-files[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/m;
const GIT_TIMEOUT_MS = 5000;
/** How many worktrees the async scan reads at once (a big repo can have 60 or more). */
const SCAN_CONCURRENCY = 6;

function git(cwd, args) {
  try {
    // --no-optional-locks: the Desk only reads. Plain `git status` refreshes the index and takes index.lock,
    // which collided with an agent's merge in a shared worktree (2026-11-22). Reads must never lock.
    return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
}

/** The repo identity a path belongs to: the realpath of its git common dir. */
const repoKeyCache = new Map();
export function repoKeyFor(dir) {
  if (repoKeyCache.has(dir)) return repoKeyCache.get(dir);
  const out = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel']);
  let val = null;
  if (out) {
    const [common, top] = out.trim().split('\n');
    try { val = { repo: fs.realpathSync(common), top: fs.realpathSync(top) }; } catch { val = null; }
  }
  repoKeyCache.set(dir, val);
  return val;
}

/** Every worktree of a repo, as absolute paths. */
export function worktrees(repoDir) {
  const out = git(repoDir, ['worktree', 'list', '--porcelain']);
  if (!out) return [];
  return out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length).trim())
    .filter((p) => fs.existsSync(p));
}

/** Paths with uncommitted changes in one worktree, relative to its root. */
export function dirtyFiles(worktree) {
  const out = git(worktree, ['status', '--porcelain', '--untracked-files=all']);
  if (!out) return [];
  return out.split('\n').filter(Boolean).map((l) => {
    const p = l.slice(3);
    return (p.includes(' -> ') ? p.split(' -> ')[1] : p).replace(/^"|"$/g, '');
  });
}

export { jsonLines };

/** A text field may be one string or a list of lines (easier to write inside JSON). Returns the string, or null. */
function text(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join('\n');
  return null;
}
const nonEmpty = (v) => { const t = text(v); return t != null && t.trim() !== ''; };

/**
 * Check one file entry (both formats). v2 also needs "change", and an optional "sketch".
 * @complexity O(1)
 */
function checkFile(f, where, err, v2, seen) {
  if (!f || typeof f.path !== 'string' || !f.path) { err(where, 'a file is missing "path"'); return; }
  if (path.isAbsolute(f.path) || f.path.split(/[\\/]/).includes('..')) err(where, `${f.path}: path must be relative to the repo root`);
  if (!ACTIONS.has(f.action)) err(where, `${f.path}: action must be one of ${[...ACTIONS].join(', ')}`);
  if (f.action === 'rename' && typeof f.to !== 'string') err(where, `${f.path}: a rename needs "to"`);
  if (!v2) return;
  if (seen.has(f.path)) err(where, `${f.path}: listed twice in this step (verdicts are keyed by path)`);
  seen.add(f.path);
  if (!nonEmpty(f.change)) err(where, `${f.path}: missing "change" (what changes in this file, in plain words)`);
  if (f.sketch !== undefined) {
    if (!f.sketch || typeof f.sketch !== 'object' || typeof f.sketch.lang !== 'string' || !nonEmpty(f.sketch.code)) err(where, `${f.path}: "sketch" needs "lang" and "code"`);
  }
}

/**
 * Check a v2 stage's optional `coordinate` list: how two or more parallel steps that write one file
 * agree on when each touches it. Entry: { path, steps: [ids in this stage, 2 or more], via: mailbox, how: text }.
 * Every listed step must name the path, so an entry cannot cover a file nobody writes.
 * A step checkStep rejected (no id, or "files" not a list) is in `checked` as absent: its error is
 * already reported, and reading its files here would throw (P2 MEDIUM-1: an object "files" crashed the scan).
 * @complexity O(C * K * F) for C entries (a few), K steps each (2 to a few), F files per step (tens)
 * @alloc      one Map of the stage's steps per call, dropped on return
 */
function checkCoordinate(st, ptr, where, err, checked) {
  if (!Array.isArray(st.coordinate)) { err({ ptr: `${ptr}/coordinate`, label: where.label }, '"coordinate" must be a list'); return; }
  const inStage = new Map(st.steps.filter((s) => s && typeof s.id === 'string').map((s) => [s.id, s]));
  for (const [k, c] of st.coordinate.entries()) {
    const at = { ptr: `${ptr}/coordinate/${k}`, label: `${where.label} coordinate ${k + 1}` };
    if (!c || typeof c !== 'object' || Array.isArray(c)) { err(at, 'must be an object with path, steps, via and how'); continue; }
    if (typeof c.path !== 'string' || !c.path) err(at, 'missing "path"');
    if (!Array.isArray(c.steps) || c.steps.length < COORDINATE_MIN_STEPS || !c.steps.every((x) => typeof x === 'string')) {
      err(at, `"steps" must list at least ${COORDINATE_MIN_STEPS} step ids`);
    } else {
      for (const id of c.steps) {
        const s = inStage.get(id);
        if (!s) err(at, `"${id}" is not a step in stage ${st.id}`);
        else if (!checked.has(s)) continue;
        else if (typeof c.path === 'string' && !(Array.isArray(s.files) ? s.files : []).some((f) => f && f.path === c.path)) err(at, `step ${id} does not name ${c.path}`);
      }
    }
    if (typeof c.via !== 'string' || !c.via) err(at, 'missing "via" (the mailbox the agents use)');
    if (!nonEmpty(c.how)) err(at, 'missing "how" (who touches the file first, in words)');
  }
}

/** Turn list-of-lines fields into strings so the page gets one shape. */
function normalizeV2(block) {
  if (block.goal !== undefined) block.goal = text(block.goal);
  for (const st of block.stages) {
    st.why = text(st.why);
    if (typeof st.agents === 'string') st.agents = [st.agents];
    if (st.coordinate) st.coordinate = st.coordinate.map((c) => ({ ...c, how: text(c.how) }));
    for (const s of st.steps) {
      s.stage = st.id;
      for (const k of ['summary', 'test']) if (s[k] !== undefined) s[k] = text(s[k]);
      for (const f of s.files || []) {
        if (f.change !== undefined) f.change = text(f.change);
        if (f.sketch) f.sketch = { ...f.sketch, code: text(f.sketch.code) };
      }
    }
  }
  // The review sidecar, overlaps and the mail all read a flat step list, keyed by step id as in v1.
  block.steps = block.stages.flatMap((st) => st.steps);
  return block;
}

/**
 * Parse and validate a plan's block (format plan-files/1 or plan-files/2).
 * Returns { block, sha, errors, line }; every error starts with "line N:" (the line in the plan file).
 * @complexity O(n) in the block's characters plus O(S + F) over steps and files
 * @alloc      the parsed block and the line map
 */
export function parsePlan(text_) {
  const m = BLOCK_RE.exec(text_);
  if (!m) return { block: null, sha: null, errors: ['no plan-files block'] };
  const raw = m[1];
  const line = text_.slice(0, m.index).split('\n').length + 1;
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  let block;
  try { block = JSON.parse(raw); } catch (e) {
    const pos = /position (\d+)/.exec(e.message);
    const at = pos ? line + raw.slice(0, Number(pos[1])).split('\n').length - 1 : line;
    return { block: null, sha, errors: [`line ${at}: the block is not valid JSON: ${e.message}`], line };
  }
  const lines = jsonLines(raw);
  const lineOf = (ptr) => {
    for (let p = ptr; ; p = p.slice(0, p.lastIndexOf('/'))) { if (lines.has(p)) return line + lines.get(p) - 1; if (!p) return line; }
  };
  const errors = [];
  const err = (where, msg) => errors.push(`line ${lineOf(where.ptr)}: ${where.label ? where.label + ': ' : ''}${msg}`);
  const top = { ptr: '', label: '' };
  if (!block || typeof block !== 'object' || Array.isArray(block)) return { block: null, sha, errors: [`line ${line}: the block must be a JSON object`], line };
  const v2 = block.format === PLAN_FORMAT_V2;
  if (block.format !== PLAN_FORMAT && !v2) err({ ptr: '/format', label: '' }, `format must be "${PLAN_FORMAT}" or "${PLAN_FORMAT_V2}"`);
  for (const k of ['plan_id', 'agent', 'mailbox']) if (typeof block[k] !== 'string' || !block[k]) err(top, `missing "${k}"`);
  const ids = new Set();
  // Returns false when the step's shape is too broken to read further (no id, or "files" not a list).
  const checkStep = (s, ptr, v2step) => {
    const where = { ptr, label: '' };
    if (!s || typeof s.id !== 'string') { err(where, `step ${ptr.split('/').pop() * 1 + 1}: missing "id"`); return false; }
    where.label = `step ${s.id}`;
    if (ids.has(s.id)) err(where, 'duplicate id');
    ids.add(s.id);
    if (typeof s.title !== 'string') err(where, 'missing "title"');
    if (v2step) {
      if (!nonEmpty(s.summary)) err(where, 'missing "summary" (what and why, in plain words)');
      if (!nonEmpty(s.test)) err(where, 'missing "test" (how it is proven)');
      for (const k of ['size', 'agent', 'lane']) if (s[k] !== undefined && typeof s[k] !== 'string') err(where, `"${k}" must be text`);
      if (s.depends_on !== undefined && !(Array.isArray(s.depends_on) && s.depends_on.every((x) => typeof x === 'string'))) err(where, '"depends_on" must be a list of step ids');
    }
    if (s.files !== undefined && !Array.isArray(s.files)) { err(where, '"files" must be a list'); return false; }
    const seen = new Set();
    for (const [k, f] of (s.files || []).entries()) checkFile(f, { ptr: `${ptr}/files/${k}`, label: `step ${s.id}` }, err, v2step, seen);
    return true;
  };
  if (v2) {
    if (!nonEmpty(block.goal)) err(top, 'missing "goal"');
    if (block.non_goals !== undefined && !(Array.isArray(block.non_goals) && block.non_goals.every((x) => typeof x === 'string'))) err({ ptr: '/non_goals', label: '' }, '"non_goals" must be a list of text');
    if (block.steps !== undefined) err({ ptr: '/steps', label: '' }, 'in plan-files/2, steps go inside "stages"');
    if (!Array.isArray(block.stages) || !block.stages.length) err(top, '"stages" must be a non-empty list');
    const stageIds = new Set();
    for (const [i, st] of (Array.isArray(block.stages) ? block.stages : []).entries()) {
      const ptr = `/stages/${i}`;
      if (!st || typeof st.id !== 'string') { err({ ptr, label: '' }, `stage ${i + 1}: missing "id"`); continue; }
      const where = { ptr, label: `stage ${st.id}` };
      if (stageIds.has(st.id)) err(where, 'duplicate id');
      stageIds.add(st.id);
      if (typeof st.title !== 'string') err(where, 'missing "title"');
      if (!RUN_MODES.has(st.run)) err(where, `"run" must be one of ${[...RUN_MODES].join(', ')}`);
      if (!nonEmpty(st.why)) err(where, 'missing "why" (why series or parallel)');
      if (st.agents !== undefined && typeof st.agents !== 'string' && !(Array.isArray(st.agents) && st.agents.every((x) => typeof x === 'string'))) err(where, '"agents" must be a list of names');
      if (!Array.isArray(st.steps) || !st.steps.length) { err(where, '"steps" must be a non-empty list'); continue; }
      const checked = new Set();
      for (const [j, s] of st.steps.entries()) if (checkStep(s, `${ptr}/steps/${j}`, true)) checked.add(s);
      if (st.coordinate !== undefined) checkCoordinate(st, ptr, where, err, checked);
    }
    // depends_on must name real steps, once every id is known.
    for (const [i, st] of (Array.isArray(block.stages) ? block.stages : []).entries()) {
      for (const [j, s] of (st && Array.isArray(st.steps) ? st.steps : []).entries()) {
        for (const d of Array.isArray(s && s.depends_on) ? s.depends_on : []) {
          if (d === s.id) err({ ptr: `/stages/${i}/steps/${j}/depends_on`, label: `step ${s.id}` }, 'depends on itself');
          else if (!ids.has(d)) err({ ptr: `/stages/${i}/steps/${j}/depends_on`, label: `step ${s.id}` }, `depends_on names "${d}", which is not a step`);
        }
      }
    }
  } else {
    if (!Array.isArray(block.steps) || !block.steps.length) err(top, '"steps" must be a non-empty list');
    for (const [i, s] of (Array.isArray(block.steps) ? block.steps : []).entries()) checkStep(s, `/steps/${i}`, false);
  }
  if (errors.length) return { block: null, sha, errors, line };
  return { block: v2 ? normalizeV2(block) : block, sha, errors, line };
}

export function sidecarPath(planPath) { return planPath.replace(/\.md$/i, '.review.json'); }

function emptyReview(block, sha) {
  const steps = {};
  for (const s of block.steps) {
    steps[s.id] = { verdict: null, comment: '', files: Object.fromEntries((s.files || []).map((f) => [f.path, { verdict: null, comment: '' }])) };
  }
  return { format: REVIEW_FORMAT, plan_id: block.plan_id, plan_sha256: sha, reviewer: 'local user', round: 1,
    revision: 0, updated_at: null, status: 'in_review', overall_comment: '', steps };
}

/**
 * The review for a plan: the sidecar if it matches the block, a fresh one if there is none,
 * every mark kept when the block changed before the review was sent (returns changed: true),
 * or a new round when the agent changed the block after a review was sent. A new round keeps
 * accepted verdicts whose step id and path still match, resets denied ones to pending, and
 * keeps their old comment as previous_comment so the reviewer sees what was asked.
 */
export function loadReview(planPath, block, sha) {
  let rev = null;
  try { rev = JSON.parse(fs.readFileSync(sidecarPath(planPath), 'utf8')); } catch { /* none yet */ }
  if (!rev || rev.format !== REVIEW_FORMAT) return { review: emptyReview(block, sha), stale: false };
  if (rev.plan_sha256 === sha) return { review: rev, stale: false };
  // Not sent yet: the reviewer is still marking, so nothing he wrote is thrown away. Every verdict and comment
  // moves over where the step id and path still match, and the round stays the same. (A plan rewritten into
  // format v2 keeps its marks this way, because the step ids and paths are the keys and they do not change.)
  if ((rev.status || 'in_review') === 'in_review') return { review: keepAll(rev, emptyReview(block, sha)), stale: false, changed: true };
  const next = emptyReview(block, sha);
  next.round = (rev.round || 1) + 1;
  next.revision = rev.revision || 0;
  next.overall_comment = rev.overall_comment || '';
  for (const [id, st] of Object.entries(next.steps)) {
    const old = rev.steps && rev.steps[id];
    if (!old) continue;
    carry(st, old);
    for (const [p, f] of Object.entries(st.files)) {
      const of = old.files && old.files[p];
      // A file in an accepted step that was not itself denied was accepted with the step.
      if (of) carry(f, of.verdict == null && old.verdict === 'accept' ? { ...of, verdict: 'accept' } : of);
    }
  }
  return { review: next, stale: true };
}

/** Copy every mark from an unsent review onto a fresh one for the changed block. */
function keepAll(rev, next) {
  Object.assign(next, { round: rev.round || 1, revision: rev.revision || 0, updated_at: rev.updated_at || null,
    reviewer: rev.reviewer || next.reviewer, overall_comment: rev.overall_comment || '' });
  const pick = (o) => Object.fromEntries(['verdict', 'comment', 'previous_verdict', 'previous_comment'].filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
  for (const [id, st] of Object.entries(next.steps)) {
    const old = rev.steps && rev.steps[id];
    if (!old) continue;
    Object.assign(st, pick(old));
    for (const [p, f] of Object.entries(st.files)) if (old.files && old.files[p]) Object.assign(f, pick(old.files[p]));
  }
  return next;
}

function carry(target, old) {
  if (old.verdict === 'accept') { target.verdict = 'accept'; target.comment = old.comment || ''; }
  else if (old.verdict === 'deny' || old.comment) { target.previous_comment = old.comment || ''; target.previous_verdict = old.verdict; }
}

/** Write a review if its revision matches the one on disk. Returns { ok, review } or { ok:false, current }. */
export function saveReview(planPath, incoming, expectRevision) {
  const file = sidecarPath(planPath);
  let onDisk = null;
  try { onDisk = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first save */ }
  const current = onDisk ? onDisk.revision || 0 : 0;
  if (onDisk && onDisk.plan_sha256 === incoming.plan_sha256 && current !== expectRevision) return { ok: false, current: onDisk };
  const review = { ...incoming, format: REVIEW_FORMAT, revision: Math.max(current, expectRevision) + 1, updated_at: new Date().toISOString() };
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(review, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return { ok: true, review };
}

/** git without blocking the event loop (resolves null on any error, like git()). */
function gitAsync(cwd, args) {
  return new Promise((resolve) => {
    execFile('git', ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout));
  });
}

function parseDirty(out) {
  if (!out) return [];
  return out.split('\n').filter(Boolean).map((l) => {
    const p = l.slice(3);
    return (p.includes(' -> ') ? p.split(' -> ')[1] : p).replace(/^"|"$/g, '');
  });
}

/**
 * The worktrees of one repo with their branch, from one `git worktree list --porcelain`: [{ path, branch }].
 * branch is the short name, or 'HEAD' when detached (what `git rev-parse --abbrev-ref HEAD` prints). Bare entries
 * and folders that are gone are left out.
 * @complexity one git call; O(n) over its output lines
 * @alloc      the returned list
 */
export function worktreeRecords(repoDir) {
  const out = git(repoDir, ['worktree', 'list', '--porcelain']);
  if (!out) return [];
  const records = [];
  for (const block of out.split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const wt = lines.find((l) => l.startsWith('worktree '));
    if (!wt || lines.includes('bare')) continue;
    const ref = lines.find((l) => l.startsWith('branch '));
    const p = wt.slice('worktree '.length).trim();
    if (fs.existsSync(p)) records.push({ path: p, branch: ref ? ref.slice('branch '.length).trim().replace(/^refs\/heads\//, '') : 'HEAD' });
  }
  return records;
}

/**
 * Every worktree of the watched repos with its branch and no dirty files yet: [{ worktree, repo, branch, dirty: [] }],
 * from one `git worktree list` per repo (snappy S5). The repo key of each worktree is the repo's common dir and the
 * worktree's own root, so it is filled in here instead of one `git rev-parse` per worktree. A worktree in two watched
 * repos' lists is listed once.
 * @interacts  runs `git worktree list` and `git rev-parse` once per watched repo; fills the repo key cache.
 * @complexity O(R) git calls for R watched repos, plus a realpath per worktree
 * @alloc      the lanes list
 */
export function scanLanesFast(repoDirs) {
  const seen = new Set();
  const lanes = [];
  for (const repoDir of repoDirs) {
    const repoKey = repoKeyFor(repoDir);
    if (!repoKey) continue;
    for (const rec of worktreeRecords(repoDir)) {
      let real;
      try { real = fs.realpathSync(rec.path); } catch { continue; }
      if (seen.has(real)) continue;
      seen.add(real);
      if (!repoKeyCache.has(real)) repoKeyCache.set(real, { repo: repoKey.repo, top: real });
      lanes.push({ worktree: real, repo: repoKey.repo, branch: rec.branch, dirty: [] });
    }
  }
  return lanes;
}

/**
 * scanPlans without blocking the server: the lanes come from scanLanesFast, then one `git status` per worktree runs
 * SCAN_CONCURRENCY at a time in child processes, so clicks are answered while a scan of a 318-worktree machine runs.
 * The branch comes from the worktree list, so a scan is one git process per worktree, not two (snappy S5).
 * @complexity O(W) git calls, W = worktrees; plan files read as in readPlans (with the cache, only changed ones)
 */
export async function scanPlansAsync(repoDirs, cache = null) {
  const lanes = scanLanesFast(repoDirs);
  let next = 0;
  async function worker() {
    while (next < lanes.length) {
      const lane = lanes[next++];
      lane.dirty = parseDirty(await gitAsync(lane.worktree, ['status', '--porcelain', '--untracked-files=all']));
    }
  }
  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, lanes.length) }, worker));
  return { plans: readPlans(lanes, cache), lanes };
}

/**
 * One plan entry: docs/plans/<name> in worktree `real` of repo `key`, parsed, with its review.
 * Never throws: a file that cannot be read (a folder named x.md, a dangling link) or a check that throws
 * comes back as an entry with one error and no block, so one bad plan cannot stop a scan (P2 MEDIUM-1).
 * @complexity O(n) in the plan file's characters (tens of KB), as parsePlan
 * @alloc      the entry, its parsed block and review; the caller keeps them
 */
function planEntry(real, key, n, parse = parsePlan) {
  const file = path.join(real, PLANS_DIR, n);
  const entry = { key: `${real}|${n}`, file, worktree: real, repo: key.repo, repoName: path.basename(key.top), name: n };
  try {
    const { block, sha, errors, line } = parse(fs.readFileSync(file, 'utf8'));
    Object.assign(entry, { errors, line });
    if (block) {
      const { review, stale, changed } = loadReview(file, block, sha);
      Object.assign(entry, { block, sha, review, stale, changed: !!changed });
    }
  } catch (e) {
    Object.assign(entry, { errors: [`line 1: cannot read or check this plan: ${e.message}`], line: 1 });
  }
  return entry;
}

/** The .md names in one worktree's docs/plans, sorted, or null when the folder cannot be listed. */
function planNames(real) {
  try { return fs.readdirSync(path.join(real, PLANS_DIR)).filter((n) => n.endsWith('.md')).sort(); } catch { return null; }
}

/**
 * The plans in the given lanes' docs/plans folders, read from disk (files only, no git), so a page always sees an
 * agent's latest plan text even while the git part of the scan is reused. A plan that cannot be read or checked
 * is listed with one error (planEntry); the rest still load.
 * @complexity O(P) file reads, P = plan files
 * @alloc      one entry per plan file, returned
 */
export function readPlans(lanes, cache = null) {
  if (cache) return cache.read(lanes);
  const plans = [];
  for (const lane of lanes) {
    const real = lane.worktree;
    const key = repoKeyFor(real);
    if (!key) continue;
    const names = planNames(real);
    if (!names) continue;
    for (const n of names) plans.push(planEntry(real, key, n));
  }
  return plans;
}

/** A file's stat as one string (mtime, ctime, size, inode), or 'none' when it cannot be stat'ed. */
function statStamp(file) {
  try { const st = fs.statSync(file); return `${st.mtimeMs}|${st.ctimeMs}|${st.size}|${st.ino}`; } catch { return 'none'; }
}

/**
 * A plan cache for readPlans (plan 2026-11-29-desk-state-snappy, S2). Each plan entry is kept with the stat of its
 * file and its review sidecar; a read stats both and reuses the entry when neither moved. A file that moved is read
 * again, and its text is parsed only when no other file had the same text (a Map from text sha1 to the parse), so
 * 48 copies of one plan in 48 lanes parse once. Entries for files not seen in a read are dropped, and so are parses
 * no entry uses. `version` rises whenever the list or any entry changed, so callers can memoize on it.
 * The parsed block is shared by copies with the same text: callers must not change it (none do).
 * `parse` is injectable so a test can count parses.
 * @interacts  stats and reads plan files and sidecars under each lane's docs/plans; no git.
 * @deps       node:fs, node:crypto, parsePlan, loadReview.
 * @complexity a read is O(L + P) stats for L lanes and P plan files, plus O(n) read and hash for each changed
 *             file of n characters, plus one parse per distinct changed text
 * @alloc      one entry per plan file and one parse per distinct text, both for the cache's life
 */
export function createPlanCache({ parse = parsePlan } = {}) {
  const entries = new Map();   // plan file -> { stamp, entry }
  const parses = new Map();    // sha1 of the whole file text -> parse result
  let version = 0;
  let lastKeys = '';
  /** The parse of a text, from the Map when another file had the same text. Returns { result, h }. */
  const parseOnce = (text) => {
    const h = crypto.createHash('sha1').update(text).digest('hex');
    if (!parses.has(h)) parses.set(h, parse(text));
    return { result: parses.get(h), h };
  };
  function read(lanes) {
    const plans = [];
    const seen = new Set();
    let changed = false;
    for (const lane of lanes) {
      const real = lane.worktree;
      const key = repoKeyFor(real);
      if (!key) continue;
      const names = planNames(real);
      if (!names) continue;
      for (const n of names) {
        const file = path.join(real, PLANS_DIR, n);
        seen.add(file);
        const stamp = `${statStamp(file)}#${statStamp(sidecarPath(file))}#${key.repo}`;
        const hit = entries.get(file);
        if (hit && hit.stamp === stamp) { plans.push(hit.entry); continue; }
        let textSha = null;
        const entry = planEntry(real, key, n, (text) => { const { result, h } = parseOnce(text); textSha = h; return result; });
        entries.set(file, { stamp, entry, textSha });
        changed = true;
        plans.push(entry);
      }
    }
    for (const file of entries.keys()) if (!seen.has(file)) { entries.delete(file); changed = true; }
    const keys = plans.map((p) => p.key).join('\n');
    if (keys !== lastKeys) { lastKeys = keys; changed = true; }
    if (changed) {
      version++;
      const used = new Set([...entries.values()].map((e) => e.textSha));
      for (const h of parses.keys()) if (!used.has(h)) parses.delete(h);
    }
    return plans;
  }
  return { read, get version() { return version; }, get size() { return entries.size; }, get parses() { return parses.size; } };
}

/**
 * One plan of one lane, read from disk now (a review route that must see its own last write reads only this).
 * `name` must be a bare .md file name in the lane's docs/plans; anything else, or a lane outside a git repo, is null.
 * A plan that cannot be read or checked comes back with one error and no block, as in readPlans.
 * @complexity O(n) in the plan file's characters, one sidecar read
 * @alloc      the entry, returned
 */
export function readPlan(lane, name) {
  if (typeof name !== 'string' || !name.endsWith('.md') || name.includes('/') || name.includes('\\')) return null;
  const key = repoKeyFor(lane.worktree);
  if (!key) return null;
  return planEntry(lane.worktree, key, name);
}

/** Every plan in every worktree of the watched repos. */
export function scanPlans(repoDirs) {
  const plans = [];
  const seenWt = new Set();
  const lanes = [];
  for (const repoDir of repoDirs) {
    for (const wt of worktrees(repoDir)) {
      const real = fs.realpathSync(wt);
      if (seenWt.has(real)) continue;
      seenWt.add(real);
      const key = repoKeyFor(real);
      if (!key) continue;
      lanes.push({ worktree: real, repo: key.repo, branch: (git(real, ['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim(), dirty: dirtyFiles(real) });
      const names = planNames(real);
      if (!names) continue;
      for (const n of names) plans.push(planEntry(real, key, n));
    }
  }
  return { plans, lanes };
}

/** Who builds a step. A step with no agent or lane is its own agent, so it never counts as running after another. */
function agentOf(s) { return s.agent || s.lane || `step ${s.id}`; }

/**
 * In-plan marks for one v2 block (the owner, 2026-11-26): two steps that can run at once and write the same file.
 * "Can run at once": same stage, the stage runs parallel, neither reaches the other through depends_on,
 * and different agents. Such a pair is INT-OVERLAP when a `coordinate` entry of that stage names the path
 * and both steps, unless either step deletes or renames it; otherwise INT-CONFLICT.
 * Returns { "<step>|<path>": [{ kind: 'overlap'|'conflict', step, agent, via, how, reason }] }.
 * @complexity O(S * D) to walk depends_on for S steps (tens) and D edges (tens), then
 *             O(P^2 * F) per parallel stage for P steps (a few to ten) and F files per step (tens)
 * @alloc      the result object and one reach Set per step, dropped with the result
 */
export function inPlanMarks(block) {
  const out = {};
  if (!block || !Array.isArray(block.stages)) return out;
  const byId = new Map(block.steps.map((s) => [s.id, s]));
  const reach = new Map();
  const reachOf = (id) => {
    if (reach.has(id)) return reach.get(id);
    const seen = new Set();
    reach.set(id, seen);
    const todo = [...((byId.get(id) || {}).depends_on || [])];
    while (todo.length) {
      const d = todo.pop();
      if (seen.has(d)) continue;
      seen.add(d);
      todo.push(...((byId.get(d) || {}).depends_on || []));
    }
    return seen;
  };
  const add = (s, f, other, entry) => {
    const k = `${s.id}|${f.path}`;
    (out[k] || (out[k] = [])).push({ step: other.id, agent: agentOf(other), ...entry });
  };
  for (const st of block.stages) {
    if (st.run !== 'parallel') continue;
    const coord = st.coordinate || [];
    for (let i = 0; i < st.steps.length; i++) {
      for (let j = i + 1; j < st.steps.length; j++) {
        const a = st.steps[i], b = st.steps[j];
        if (agentOf(a) === agentOf(b) || reachOf(a.id).has(b.id) || reachOf(b.id).has(a.id)) continue;
        const bFiles = new Map((b.files || []).map((f) => [f.path, f]));
        for (const fa of a.files || []) {
          const fb = bFiles.get(fa.path);
          if (!fb) continue;
          const c = coord.find((x) => x.path === fa.path && x.steps.includes(a.id) && x.steps.includes(b.id));
          const destructive = DESTRUCTIVE.has(fa.action) || DESTRUCTIVE.has(fb.action);
          const entry = c && !destructive ? { kind: 'overlap', via: c.via, how: c.how, reason: 'coordinated' }
            : { kind: 'conflict', via: c ? c.via : null, how: c ? c.how : null, reason: c ? 'destructive' : 'uncoordinated' };
          add(a, fa, b, entry);
          add(b, fb, a, entry);
        }
      }
    }
  }
  return out;
}

/** The items of list with a distinct keyOf(item), first one kept, order kept. O(n), one Set. */
function uniqueBy(list, keyOf) {
  const seen = new Set();
  return list.filter((x) => { const k = keyOf(x); if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * Marks for every planned file, keyed "<step>|<path>", each { overlap, conflict, inplan }.
 * overlap (EX-OVERLAP on the page): another open plan names the same file of the same repo. Another plan means
 * another plan_id: the same plan committed into many lane worktrees of one repo is one plan, never an overlap with
 * itself, and each { plan_id, step, agent } is listed once however many copies name it (2026-11-29: 48 copies of
 * one plan made 5.2 MB of marks per plan and a 274 MB /api/state). shared lists a file only when two plan_ids
 * name it, each { plan_id, step } once.
 * conflict (EX-CONFLICT): the file is dirty in another worktree of that repo, or another agent
 * edited it within editingNowMs.
 * inplan (INT-OVERLAP or INT-CONFLICT): inPlanMarks, two steps of this plan that can run at once.
 * Three indexes keep it linear (snappy S3): planned files keep only distinct { plan_id, step, agent } entries,
 * dirty paths map "<repo>|<path>" to the lanes holding them, recent edits map "<repo>|<path>" to their events.
 * inPlanMarks runs once per block object (copies with one text share a block, createPlanCache).
 * @complexity O(F * u + D + A) for F planned file refs (about 28,000 with 48 copies), u distinct plan steps
 *             naming one file (a few), D dirty paths over all lanes (thousands), A activity events (at most
 *             CONFIG.activityKeep); was O(F * L) over L lanes
 * @alloc      the marks object, the shared list, the three indexes and one inPlanMarks per block, rebuilt per
 *             call (memoize with createOverlapMemo)
 */
export function overlaps(plans, lanes, activity, editingNowMs, now = Date.now()) {
  const open = plans.filter((p) => p.block && p.review && p.review.status !== 'done');
  const byFile = new Map();
  for (const p of open) {
    for (const s of p.block.steps) {
      for (const f of s.files || []) {
        const k = `${p.repo}|${f.path}`;
        if (!byFile.has(k)) byFile.set(k, { list: [], seen: new Set(), planIds: new Set() });
        const b = byFile.get(k);
        b.planIds.add(p.block.plan_id);
        const u = `${p.block.plan_id}|${s.id}|${p.block.agent}`;
        if (b.seen.has(u)) continue;
        b.seen.add(u);
        b.list.push({ plan: p.key, plan_id: p.block.plan_id, step: s.id, agent: p.block.agent, worktree: p.worktree });
      }
    }
  }
  const dirtyBy = new Map();
  for (const l of lanes) {
    for (const d of new Set(l.dirty)) {
      const k = `${l.repo}|${d}`;
      if (!dirtyBy.has(k)) dirtyBy.set(k, []);
      dirtyBy.get(k).push(l);
    }
  }
  const editsBy = new Map();
  for (const e of activity) {
    if (!(now - e.t < editingNowMs)) continue;
    const k = `${e.repo}|${e.rel}`;
    if (!editsBy.has(k)) editsBy.set(k, []);
    editsBy.get(k).push(e);
  }
  const marks = {};
  const inplanBy = new Map();   // block -> inPlanMarks; copies with one text share a block
  for (const p of open) {
    const m = {};
    if (!inplanBy.has(p.block)) inplanBy.set(p.block, inPlanMarks(p.block));
    const inplan = inplanBy.get(p.block);
    for (const s of p.block.steps) {
      for (const f of s.files || []) {
        const k = `${p.repo}|${f.path}`;
        const overlap = byFile.get(k).list.filter((o) => o.plan_id !== p.block.plan_id).map((o) => ({ plan_id: o.plan_id, step: o.step, agent: o.agent }));
        const conflict = [];
        for (const l of dirtyBy.get(k) || []) {
          if (l.worktree !== p.worktree) conflict.push({ kind: 'dirty', worktree: l.worktree, branch: l.branch });
        }
        for (const e of editsBy.get(k) || []) {
          if (e.agent !== p.block.agent && !conflict.some((c) => c.kind === 'editing' && c.agent === e.agent)) conflict.push({ kind: 'editing', agent: e.agent, at: e.t });
        }
        const own = inplan[`${s.id}|${f.path}`] || [];
        if (overlap.length || conflict.length || own.length) m[`${s.id}|${f.path}`] = { overlap, conflict, inplan: own };
      }
    }
    marks[p.key] = m;
  }
  const shared = [...byFile.entries()].filter(([, b]) => b.planIds.size > 1)
    .map(([k, b]) => ({ file: k.split('|').slice(1).join('|'), repo: k.split('|')[0], plans: uniqueBy(b.list, (o) => `${o.plan_id}|${o.step}`) }));
  return { marks, shared };
}

/**
 * overlaps(), computed again only when an input changed (snappy S3): the plans version (createPlanCache), the lanes
 * list itself (one array per git scan), the activity count, or editingNowMs; or when the first EDITING NOW mark in the
 * last result would expire. `version` rises on each recompute, for the state's ETag (S4).
 * @interacts  none; calls `compute` (overlaps).
 * @deps       overlaps.
 * @complexity O(1) on a hit; overlaps() on a miss, plus O(A) to find the next expiry
 * @alloc      the last result, kept until the next miss
 */
export function createOverlapMemo(compute = overlaps) {
  let last = null;
  let version = 0;
  function get({ plans, plansVersion, lanes, activity, activityVersion, editingNowMs, now = Date.now() }) {
    if (last && last.plansVersion === plansVersion && last.lanes === lanes && last.activityVersion === activityVersion
      && last.editingNowMs === editingNowMs && now < last.validUntil) return last.result;
    const result = compute(plans, lanes, activity, editingNowMs, now);
    let validUntil = Infinity;
    for (const e of activity) if (now - e.t < editingNowMs) validUntil = Math.min(validUntil, e.t + editingNowMs);
    last = { plansVersion, lanes, activityVersion, editingNowMs, validUntil, result };
    version++;
    return result;
  }
  return { get, get version() { return version; } };
}

/**
 * The plan list the page gets: copies of one plan (same repo, plan_id, text sha and review status) collapse into one
 * entry, the one with the highest review revision (then the first worktree path), carrying `copies`, the other
 * copies' { key, worktree }, sorted by worktree. Plans that differ in text or review status, and plans with no
 * block, stay separate. Only the payload collapses: every copy keeps its own key, sidecar and review routes.
 * @complexity O(P log P) over P plan entries (a sort per group)
 * @alloc      one group map and the returned list; entries are shallow copies
 */
export function collapseCopies(plans) {
  const groups = new Map();
  const out = [];
  for (const p of plans) {
    if (!p.block) { out.push({ ...p, copies: [] }); continue; }
    const k = JSON.stringify([p.repo, p.block.plan_id, p.sha, p.review ? p.review.status : null]);
    if (!groups.has(k)) { groups.set(k, []); out.push(k); }
    groups.get(k).push(p);
  }
  const rev = (p) => (p.review && p.review.revision) || 0;
  return out.map((x) => {
    if (typeof x !== 'string') return x;
    const g = groups.get(x).slice().sort((a, b) => rev(b) - rev(a) || a.worktree.localeCompare(b.worktree));
    const copies = g.slice(1).map((c) => ({ key: c.key, worktree: c.worktree })).sort((a, b) => a.worktree.localeCompare(b.worktree));
    return { ...g[0], copies };
  });
}
