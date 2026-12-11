/**
 * The human review ledger: which files a person has reviewed, kept in the repo itself at
 * `.djinn/reviews.jsonl` and committed with the code, so the whole team sees one record and
 * git keeps its history (plan 2026-11-22-team-audit, open call 1).
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: blind reviewed once (Opus, 2026-11-22), findings fixed; tested by tests/reviews.test.mjs on Linux
 *
 * One line per file per mark: { v, op: reviewed | unreviewed, path, blob, name, email, t,
 * batch, note }. `blob` is the git blob hash of the content the person reviewed (or, on an
 * `unreviewed` line, the version being undone). Lines are only ever appended. The folder
 * carries a .gitattributes with merge=union, so two branches that both mark merge cleanly;
 * lines are read in time order. A symlinked ledger is refused.
 *
 * A file's state, from its current blob (the index hash from `git ls-files -s`, or a fresh
 * `git hash-object` for a file edited in the working tree):
 *   HUMAN REVIEWED        the current content is content a person marked reviewed, under this
 *                         path or under a path that no longer exists (a rename or move)
 *   CHANGED SINCE REVIEW  reviewed once, edited since: an agent editing a reviewed file flips
 *                         it back on its own, so the record never goes stale silently
 *   NOT REVIEWED          never marked
 * The `Status:` line an agent wrote in the file's first lines is returned as `claim`, shown
 * beside the state as the agent's claim, never as the answer.
 *
 * @interacts  runs git in the repo (ls-files, status, hash-object, config, rev-parse); reads and
 *             appends <repo>/.djinn/reviews.jsonl; reads the first CLAIM_BYTES of each file when
 *             asked. reviewCommand backs `djinn-desk reviewed` and `djinn-desk review-status`.
 * @deps       node:child_process, node:crypto, node:fs, node:path.
 * @complexity reviewStates O(F + E), F tracked files, E ledger lines (5,645 files and a few
 *             thousand lines on the largest repo we have), plus one hash-object call for the
 *             files edited in the working tree; claims add F small reads.
 * @alloc      per call: the path to blob map, the parsed ledger and the result rows. Nothing
 *             retained between calls.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const REVIEW = {
  version: 1,
  claimBytes: 2048,                     // how much of a file's head is searched for its Status: line
  gitMaxBuffer: 256 * 1024 * 1024,      // ls-files on a repo of 100k files is about 10 MB
};

/** Words and shapes for the page; color only reinforces them. */
export const REVIEW_STATES = {
  reviewed: { word: 'HUMAN REVIEWED', shape: '✓' },
  changed: { word: 'CHANGED SINCE REVIEW', shape: '↻' },
  not_reviewed: { word: 'NOT REVIEWED', shape: '○' },
};

