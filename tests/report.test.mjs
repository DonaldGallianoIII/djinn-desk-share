/**
 * The team report (S8): schema report/1, totals that match the Work rows, the date range,
 * per-model split, review coverage, publish to team_folder, and the privacy rule: no prompt
 * text, no file contents, no Grep pattern, no task note and no folder path in the JSON or CSV.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed
 *
 * Fixtures: the work log scenario of tests/worklog-join.test.mjs (sess-a holds the prompt
 * FIXTURE-PROMPT-TEXT; sess-r holds file contents FIXTURE-FILE-CONTENT and a Grep for
 * secret-pattern), plus a task note FIXTURE-NOTE-TEXT and a temp git repo with a ledger.
 *
 * @interacts  writes a temp DESK_HOME (config.json, state/worklog.jsonl), a temp team folder and
 *             a temp git repo; reads tests/fixtures/worklog.
 * @deps       node:test, node:assert, node:child_process, node:fs, node:os, node:path, ../desk/server/report.mjs.
 * @complexity a dozen log lines, a dozen calls, one repo of three files.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'tests', 'fixtures', 'worklog');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-report-'));
const home = path.join(tmp, 'home');
const team = path.join(tmp, 'team');
fs.mkdirSync(path.join(home, 'state'), { recursive: true });
fs.mkdirSync(team);
process.env.DJINN_DESK_HOME = home;
const R = await import('../desk/server/report.mjs');
const { buildWork, createCallReader, transcriptsOf, loadRates } = await import('../desk/server/worklog-join.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const MIN = 60000;
const at = (hhmm, day = '2026-03-04') => `${day}T${hhmm}:00.000Z`;
const tr = (s) => path.join(FIX, `${s}.jsonl`);
const who = { agent: 'api-worker', user: 'Test Person', host: 'box', repo: 'billing-api', branch: 'feature-x', cwd: '/work/billing-api' };
const rwho = { ...who, agent: 'docs-worker', repo: 'docs-site', cwd: '/work/docs-site' };
const LOG = [
  { ev: 'session_start', t: at('10:00'), session: 'sess-a', ...who, transcript: tr('sess-a') },
  { ev: 'task_start', t: at('10:05'), session: 'sess-a', task: 'billing/rounding:S1', plan: 'billing/rounding', step: 'S1', note: 'FIXTURE-NOTE-TEXT', ...who },
  { ev: 'task_done', t: at('10:50'), session: 'sess-a', task: 'billing/rounding:S1', note: 'FIXTURE-NOTE-TEXT', ...who },
  { ev: 'task_start', t: at('11:00'), session: 'sess-a', task: 'T4', ...who },
  { ev: 'task_stop', t: at('11:40'), session: 'sess-a', task: 'T4', ...who },
  { ev: 'session_end', t: at('12:00'), session: 'sess-a', reason: 'logout' },
  { ev: 'session_start', t: at('10:00'), session: 'sess-r', ...rwho, transcript: tr('sess-r') },
  { ev: 'task_start', t: at('10:05'), session: 'sess-r', task: 'docs-site:intro', ...rwho },
  { ev: 'task_done', t: at('10:30'), session: 'sess-r', task: 'docs-site:intro', ...rwho },
  { ev: 'task_start', t: at('10:35'), session: 'sess-r', task: 'docs-site:faq', ...rwho },
  { ev: 'task_done', t: at('10:55'), session: 'sess-r', task: 'docs-site:faq', ...rwho },
  { ev: 'session_end', t: at('11:00'), session: 'sess-r' },
  { ev: 'session_start', t: at('19:00', '2026-03-03'), session: 'sess-e', ...who, transcript: path.join(FIX, 'missing.jsonl') },
  { ev: 'session_end', t: at('20:00', '2026-03-03'), session: 'sess-e' },
];
const NOW = Date.parse(at('13:40'));
const logFile = path.join(home, 'state', 'worklog.jsonl');
fs.writeFileSync(logFile, LOG.map((l) => JSON.stringify({ v: 1, ...l })).join('\n') + '\n');
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ team_folder: team }));

// A repo with three files: one reviewed, one reviewed then edited, one never.
const repo = path.join(tmp, 'billing-api');
const g = (...a) => execFileSync('git', ['-c', 'user.name=Rev Iewer', '-c', 'user.email=rev@example.invalid', '-C', repo, ...a], { encoding: 'utf8' });
fs.mkdirSync(repo);
g('init', '-q', '-b', 'main');
for (const f of ['a.py', 'b.py', 'c.py']) fs.writeFileSync(path.join(repo, f), `${f}\n`);
g('add', '.');
g('commit', '-qm', 'init');
const { markReviewed } = await import('../desk/server/reviews.mjs');
markReviewed(repo, ['a.py', 'b.py'], { now: at('09:00') });
fs.writeFileSync(path.join(repo, 'b.py'), 'b.py edited\n');

const reader = createCallReader();
await reader.load(transcriptsOf(LOG));
const rows = buildWork(LOG, { now: NOW, idleGapMs: 15 * MIN, staleMs: 12 * 60 * MIN, rates: loadRates(), calls: reader.get, reads: reader.reads }).rows;
const FROM = Date.parse('2026-03-04T00:00:00.000Z');
const report = R.buildReport({ rows, reviews: R.reviewCoverage([repo]), person: 'Ana Lead', machine: 'box-1', from: FROM, to: NOW + 1, now: NOW });

test('the report carries schema report/1 and passes its own check', () => {
  assert.equal(report.schema, 'report/1');
  assert.equal(R.reportProblem(report), null);
  assert.equal(report.person, 'Ana Lead');
  assert.equal(report.range.from, '2026-03-04T00:00:00.000Z');
  assert.equal(report.range.to, at('13:40'));
  for (const k of ['generatedAt', 'machine', 'idleGapMin', 'charsPerToken', 'totals', 'models', 'rows', 'kinds', 'topFiles', 'reviews']) assert.ok(k in report, k);
});

test('only rows that overlap the range are in, and totals add the rows exactly', () => {
  assert.ok(!report.rows.some((r) => r.id === R.sessionRowId('sess-e')), 'a session that ended the day before is out of range');
  const want = R.rowsInRange(rows, FROM, NOW + 1);
  assert.equal(report.rows.length, want.length);
  const sum = (f) => want.reduce((a, r) => a + f(r), 0);
  assert.equal(report.totals.activeMs, sum((r) => r.activeMs));
  assert.equal(report.totals.wallMs, sum((r) => r.wallMs));
  assert.equal(report.totals.tokens.output, sum((r) => r.tokens.output));
  assert.ok(Math.abs(report.totals.costUsd - sum((r) => r.costUsd)) < 1e-9);
  assert.equal(report.totals.tasks, 4);
  assert.equal(report.totals.tasksDone, 3);
  assert.equal(report.totals.states.parked, 1);
  assert.equal(report.totals.sessions, 2);
  assert.equal(report.totals.unpricedCalls, 1);
});

test('tokens and cost split by model, unpriced counted apart', () => {
  const m = report.models;
  assert.ok(m['claude-opus-5-5'] && m['claude-sonnet-5'] && m['claude-unknown-9'], Object.keys(m).join(','));
  assert.equal(m['claude-unknown-9'].unpricedCalls, 1);
  assert.equal(m['claude-unknown-9'].costUsd, 0);
  const calls = Object.values(m).reduce((a, x) => a + x.calls, 0);
  assert.ok(calls <= report.totals.calls, 'synthetic replies count as calls but carry no model share');
  const out = Object.values(m).reduce((a, x) => a + x.output, 0);
  assert.equal(out, report.totals.tokens.output);
});

test('read tally: per row paths with counts, per kind averages, top files by path', () => {
  const intro = report.rows.find((r) => r.id === 'docs-site:intro');
  assert.equal(intro.taskKind, 'docs-site');
  assert.deepEqual(intro.reads.byPath, [['README.md', 3], ['docs/guide.md', 1]]);
  assert.equal(intro.reads.pathsCut, false);
  const kind = report.kinds.find((k) => k.kind === 'docs-site');
  assert.equal(kind.tasks, 2);
  assert.equal(kind.avgReads, (6 + 3) / 2);
  const top = report.topFiles.find((f) => f.path === 'README.md');
  assert.equal(top.tasks, 2);
  assert.ok(top.reads >= 4);
});

test('review coverage per repo from the ledger and the current content', () => {
  assert.equal(report.reviews.length, 1);
  const c = report.reviews[0];
  assert.equal(c.repo, 'billing-api');
  assert.equal(c.branch, 'main');
  assert.match(c.head, /^[0-9a-f]{40}$/);
  assert.deepEqual([c.files, c.reviewed, c.changed, c.not_reviewed], [3, 1, 1, 1]);
  assert.equal(c.repoId, g('rev-list', '--max-parents=0', 'HEAD').trim(), 'repoId is the first commit');
  const gone = R.reviewCoverage([path.join(tmp, 'no-such-repo')]);
  assert.deepEqual(gone, [{ repo: 'no-such-repo', error: 'watched folder no longer exists' }]);
});

test('a row that started before the range and ran into it is in the report, whole', () => {
  const r = (start, stop) => ({ start, stop });
  const from = Date.parse(at('10:00'));
  const to = Date.parse(at('12:00'));
  const got = R.rowsInRange([r(at('08:00'), at('09:59')), r(at('08:00'), at('10:00')), r(at('08:00'), null), r(at('11:00'), at('11:30')), r(at('12:00'), null)], from, to);
  assert.deepEqual(got.map((x) => `${x.start.slice(11, 16)}-${x.stop ? x.stop.slice(11, 16) : 'open'}`), ['08:00-10:00', '08:00-open', '11:00-11:30']);
});

test('read paths: repo-relative kept; anything absolute, home-relative or climbing out becomes one outside entry', () => {
  for (const p of ['/tmp/claude-1000/-home-someuser-secretproj/abcd/scratchpad/notes.md', '/home/someone/x.md', '/mnt/c/Users/Some Name/doc.txt',
    'C:\\Users\\Some Name\\x', 'C:/Users/x', '\\\\server\\share\\x', '~/notes.md', '../other-repo/a.py']) assert.equal(R.reportPath(p), '<outside the repo>', p);
  assert.equal(R.reportPath('src/a.py'), 'src/a.py');
  assert.equal(R.reportPath('docs\\guide.md'), 'docs/guide.md');
  const row = R.reportRow({ kind: 'task', id: 't', state: 'done', start: at('10:00'), activeMs: 0, wallMs: 0, openMs: 0, calls: 0, tokens: {}, costUsd: 0, unpricedCalls: 0,
    reads: { count: 4, files: 3, repeats: 0, approxTokens: 0, nonText: 0, all: [['/tmp/claude-1000/-home-someuser-p/s/a.md', 2], ['src/a.py', 1], ['/home/someuser/b.md', 1]] } });
  assert.deepEqual(row.reads.byPath, [['<outside the repo>', 3], ['src/a.py', 1]]);
  assert.ok(!JSON.stringify(row).includes('someuser'));
});

test('a session row carries an opaque, stable id, never the session id', () => {
  const s = report.rows.find((r) => r.kind === 'session');
  assert.match(s.id, /^session-[0-9a-f]{16}$/);
  assert.equal(R.sessionRowId('sess-a'), R.sessionRowId('sess-a'));
  assert.notEqual(R.sessionRowId('sess-a'), R.sessionRowId('sess-b'));
});

test('--since takes days or a date; the file name is person, machine, date', () => {
  assert.equal(R.parseSince('7d', NOW), NOW - 7 * 24 * 60 * MIN);
  assert.equal(R.parseSince('2026-03-01', NOW), Date.parse('2026-03-01T00:00:00.000Z'));
  assert.equal(R.parseSince('last week', NOW), null);
  assert.equal(R.parseSince('2026-02-30', NOW), null, 'an impossible day is refused, not rolled into March');
  assert.equal(R.reportFileName('Ana Lead', 'BOX_1.local', NOW), 'ana-lead-box-1-local-2026-03-04.json');
  assert.equal(R.reportFileName('', '', NOW), 'unknown-unknown-2026-03-04.json');
  assert.equal(R.reportFileName('Zoë Ö', 'Χ1', NOW), 'zoë-ö-χ1-2026-03-04.json', 'letters beyond ASCII are kept, not turned into unknown');
});

test('the check refuses what the Team tab must not add up', () => {
  assert.match(R.reportProblem({ ...report, schema: 'report/2' }), /schema/);
  assert.match(R.reportProblem({ ...report, person: '' }), /person/);
  assert.match(R.reportProblem({ ...report, rows: [{ id: 'x', start: 'never' }] }), /start/);
  for (const t of ['-271821-04-20T00:00:00.000Z', '2026', 'Tue, 01 Dec 2026 00:00:00 GMT', '+012026-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z']) {
    assert.match(R.reportProblem({ ...report, rows: [{ ...report.rows[0], start: t }] }), /ISO/, t);
  }
  assert.match(R.reportProblem({ ...report, generatedAt: '2026-11-22' }), /generatedAt/);
  assert.match(R.reportProblem({ ...report, rows: [{ id: 'x', start: at('10:00'), activeMs: 'lots' }] }), /counts/);
  assert.match(R.reportProblem(null), /object/);
});

test('djinn-desk report --publish writes JSON and CSV to team_folder, with no prompt, content, pattern, note or folder', async () => {
  const r = await R.reportCommand(['--since', '2026-03-04', '--publish', '--person', 'Ana Lead'], { now: at('13:40'), log: logFile, repos: [repo] });
  assert.equal(r.code, 0, r.warn.join('\n'));
  const files = fs.readdirSync(team).sort();
  assert.deepEqual(files.map((f) => f.replace(/-[^-]+-2026/, '-M-2026')), ['ana-lead-M-2026-03-04.csv', 'ana-lead-M-2026-03-04.json']);
  const json = fs.readFileSync(path.join(team, files[1]), 'utf8');
  const csv = fs.readFileSync(path.join(team, files[0]), 'utf8');
  assert.equal(R.reportProblem(JSON.parse(json)), null);
  assert.equal(csv.trim().split('\r\n').length - 1, JSON.parse(json).rows.length);
  for (const text of [json, csv]) {
    for (const bad of ['FIXTURE-PROMPT-TEXT', 'FIXTURE-FILE-CONTENT', 'secret-pattern', 'FIXTURE-NOTE-TEXT', '/work/', tmp, os.homedir(), 'sess-a', 'sess-r']) {
      assert.ok(!text.includes(bad), `report holds ${bad}`);
    }
  }
  assert.ok(!files.some((f) => f.includes('.tmp-')), 'no temp file left behind');
});

test('report refuses bad options, a missing team_folder, and --out with --publish', async () => {
  const bad = async (argv) => (await R.reportCommand(argv, { now: at('13:40'), log: logFile, repos: [] })).code;
  assert.equal(await bad(['--since', 'soon']), 2);
  assert.equal(await bad(['--frobnicate']), 2);
  assert.equal(await bad(['--out']), 2);
  assert.equal(await bad(['--publish', '--out', path.join(tmp, 'x.json')]), 2);
  assert.equal(await bad(['--since', '7d', '--since']), 2, 'a repeated flag is refused');
  assert.equal(await bad(['--out', path.join(tmp, 'x.csv')]), 2, '--out must name the .json');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({}));
  const r = await R.reportCommand(['--publish'], { now: at('13:40'), log: logFile, repos: [] });
  assert.equal(r.code, 2);
  assert.match(r.warn[0], /team_folder/);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ team_folder: team }));
  const out = path.join(tmp, 'mine', 'r.json');
  const ok = await R.reportCommand(['--out', out, '--since', '30d', '--person', 'Ana Lead'], { now: at('13:40'), log: logFile, repos: [] });
  assert.equal(ok.code, 0);
  assert.ok(fs.existsSync(out) && fs.existsSync(path.join(tmp, 'mine', 'r.csv')));
});
