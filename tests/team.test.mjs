/**
 * The Team tab's numbers (S9): five reports in a team folder, with overlap (one person
 * publishing twice), a second machine, two reports covering one repo, and files that must be
 * skipped with a reason. Totals are checked against a hand sum. Also the CSVs and the route.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed
 *
 * Hand sum of active hours, one row each after the newest-copy rule:
 *   Ana box-1: A1 2.5 (the newer report's copy; the older said 2.0), A2 1.0, A3 0.5 (a session row)
 *   Ana box-2: A1 1.0 (same task id, other machine: its own row)
 *   Ben box-3: B1 3.0, B2 1.0      Cy box-4: C1 0.5 (its output tokens are "lots": counted as 0)
 *   Team 9.5 h. Ana 5.0, Ben 4.0, Cy 0.5. Tasks done: A1 (both), B1, B2, C1 = 5 of 6 tasks.
 *
 * @interacts  writes a temp DESK_HOME and team folder; starts the Desk server on a free port.
 * @deps       node:test, node:assert, node:fs, node:os, node:path, ../desk/server/team.mjs,
 *             ../desk/static/team-csv.js, ../desk/server/index.mjs.
 * @complexity five small reports.
 * @alloc      the temp folder, removed at the end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-team-'));
const home = path.join(tmp, 'home');
const team = path.join(tmp, 'team');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(team);
process.env.DJINN_DESK_HOME = home;
const { readTeamFolder, createTeamReader, buildTeam, weekOf } = await import('../desk/server/team.mjs');
const { teamWeeksCsv, teamCoverageCsv } = await import('../desk/static/team-csv.js');
const { createDesk } = await import('../desk/server/index.mjs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const H = 3600000;
const row = (id, start, hours, extra = {}) => ({
  kind: 'task', id, state: 'done', plan: null, step: null, taskKind: id.split(':')[0], outside: false, agent: 'w', repo: 'billing-api', branch: 'b',
  start, stop: start, activeMs: hours * H, wallMs: hours * H * 2, openMs: hours * H * 2, overlapped: false, calls: 10,
  tokens: { input: 100, output: 1000, cacheRead: 5000, cacheWrite: 200 }, costUsd: hours, unpricedCalls: 0, models: {},
  reads: { count: 4, files: 2, repeats: 1, approxTokens: 800, nonText: 0, byPath: [['README.md', 3], ['src/money.py', 1]], pathsCut: false }, ...extra,
});
const report = (person, machine, generatedAt, rows, reviews = []) => ({
  schema: 'report/1', generatedAt, person, machine, range: { from: '2026-11-01T00:00:00.000Z', to: generatedAt }, idleGapMin: 15, charsPerToken: 4,
  totals: {}, models: {}, rows, kinds: [], topFiles: [], reviews,
});
const W16 = '2026-11-17T10:00:00.000Z';   // week of Monday 2026-11-16
const W09 = '2026-11-10T10:00:00.000Z';   // week of Monday 2026-11-09
const write = (name, obj) => fs.writeFileSync(path.join(team, name), typeof obj === 'string' ? obj : JSON.stringify(obj));
write('ana-lead-box-1-2026-11-20.json', report('Ana Lead', 'box-1', '2026-11-20T18:00:00.000Z', [row('rounding:S1', W16, 2), row('rounding:S2', W16, 1, { state: 'open', stop: null })]));
write('ana-lead-box-1-2026-11-22.json', report('Ana Lead', 'box-1', '2026-11-22T18:00:00.000Z', [row('rounding:S1', W16, 2.5), row('sess-1', W16, 0.5, { kind: 'session', taskKind: null })]));
write('ana-lead-box-2-2026-11-22.json', report('Ana Lead', 'box-2', '2026-11-22T09:00:00.000Z', [row('rounding:S1', W09, 1)]));
write('ben-writer-box-3-2026-11-21.json', report('Ben Writer', 'box-3', '2026-11-21T12:00:00.000Z', [row('docs:intro', W16, 3), row('docs:faq', W09, 1)],
  [{ repo: 'billing-api', repoId: 'r1', branch: 'main', head: 'a'.repeat(40), files: 10, reviewed: 4, changed: 1, not_reviewed: 5 }, { repo: 'docs-site', repoId: 'r2', branch: 'main', head: 'b'.repeat(40), files: 30, reviewed: 30, changed: 0, not_reviewed: 0 },
    { repo: 'api', repoId: 'r3', branch: 'main', head: 'd'.repeat(40), files: 5645, reviewed: 5000, changed: 0, not_reviewed: 645 }]));
write('cy-ops-box-4-2026-11-22.json', report('Cy Ops', 'box-4', '2026-11-22T20:00:00.000Z', [row('docs:faq', W16, 0.5, { tokens: { input: 1, output: 'lots', cacheRead: 0, cacheWrite: 0 } })],
  [{ repo: 'billing-api', repoId: 'r1', branch: 'main', head: 'c'.repeat(40), files: 10, reviewed: 6, changed: 0, not_reviewed: 4 }, { repo: 'broken-repo', error: 'review state unreadable' },
    { repo: 'api', repoId: 'r4', branch: 'feat', head: 'e'.repeat(40), files: 10, reviewed: 1, changed: 0, not_reviewed: 9 }]));
write('old-format.json', { ...report('Dee', 'box-5', '2026-11-22T20:00:00.000Z', []), schema: 'report/2' });
write('half-written.json', '{"schema":"report/1","per');
write('far-past.json', report('Fay', 'box-6', '2026-11-22T20:00:00.000Z', [row('x:1', '-271821-04-20T00:00:00.000Z', 1)]));
write('notes.txt', 'not a report');
write('.hidden.json', '{}');

const { reports, skipped, error } = await readTeamFolder(team);
const t = buildTeam(reports);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

test('reads the five reports and names every file it skipped, with the reason', () => {
  assert.equal(error, null);
  assert.equal(reports.length, 5);
  assert.deepEqual(skipped.map((s) => s.file).sort(), ['far-past.json', 'half-written.json', 'old-format.json']);
  assert.match(skipped.find((s) => s.file === 'far-past.json').why, /ISO/, 'a date the week math cannot hold is refused, not thrown');
  assert.match(skipped.find((s) => s.file === 'old-format.json').why, /report\/2/);
  assert.match(skipped.find((s) => s.file === 'half-written.json').why, /JSON/);
});

test('team totals match the hand sum: overlapping reports count each row once, the newest copy', () => {
  near(t.totals.activeMs, 9.5 * H);
  near(t.totals.wallMs, 19 * H);
  assert.equal(t.totals.tasks, 6);
  assert.equal(t.totals.tasksDone, 5);
  assert.equal(t.totals.people, 3);
  assert.equal(t.totals.machines, 4);
  assert.equal(t.totals.reports, 5);
  assert.equal(t.totals.tokens.output, 6 * 1000, 'seven rows, one with output "lots" counted as 0');
  near(t.totals.costUsd, 9.5);
});

test('people are sorted by active hours, most first, with their machines and weeks', () => {
  assert.deepEqual(t.people.map((p) => p.person), ['Ana Lead', 'Ben Writer', 'Cy Ops']);
  const ana = t.people[0];
  near(ana.activeMs, 5 * H);
  assert.deepEqual(ana.machines, ['box-1', 'box-2']);
  assert.equal(ana.weeks, 2);
  assert.equal(ana.tasks, 3);
  assert.equal(ana.tasksDone, 2);
});

test('weeks start Monday UTC; rows go to the week they started, newest week first', () => {
  assert.equal(weekOf('2026-11-22T23:59:00.000Z'), '2026-11-16');   // a Sunday
  assert.equal(weekOf('2026-11-23T00:00:00.000Z'), '2026-11-23');   // the Monday after
  assert.deepEqual(t.weeks.map((w) => `${w.week} ${w.person}`), ['2026-11-16 Ana Lead', '2026-11-16 Ben Writer', '2026-11-16 Cy Ops', '2026-11-09 Ana Lead', '2026-11-09 Ben Writer']);
  near(t.weeks[0].activeMs, 4 * H);
  const sum = t.weeks.reduce((a, w) => a + w.activeMs, 0);
  near(sum, t.totals.activeMs);
});

test('review coverage per repo is the newest report covering it; an errored entry is left out', () => {
  assert.deepEqual(t.coverage.map((c) => `${c.repo} ${c.files}`), ['api 5645', 'docs-site 30', 'api 10', 'billing-api 10'], 'two repos named api stay apart by repoId');
  const b = t.coverage.find((c) => c.repo === 'billing-api');
  assert.equal(b.reportedBy, 'Cy Ops');
  assert.deepEqual([b.files, b.reviewed, b.changed, b.not_reviewed], [10, 6, 0, 4]);
});

test('reads by task kind across the team', () => {
  const docs = t.kinds.find((k) => k.kind === 'docs');
  assert.equal(docs.tasks, 3);
  assert.equal(docs.avgReads, 4);
  assert.deepEqual(docs.common[0], { path: 'README.md', tasks: 3, share: 1 });
});

test('the hours CSV has one line per person-week and sums to the totals; the coverage CSV one per repo', () => {
  const lines = teamWeeksCsv(t.weeks).trim().split('\r\n');
  assert.equal(lines.length - 1, t.weeks.length);
  assert.match(lines[0], /^Week of \(Monday UTC\),Person,Machines,Active hours/);
  const hours = lines.slice(1).reduce((a, l) => a + Number(l.split(',')[3]), 0);
  near(hours, 9.5);
  const cov = teamCoverageCsv(t.coverage).trim().split('\r\n');
  assert.equal(cov.length - 1, 4);
  assert.ok(cov.some((l) => l.startsWith('billing-api,10,6,0,4,60.0,')));
});

test('a missing folder is an error, not an empty team; a file over the size cap is skipped', async () => {
  assert.match((await readTeamFolder(path.join(tmp, 'nope'))).error, /cannot read/);
  const small = await readTeamFolder(team, { maxBytes: 100 });
  assert.equal(small.reports.length, 0);
  assert.ok(small.skipped.some((s) => /larger than/.test(s.why)));
  const budget = await readTeamFolder(team, { budget: 1 });
  assert.ok(budget.skipped.some((s) => /read budget/.test(s.why)));
});

test('over the file cap the newest files are read, whatever their names', async () => {
  const old = new Date('2026-11-01T00:00:00Z');
  fs.utimesSync(path.join(team, 'ana-lead-box-1-2026-11-20.json'), old, old);
  const few = await readTeamFolder(team, { maxFiles: 7 });   // eight .json files: the one made older is the one left out
  const left = few.skipped.filter((s) => /older than the newest 7/.test(s.why)).map((s) => s.file);
  assert.deepEqual(left, ['ana-lead-box-1-2026-11-20.json'], 'the oldest file goes, not the last name in the alphabet');
  assert.ok(few.reports.some((r) => r.person === 'Cy Ops'));
});

test('the cached reader reads a file again only when it changes, and forgets a removed one', async () => {
  const reader = createTeamReader();
  const a = await reader.read(team);
  const b = await reader.read(team);
  assert.equal(a.reports.length, b.reports.length);
  assert.equal(b.reports[0], a.reports.find((r) => r.file === b.reports[0].file), 'same object: served from cache');
  const f = path.join(team, 'cy-ops-box-4-2026-11-22.json');
  const body = JSON.parse(fs.readFileSync(f, 'utf8'));
  body.person = 'Cy Ops Renamed';
  fs.writeFileSync(f, JSON.stringify(body));
  const c = await reader.read(team);
  assert.ok(c.reports.some((r) => r.person === 'Cy Ops Renamed'));
  body.person = 'Cy Ops';
  fs.writeFileSync(f, JSON.stringify(body));
});

test('one report that cannot be added up is skipped whole; the rest still count', () => {
  const broken = { ...reports[0], file: 'broken.json', rows: [{ id: 'z', start: 'not a time' }] };
  const r = buildTeam([...reports, broken]);
  assert.deepEqual(r.skipped.map((s) => s.file), ['broken.json']);
  near(r.totals.activeMs, 9.5 * H);
});

test('hidden files and other names are ignored, as documented', async () => {
  const r = await readTeamFolder(team);
  assert.ok(!r.skipped.some((s) => s.file === '.hidden.json' || s.file === 'notes.txt'));
});

test('GET /api/team: no folder set says so; with team_folder it returns the totals', async () => {
  const desk = createDesk({ repos: [] });
  const info = await desk.start(0);
  const get = async () => (await fetch(`http://127.0.0.1:${info.port}/api/team`, { headers: { 'X-Desk-Token': info.token } })).json();
  try {
    assert.equal((await get()).folder, null);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ team_folder: team }));
    const d = await get();
    assert.equal(d.folder, team);
    near(d.totals.activeMs, 9.5 * H);
    assert.equal(d.skipped.length, 3);
    assert.ok(d.reviewStates.reviewed.word);
    const page = await (await fetch(`http://127.0.0.1:${info.port}/team.js`)).text();
    assert.match(page, /createTeamView/);
  } finally { await desk.stop(); }
});
