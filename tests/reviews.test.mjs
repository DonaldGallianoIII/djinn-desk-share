/**
 * The human review ledger (desk/server/reviews.mjs) on a temp git repo: the three states,
 * an edit flipping a reviewed file back, a rename keeping its review, an "unreviewed"
 * line undoing a mark, folder marks, the agent's Status header shown as a claim, and speed.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed
 *
 * @interacts  makes temp git repos; writes their .djinn/reviews.jsonl through the module.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path.
 * @complexity one repo of a handful of files, one of 6,000.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-reviews-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const { reviewStates, markReviewed, markUnreviewed, ledgerFile, REVIEW_STATES } = await import('../desk/server/reviews.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const SPEED_FILES = 6000;
const SPEED_BUDGET_MS = 2000;
const NOW = '2026-03-04T10:00:00.000Z';
const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
function makeRepo(name, files) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  g(dir, 'init', '-q', '-b', 'main');
  g(dir, 'config', 'user.name', 'Rita Reviewer');
  g(dir, 'config', 'user.email', 'rita@example.invalid');
  for (const [p, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), body); }
  g(dir, 'add', '.');
  g(dir, 'commit', '-qm', 'init');
  return dir;
}
const stateOf = (states, p) => states.files.find((f) => f.path === p);

const repo = makeRepo('docs-repo', {
  'docs/a.md': '# A\n\nModel: Claude Opus 5.5\nStatus: unreviewed\n\nbody a\n',
  'docs/b.md': '# B\n\nStatus: research, not yet reviewed\n',
  'docs/deep/c.md': 'c\n',
  'src/x.py': 'x = 1\n',
});

test('nothing marked: every tracked file is NOT REVIEWED, and the agent claim is read from the header', () => {
  const s = reviewStates(repo, { claims: true });
  assert.equal(s.files.length, 4);
  assert.ok(s.files.every((f) => f.state === 'not_reviewed'));
  assert.equal(stateOf(s, 'docs/a.md').claim, 'unreviewed');
  assert.equal(stateOf(s, 'docs/b.md').claim, 'research, not yet reviewed');
  assert.equal(stateOf(s, 'src/x.py').claim, null);
  assert.deepEqual(s.counts, { reviewed: 0, changed: 0, not_reviewed: 4 });
});

test('marking a file records its blob and the git identity; the state flips to HUMAN REVIEWED', () => {
  const r = markReviewed(repo, ['docs/a.md'], { note: 'read it', now: NOW, batch: 'b-1' });
  assert.equal(r.marked, 1);
  const line = JSON.parse(fs.readFileSync(ledgerFile(repo), 'utf8').trim());
  assert.deepEqual([line.op, line.path, line.name, line.email, line.batch, line.note, line.t], ['reviewed', 'docs/a.md', 'Rita Reviewer', 'rita@example.invalid', 'b-1', 'read it', NOW]);
  assert.match(line.blob, /^[0-9a-f]{40}$/);
  const s = stateOf(reviewStates(repo), 'docs/a.md');
  assert.equal(s.state, 'reviewed');
  assert.equal(s.by, 'Rita Reviewer');
});

test('an edit flips it to CHANGED SINCE REVIEW, committed or not', () => {
  fs.appendFileSync(path.join(repo, 'docs/a.md'), 'an agent added this\n');
  assert.equal(stateOf(reviewStates(repo), 'docs/a.md').state, 'changed');
  g(repo, 'commit', '-qam', 'edit a');
  assert.equal(stateOf(reviewStates(repo), 'docs/a.md').state, 'changed');
});

test('a folder mark covers the tracked files under it, and only those', () => {
  const r = markReviewed(repo, ['docs/deep'], { now: NOW });
  assert.equal(r.marked, 1);
  const s = reviewStates(repo);
  assert.equal(stateOf(s, 'docs/deep/c.md').state, 'reviewed');
  assert.equal(stateOf(s, 'src/x.py').state, 'not_reviewed');
});

test('a rename keeps the review: the same content was reviewed under the old path', () => {
  g(repo, 'mv', 'docs/deep/c.md', 'docs/c-moved.md');
  g(repo, 'commit', '-qm', 'move c');
  const f = stateOf(reviewStates(repo), 'docs/c-moved.md');
  assert.equal(f.state, 'reviewed');
  assert.equal(f.reviewedAs, 'docs/deep/c.md');
});

test('an unreviewed line undoes a mark; nothing is ever removed from the ledger', () => {
  markReviewed(repo, ['src/x.py'], { now: NOW });
  assert.equal(stateOf(reviewStates(repo), 'src/x.py').state, 'reviewed');
  const before = fs.readFileSync(ledgerFile(repo), 'utf8').trim().split('\n').length;
  markUnreviewed(repo, ['src/x.py'], { now: NOW, note: 'marked by mistake' });
  assert.equal(stateOf(reviewStates(repo), 'src/x.py').state, 'not_reviewed');
  assert.equal(fs.readFileSync(ledgerFile(repo), 'utf8').trim().split('\n').length, before + 1);
});

test('the committed ledger is never listed as a file to review', () => {
  g(repo, 'add', '.djinn/reviews.jsonl');
  g(repo, 'commit', '-qm', 'review ledger');
  assert.equal(stateOf(reviewStates(repo), '.djinn/reviews.jsonl'), undefined);
  markReviewed(repo, ['src/x.py'], { now: NOW });
  assert.equal(stateOf(reviewStates(repo), '.djinn/reviews.jsonl'), undefined, 'not even once it is edited in the working tree');
  markUnreviewed(repo, ['src/x.py'], { now: NOW });
});

test('a path outside the repo or not tracked is refused, not marked', () => {
  const r = markReviewed(repo, ['../escape.md', 'no/such/file.md'], { now: NOW });
  assert.equal(r.marked, 0);
  assert.deepEqual(r.skipped.sort(), ['../escape.md', 'no/such/file.md']);
});

test('every state has a word and a distinct shape', () => {
  assert.deepEqual(Object.keys(REVIEW_STATES).sort(), ['changed', 'not_reviewed', 'reviewed']);
  assert.equal(new Set(Object.values(REVIEW_STATES).map((s) => s.shape)).size, 3);
  assert.equal(REVIEW_STATES.reviewed.word, 'HUMAN REVIEWED');
});

test(`${SPEED_FILES} files: marking everything and reading the states take under ${SPEED_BUDGET_MS} ms each`, () => {
  const files = {};
  for (let i = 0; i < SPEED_FILES; i++) files[`d${i % 60}/f${i}.md`] = `# ${i}\nStatus: unreviewed\n`;
  const big = makeRepo('big-repo', files);
  let t0 = performance.now();
  const r = markReviewed(big, ['.'], { now: NOW, batch: 'backlog', note: 'read during the November walks' });
  const markMs = performance.now() - t0;
  assert.equal(r.marked, SPEED_FILES);
  t0 = performance.now();
  const s = reviewStates(big, { claims: true });
  const readMs = performance.now() - t0;
  console.log(`# mark ${Math.round(markMs)} ms, states ${Math.round(readMs)} ms, ledger ${fs.statSync(ledgerFile(big)).size} bytes`);
  assert.equal(s.counts.reviewed, SPEED_FILES);
  assert.ok(markMs < SPEED_BUDGET_MS, `mark ${markMs} ms`);
  assert.ok(readMs < SPEED_BUDGET_MS, `states ${readMs} ms`);
});

/* ---------- S7: djinn-desk reviewed | review-status ---------- */
const CLI = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'desk', 'bin', 'djinn-desk.mjs');
const cli = (cwd, ...argv) => execFileSync(process.execPath, [CLI, ...argv], { cwd, encoding: 'utf8', env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
const cliFull = (cwd, ...argv) => { try { return { code: 0, out: cli(cwd, ...argv), err: '' }; } catch (e) { return { code: e.status, out: e.stdout, err: e.stderr }; } };

test('djinn-desk reviewed marks paths relative to where it runs, with a note; review-status reports coverage', () => {
  const r = makeRepo('cli-repo', { 'notes/a.md': 'a\n', 'notes/b.md': 'b\n', 'top.md': 't\n' });
  const sub = path.join(r, 'notes');
  const m = cliFull(sub, 'reviewed', 'a.md', '--note', 'read on the train');
  assert.equal(m.code, 0, m.err);
  assert.match(m.out, /marked 1 file\(s\) reviewed/);
  const line = JSON.parse(fs.readFileSync(ledgerFile(r), 'utf8').trim());
  assert.deepEqual([line.path, line.note], ['notes/a.md', 'read on the train']);
  const st = cliFull(r, 'review-status');
  assert.equal(st.code, 0);
  assert.match(st.out, /1 HUMAN REVIEWED, 0 CHANGED SINCE REVIEW, 2 NOT REVIEWED \(3 files, 33%\)/);
  const js = JSON.parse(cli(r, 'review-status', '--json'));
  assert.deepEqual(js.counts, { reviewed: 1, changed: 0, not_reviewed: 2 });
  assert.equal(js.files.find((f) => f.path === 'notes/a.md').state, 'reviewed');
  fs.appendFileSync(path.join(r, 'notes/a.md'), 'edit\n');
  assert.match(cli(r, 'review-status'), /CHANGED SINCE REVIEW:\n  notes\/a\.md/);
});

test('reviewed with nothing to mark, or outside a git repo, says so and exits 1; no paths prints usage', () => {
  const r = makeRepo('cli-repo-2', { 'x.md': 'x\n' });
  const miss = cliFull(r, 'reviewed', 'nope.md');
  assert.equal(miss.code, 1);
  assert.match(miss.err, /not tracked here: nope\.md/);
  const outside = fs.mkdtempSync(path.join(tmp, 'plain-'));
  assert.equal(cliFull(outside, 'review-status').code, 1);
  const usage = cliFull(r, 'reviewed');
  assert.equal(usage.code, 2);
  assert.match(usage.err, /usage: djinn-desk reviewed/);
  assert.equal(cliFull(r, 'reviewed', '.').code, 2, 'everything needs --note, as on the page');
});

/* ---------- cases from the blind review ---------- */
const head = (r) => g(r, 'rev-parse', 'HEAD').trim();

test('a mark at the commit shown records that commit, not working tree edits or staged files; a moved branch is refused', () => {
  const r = makeRepo('at-head', { 'f.js': 'v1\n' });
  const shown = head(r);
  fs.writeFileSync(path.join(r, 'f.js'), 'edited, unread\n');
  fs.writeFileSync(path.join(r, 'new.js'), 'staged, unread\n');
  g(r, 'add', 'new.js');
  const m = markReviewed(r, ['.'], { now: NOW, note: 'walk', head: shown });
  assert.equal(m.marked, 1);
  const s = reviewStates(r);
  assert.equal(stateOf(s, 'f.js').state, 'changed');
  assert.equal(stateOf(s, 'new.js').state, 'not_reviewed');
  g(r, 'commit', '-qm', 'more');
  assert.equal(markReviewed(r, ['.'], { now: NOW, note: 'walk', head: shown }).status, 409);
});

test('a single file mark is skipped when the file changed after it was shown', () => {
  const r = makeRepo('expect', { 'f.js': 'v1\n' });
  const shownBlob = stateOf(reviewStates(r), 'f.js').blob;
  fs.writeFileSync(path.join(r, 'f.js'), 'an agent edited it meanwhile\n');
  const m = markReviewed(r, ['f.js'], { now: NOW, expect: { 'f.js': shownBlob } });
  assert.equal(m.marked, 0);
  assert.match(m.skipped[0], /changed since it was shown/);
});

test('a file in a merge conflict is never HUMAN REVIEWED and cannot be marked', () => {
  const r = makeRepo('conflict', { 'f.js': 'base\n' });
  g(r, 'checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(r, 'f.js'), 'side\n');
  g(r, 'commit', '-qam', 'side');
  markReviewed(r, ['f.js'], { now: NOW });
  g(r, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(r, 'f.js'), 'main\n');
  g(r, 'commit', '-qam', 'main');
  try { execFileSync('git', ['-C', r, 'merge', 'side'], { stdio: 'ignore' }); } catch { /* the conflict is the point */ }
  assert.notEqual(stateOf(reviewStates(r), 'f.js').state, 'reviewed');
  assert.match(markReviewed(r, ['f.js'], { now: NOW }).skipped[0], /merge conflict/);
});

test('undo after a rename takes the review away; undo of v2 leaves v1, so the file reads CHANGED', () => {
  const r = makeRepo('undo', { 'old.js': 'same\n', 'v.js': 'v1\n' });
  markReviewed(r, ['old.js', 'v.js'], { now: NOW });
  g(r, 'mv', 'old.js', 'new.js');
  g(r, 'commit', '-qm', 'rename');
  assert.equal(stateOf(reviewStates(r), 'new.js').state, 'reviewed');
  markUnreviewed(r, ['new.js'], { now: '2026-03-04T10:01:00.000Z' });
  assert.equal(stateOf(reviewStates(r), 'new.js').state, 'not_reviewed');
  fs.writeFileSync(path.join(r, 'v.js'), 'v2\n');
  markReviewed(r, ['v.js'], { now: '2026-03-04T10:02:00.000Z' });
  markUnreviewed(r, ['v.js'], { now: '2026-03-04T10:03:00.000Z' });
  assert.equal(stateOf(reviewStates(r), 'v.js').state, 'changed');
});

test('a symlinked ledger is refused, and the file it points at is untouched', () => {
  const r = makeRepo('symlink-ledger', { 'f.js': 'x\n' });
  const victim = path.join(tmp, 'victim.txt');
  fs.writeFileSync(victim, 'precious\n');
  fs.mkdirSync(path.join(r, '.djinn'));
  fs.symlinkSync(victim, ledgerFile(r));
  const m = markReviewed(r, ['f.js'], { now: NOW });
  assert.equal(m.status, 400);
  assert.match(m.error, /symlink/);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'precious\n');
});

test('a dirty submodule and a symlink whose target changed to a missing file do not break the states', () => {
  const sub = makeRepo('sub-src', { 's.txt': 's\n' });
  const r = makeRepo('with-sub', { 'f.js': 'x\n' });
  execFileSync('git', ['-C', r, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub'], { stdio: 'ignore' });
  // The index holds a link to f.js; the working tree's link points at a file that does not exist.
  const linkBlob = execFileSync('git', ['-C', r, 'hash-object', '-w', '--stdin'], { input: 'f.js', encoding: 'utf8' }).trim();
  g(r, 'update-index', '--add', '--cacheinfo', `120000,${linkBlob},ln`);
  fs.symlinkSync('missing.js', path.join(r, 'ln'));
  g(r, 'commit', '-qm', 'sub and link');
  markReviewed(r, ['ln'], { now: NOW, head: head(r) });
  fs.writeFileSync(path.join(r, 'sub', 's.txt'), 'dirty\n');
  const s = reviewStates(r);
  assert.equal(stateOf(s, 'sub'), undefined, 'a submodule is not a file to review');
  assert.equal(stateOf(s, 'ln').state, 'changed', 'the link in the working tree points elsewhere');
});

test('the ledger folder carries merge=union, and lines read in time order whatever order a merge left them in', () => {
  const src = makeRepo('union-src', { 'f.js': 'x\n' });
  markReviewed(src, ['f.js'], { now: '2026-03-04T10:00:00.000Z' });
  assert.match(fs.readFileSync(path.join(src, '.djinn', '.gitattributes'), 'utf8'), /reviews\.jsonl merge=union/);
  const line = JSON.parse(fs.readFileSync(ledgerFile(src), 'utf8').trim());
  const r = makeRepo('union', { 'f.js': 'x\n' });
  fs.mkdirSync(path.join(r, '.djinn'));
  // As if a union merge put the later undo above the earlier mark.
  fs.appendFileSync(ledgerFile(r), [JSON.stringify({ ...line, op: 'unreviewed', t: '2026-03-04T11:00:00.000Z' }), JSON.stringify(line)].join('\n') + '\n');
  assert.equal(stateOf(reviewStates(r), 'f.js').state, 'not_reviewed');
});

test('every spelling of the whole repo needs a note', () => {
  const r = makeRepo('whole', { 'f.js': 'x\n' });
  for (const t of ['.', './', '', 'x/..']) assert.equal(markReviewed(r, [t], { now: NOW }).status, 400, JSON.stringify(t));
});