const LEDGER_DIR = '.djinn/';            // the ledger folder is never itself reviewed
const CLAIM_RE = /^[\s>*#/-]*Status:\s*(.+?)\s*$/m;
const MODE_SUBMODULE = '160000';
const MODE_SYMLINK = '120000';
const CONFLICT = 'conflict';           // stands in for the blob of a file in a merge conflict: it never matches a review
const LEDGER_ATTRIBUTES = 'reviews.jsonl merge=union\n';  // two branches that both mark merge without a conflict

function git(top, args, input) {
  return execFileSync('git', ['--no-optional-locks', '-C', top, ...args], { encoding: 'utf8', input, maxBuffer: REVIEW.gitMaxBuffer, windowsHide: true });
}

/** The ledger file of a repo's working tree. */
export function ledgerFile(top) { return path.join(top, '.djinn', 'reviews.jsonl'); }

/** Git's blob hash of some bytes (what `git hash-object` gives for content with no filters). */
function blobHash(buf) { return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex'); }

/**
 * Every tracked file's current blob hash, by repo-relative path. Working tree edits are hashed fresh (through git,
 * so line ending filters apply; a symlink by its target text, as git stores it). A file in a merge conflict gets
 * CONFLICT, which matches no review. Deletions, submodules and the ledger folder are left out.
 */
export function currentBlobs(top) {
  const blobs = new Map();
  const modes = new Map();
  for (const rec of git(top, ['ls-files', '-s', '-z']).split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0 || rec.startsWith(LEDGER_DIR, tab + 1)) continue;
    const [mode, blob, stage] = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    if (mode === MODE_SUBMODULE) continue;
    modes.set(p, mode);
    blobs.set(p, stage === '0' ? blob : CONFLICT);
  }
  const edited = [];
  const st = git(top, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=all']).split('\0');
  for (let i = 0; i < st.length; i++) {
    const rec = st[i];
    if (rec.length < 4) continue;
    const y = rec[1];
    const p = rec.slice(3);
    if (rec[0] === 'R' || rec[0] === 'C') i++; // the next record is the old path
    if (!blobs.has(p) || blobs.get(p) === CONFLICT) continue;
    if (y === 'D') blobs.delete(p);
    else if (y === 'M' || y === 'T') edited.push(p);
  }
  const viaGit = edited.filter((p) => modes.get(p) !== MODE_SYMLINK && !p.includes('\n'));
  let hashed = [];
  try { if (viaGit.length) hashed = git(top, ['hash-object', '--stdin-paths'], viaGit.join('\n') + '\n').trim().split('\n'); } catch { hashed = []; }
  viaGit.forEach((p, i) => { if (hashed[i]) blobs.set(p, hashed[i]); });
  for (const p of edited) {
    if (viaGit.includes(p) && hashed.length) continue;
    try {
      const abs = path.join(top, p);
      blobs.set(p, blobHash(fs.lstatSync(abs).isSymbolicLink() ? Buffer.from(fs.readlinkSync(abs)) : fs.readFileSync(abs)));
    } catch { blobs.delete(p); }
  }
  return blobs;
}

/** Blob hashes of a commit's tracked files, by path (submodules and the ledger folder left out). */
function commitBlobs(top, rev) {
  const blobs = new Map();
  for (const rec of git(top, ['ls-tree', '-r', '-z', rev]).split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0 || rec.startsWith(LEDGER_DIR, tab + 1)) continue;
    const [mode, type, blob] = rec.slice(0, tab).split(' ');
    if (mode === MODE_SUBMODULE || type !== 'blob') continue;
    blobs.set(rec.slice(tab + 1), blob);
  }
  return blobs;
}

/** The ledger's lines in time order (stable, so a union merge of two branches reads right); a torn line is skipped. */
export function readLedger(top) {
  let raw = '';
  try { raw = fs.readFileSync(ledgerFile(top), 'utf8'); } catch { return []; }
  const out = [];
  for (const l of raw.split('\n')) {
    if (!l) continue;
    try { const e = JSON.parse(l); if (e && e.path && (e.op === 'reviewed' || e.op === 'unreviewed')) out.push(e); } catch { /* torn */ }
  }
  return out.map((e, i) => [e, i]).sort((a, b) => (a[0].t < b[0].t ? -1 : a[0].t > b[0].t ? 1 : a[1] - b[1])).map(([e]) => e);
}

function claimOf(top, rel) {
  let fd;
  try {
    fd = fs.openSync(path.join(top, rel), 'r');
    const buf = Buffer.alloc(REVIEW.claimBytes);
    const n = fs.readSync(fd, buf, 0, REVIEW.claimBytes, 0);
    const m = CLAIM_RE.exec(buf.toString('utf8', 0, n));
    return m ? m[1] : null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/**
 * Every tracked file with its state: { top, files: [{ path, blob, state, by, at, batch, note, reviewedAs, claim }],
 * counts }. opts.claims reads each file's Status: line (costs one small read per file).
 * An `unreviewed` line undoes one version (its blob) of its path, and that version under any path that is gone
 * (so an undo after a rename works); an old line with no blob undoes every version of the path.
 */
export function reviewStates(top, { claims = false } = {}) {
  const blobs = currentBlobs(top);
  const perPath = new Map();   // path -> Map(blob -> ledger entry)
  for (const e of readLedger(top)) {
    if (e.op === 'reviewed') {
      if (!perPath.has(e.path)) perPath.set(e.path, new Map());
      perPath.get(e.path).set(e.blob, e);
    } else if (!e.blob) perPath.delete(e.path);
    else {
      if (perPath.has(e.path)) perPath.get(e.path).delete(e.blob);
      for (const [p, m] of perPath) if (!blobs.has(p)) m.delete(e.blob);
    }
  }
  // Content reviewed under a path that is gone: a rename or move keeps its review.
  const goneByBlob = new Map();
  for (const [p, m] of perPath) if (!blobs.has(p)) for (const [b, e] of m) goneByBlob.set(b, e);
  const files = [];
  const counts = { reviewed: 0, changed: 0, not_reviewed: 0 };
  for (const p of [...blobs.keys()].sort()) {
    const blob = blobs.get(p);
    const mine = perPath.get(p);
    let state = 'not_reviewed', hit = null, reviewedAs = null;
    if (mine && mine.has(blob)) { state = 'reviewed'; hit = mine.get(blob); }
    else if (mine && mine.size) { state = 'changed'; hit = [...mine.values()].pop(); }
    else if (goneByBlob.has(blob)) { state = 'reviewed'; hit = goneByBlob.get(blob); reviewedAs = hit.path; }
    counts[state]++;
    files.push({ path: p, blob, state, by: hit ? hit.name : null, at: hit ? hit.t : null, batch: hit ? hit.batch : null, note: hit ? hit.note || null : null,
      reviewedAs, claim: claims ? claimOf(top, p) : null });
  }
  return { top, files, counts };
}

/**
 * Targets (files or folders, relative to the repo; '.' or anything that resolves to the root is everything) to
 * tracked paths. Returns { paths, skipped, whole } where whole says a target meant the whole repo.
 */
function expand(top, blobs, targets) {
  const paths = new Set();
  const skipped = [];
  const all = [...blobs.keys()];
  let whole = false;
  for (const t of targets) {
    const rel = path.relative(top, path.resolve(top, String(t))).split(path.sep).join('/');
    if (rel.startsWith('..') || path.isAbsolute(rel)) { skipped.push(String(t)); continue; }
    if (rel === '') whole = true;
    const hits = rel === '' ? all : blobs.has(rel) ? [rel] : all.filter((p) => p.startsWith(`${rel}/`));
    if (!hits.length) { skipped.push(String(t)); continue; }
    for (const p of hits) paths.add(p);
  }
  return { paths: [...paths].sort(), skipped, whole };
}

function identity(top) {
  const get = (k) => { try { return git(top, ['config', k]).trim() || null; } catch { return null; } };
  return { name: get('user.name'), email: get('user.email') };
}

/** Refuse a ledger folder or file that is a symlink: a repo could point it anywhere on the machine. */
function safeLedger(top) {
  const dir = path.dirname(ledgerFile(top));
  for (const p of [dir, ledgerFile(top), path.join(dir, '.gitattributes')]) {
    try { if (fs.lstatSync(p).isSymbolicLink()) return `${path.relative(top, p)} is a symlink; refusing to write through it`; } catch { /* not there yet */ }
  }
  fs.mkdirSync(dir, { recursive: true });
  const attrs = path.join(dir, '.gitattributes');
  if (!fs.existsSync(attrs)) fs.writeFileSync(attrs, LEDGER_ATTRIBUTES, { flag: 'wx' });
  return null;
}

function appendLines(top, lines) {
  const fd = fs.openSync(ledgerFile(top), fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0));
  try { fs.writeSync(fd, lines.join('\n') + '\n'); } finally { fs.closeSync(fd); }
}

/**
 * Mark files or folders reviewed. Which content is recorded:
 *   opts.head    the commit the person was shown (folder and everything marks from the page): blobs from that commit;
 *                refused with `moved` if HEAD is no longer that commit. Files not in the commit are skipped.
 *   opts.expect  { path: blob } the content the person was shown (a single file from the page): a path whose
 *                content differs now is skipped, not marked.
 *   neither      the current content (the command line: the person is looking at the files on disk).
 * Marking the whole repo needs a note. `now` is the ISO time, passed in. The git user is the reviewer.
 * Returns { marked, skipped, paths } or { error, status }.
 */
export function markReviewed(top, targets, { note = null, batch = null, now, head = null, expect = null }) {
  let blobs;
  if (head) {
    let cur = null;
    try { cur = git(top, ['rev-parse', 'HEAD']).trim(); } catch { /* no commit */ }
    if (cur !== head) return { error: 'the branch moved since the page was drawn; reload and look again', status: 409 };
    blobs = commitBlobs(top, head);
  } else blobs = currentBlobs(top);
  const { paths, skipped, whole } = expand(top, blobs, targets);
  if (whole && !(note || '').trim()) return { error: 'marking the whole repo needs a note: what was read, and when', status: 400 };
  const keep = [];
  for (const p of paths) {
    if (expect && expect[p] && expect[p] !== blobs.get(p)) skipped.push(`${p} (changed since it was shown)`);
    else if (blobs.get(p) === CONFLICT) skipped.push(`${p} (in a merge conflict)`);
    else keep.push(p);
  }
  if (keep.length) {
    const bad = safeLedger(top);
    if (bad) return { error: bad, status: 400 };
    const who = identity(top);
    const b = batch || `reviewed-${now}`;
    appendLines(top, keep.map((p) => JSON.stringify({ v: REVIEW.version, op: 'reviewed', path: p, blob: blobs.get(p), ...who, t: now, batch: b, note: note || null })));
  }
  return { marked: keep.length, skipped, paths: keep };
}

/**
 * Undo the review of each path's current version (appends an `unreviewed` line with that blob; nothing is removed).
 * An older version's review stays, so the file reads CHANGED SINCE REVIEW rather than NOT REVIEWED.
 */
export function markUnreviewed(top, targets, { note = null, batch = null, now }) {
  const blobs = currentBlobs(top);
  const { paths, skipped } = expand(top, blobs, targets);
  if (paths.length) {
    const bad = safeLedger(top);
    if (bad) return { error: bad, status: 400 };
    const who = identity(top);
    const b = batch || `unreviewed-${now}`;
    appendLines(top, paths.map((p) => JSON.stringify({ v: REVIEW.version, op: 'unreviewed', path: p, blob: blobs.get(p), ...who, t: now, batch: b, note: note || null })));
  }
  return { marked: paths.length, skipped, paths };
}

/* ---------- the command line: djinn-desk reviewed | review-status ---------- */

const PERCENT = 100;
const STATUS_LIST_MAX = 50;   // changed files listed by review-status before "and N more"
const REVIEWED_USAGE = 'usage: djinn-desk reviewed <path>... [--note TEXT]   (a folder marks every tracked file under it; "." needs --note)';

function topOf(cwd) {
  try { return git(cwd, ['rev-parse', '--show-toplevel']).trim(); } catch { return null; }
}

/**
 * Run `djinn-desk reviewed ...` or `djinn-desk review-status [--json]` from `cwd`. Returns { code, out, warn } for the
 * CLI to print. Paths are relative to cwd, as a shell user expects. `now` is the ISO time of the call.
 */
export function reviewCommand(cmd, argv, { cwd, now }) {
  const top = topOf(cwd);
  if (!top) return { code: 1, out: [], warn: ['not inside a git repo'] };
  if (cmd === 'review-status') {
    const r = reviewStates(top);
    if (argv.includes('--json')) return { code: 0, out: [JSON.stringify({ repo: top, counts: r.counts, files: r.files.map(({ path: p, state, by, at }) => ({ path: p, state, by, at })) })], warn: [] };
    const total = r.files.length;
    const pct = total ? Math.round((r.counts.reviewed / total) * PERCENT) : 0;
    const out = [`${path.basename(top)}: ${r.counts.reviewed} ${REVIEW_STATES.reviewed.word}, ${r.counts.changed} ${REVIEW_STATES.changed.word}, ${r.counts.not_reviewed} ${REVIEW_STATES.not_reviewed.word} (${total} files, ${pct}%)`];
    const changed = r.files.filter((f) => f.state === 'changed');
    if (changed.length) {
      out.push(`${REVIEW_STATES.changed.word}:`, ...changed.slice(0, STATUS_LIST_MAX).map((f) => `  ${f.path}`));
      if (changed.length > STATUS_LIST_MAX) out.push(`  and ${changed.length - STATUS_LIST_MAX} more`);
    }
    return { code: 0, out, warn: [] };
  }
  const noteAt = argv.indexOf('--note');
  const note = noteAt >= 0 ? argv[noteAt + 1] || '' : '';
  const targets = argv.filter((a, i) => noteAt < 0 || (i !== noteAt && i !== noteAt + 1));
  if (!targets.length) return { code: 2, out: [], warn: [REVIEWED_USAGE] };
  const rel = targets.map((t) => path.relative(top, path.resolve(cwd, t)).split(path.sep).join('/') || '.');
  const r = markReviewed(top, rel, { note: note || null, now });
  if (r.error) return { code: 2, out: [], warn: [r.error] };
  const warn = r.skipped.length ? [`not tracked here: ${r.skipped.join(', ')}`] : [];
  return { code: r.marked ? 0 : 1, out: r.marked ? [`marked ${r.marked} file(s) reviewed in ${path.basename(top)}; commit .djinn/reviews.jsonl to share it`] : [], warn };
}
