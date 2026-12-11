/**
 * Drive the Team tab in Chromium against a demo team folder: headline totals match the API,
 * people come most active first, both CSV downloads hold exactly what is shown, a broken file
 * is listed as skipped, and screenshots are saved in light, dark and grayscale. Fails on any
 * page error.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed
 *
 * Usage:  NODE_PATH=<folder with playwright> node qa/bot/team-screens.mjs [OUT_DIR]
 *
 * Demo data only: five invented people on five invented machines, four weeks of tasks made
 * by arithmetic on their index (no randomness), and review coverage for two demo repos.
 *
 * @interacts  makes a temp DESK_HOME (config.json with team_folder) and team folder; starts the
 *             Desk server in process; launches headless Chromium; writes PNGs to OUT_DIR
 *             (default docs/screens).
 * @deps       playwright (from NODE_PATH), node:fs, node:os, node:path.
 * @complexity three looks, five reports of about a dozen rows each.
 * @alloc      the temp folder (removed at the end) and one browser.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const out = path.resolve(process.argv[2] || path.join(repoRoot, 'docs', 'screens'));
const require = createRequire(path.join(process.env.NODE_PATH || '.', 'noop.js'));
const { chromium } = require('playwright');
const VIEW = { width: 1360, height: 900 };
const TALL = { width: 1360, height: 2100 };
const WAIT_MS = 5000;
const MS_PER_HOUR = 3600000;
const MS_PER_DAY = 86400000;
const WEEKS = 4;
const FIRST_MONDAY = Date.parse('2026-10-26T09:00:00.000Z');
const PEOPLE = [['Ana Lead', 'box-1', 'api-worker'], ['Ben Writer', 'box-2', 'docs-worker'], ['Cy Ops', 'box-3', 'ops-worker'], ['Dee Tester', 'box-4', 'qa-worker'], ['Eli Builder', 'box-5', 'build-worker']];
const KINDS = [['billing-api/invoice-rounding', 'billing-api', ['src/money.py', 'src/invoice.py', 'README.md']], ['docs-site/guides', 'docs-site', ['README.md', 'docs/guide.md']], ['billing-api/export-csv', 'billing-api', ['src/export.py', 'src/money.py']]];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-team-'));
const home = path.join(tmp, 'home');
const team = path.join(tmp, 'team');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(team);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ team_folder: team }));
process.env.DJINN_DESK_HOME = home;

function demoRow(p, w, n) {
  const [plan, repo, files] = KINDS[(p + n) % KINDS.length];
  const hours = 0.5 + ((p * 7 + w * 3 + n * 5) % 9) * 0.4;
  const start = new Date(FIRST_MONDAY + w * 7 * MS_PER_DAY + n * MS_PER_DAY).toISOString();
  const out = 4000 + ((p * 13 + w * 11 + n * 17) % 23) * 1500;
  const byPath = files.slice(0, 1 + ((p + w + n) % files.length)).map((f, i) => [f, 1 + ((p + i) % 3)]);
  return {
    kind: 'task', id: `${plan}:S${w * 3 + n + 1}`, state: (p + w + n) % 6 === 0 ? 'parked' : 'done', plan, step: `S${w * 3 + n + 1}`, taskKind: plan, outside: false,
    agent: PEOPLE[p][2], repo, branch: 'Claude-Development-demo', start, stop: start, activeMs: hours * MS_PER_HOUR, wallMs: hours * 1.4 * MS_PER_HOUR, openMs: hours * 1.4 * MS_PER_HOUR,
    overlapped: false, calls: 20 + n, tokens: { input: 900, output: out, cacheRead: out * 40, cacheWrite: out * 3 }, costUsd: out * 0.0009, unpricedCalls: 0, models: {},
    reads: { count: byPath.reduce((a, [, k]) => a + k, 0) + 2, files: byPath.length, repeats: 1, approxTokens: 600 + byPath.length * 900, nonText: 0, byPath, pathsCut: false },
  };
}
const PUBLISHED_DAY = WEEKS * 7 - 2;   // the Saturday of the last week: published after every demo task started
const generated = new Date(FIRST_MONDAY + PUBLISHED_DAY * MS_PER_DAY).toISOString();
PEOPLE.forEach(([person, machine], p) => {
  const rows = [];
  for (let w = 0; w < WEEKS; w++) for (let n = 0; n < 2 + ((p + w) % 3); n++) rows.push(demoRow(p, w, n));
  const reviews = p === 0 ? [{ repo: 'billing-api', branch: 'main', head: '3f9c2a1d'.padEnd(40, '0'), files: 412, reviewed: 287, changed: 31, not_reviewed: 94 }]
    : p === 1 ? [{ repo: 'docs-site', branch: 'main', head: '8be41c07'.padEnd(40, '0'), files: 96, reviewed: 41, changed: 3, not_reviewed: 52 }] : [];
  const r = { schema: 'report/1', generatedAt: generated, person, machine, range: { from: new Date(FIRST_MONDAY).toISOString(), to: generated }, idleGapMin: 15, charsPerToken: 4, totals: {}, models: {}, rows, kinds: [], topFiles: [], reviews };
  fs.writeFileSync(path.join(team, `${person.toLowerCase().replace(/ /g, '-')}-${machine}-${generated.slice(0, 10)}.json`), JSON.stringify(r));
});
fs.writeFileSync(path.join(team, 'half-written.json'), '{"schema":"report/1",');

const { createDesk } = await import('../../desk/server/index.mjs');
const desk = createDesk({ repos: [] });
const info = await desk.start(0);
const base = `http://127.0.0.1:${info.port}`;
const api = async () => (await fetch(`${base}/api/team`, { headers: { 'X-Desk-Token': info.token } })).json();
fs.mkdirSync(out, { recursive: true });
const failures = [];
const errors = [];
const browser = await chromium.launch();

async function openTeam(page) {
  await page.goto(`${base}/#token=${info.token}`);
  await page.locator('#rail button', { hasText: 'Team' }).click();
  await page.locator('.kpis').waitFor({ timeout: WAIT_MS });
}

try {
  const data = await api();
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: VIEW, colorScheme: scheme, acceptDownloads: true });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${scheme}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${scheme} console: ${m.text()}`); });
    await openTeam(page);
    await page.screenshot({ path: path.join(out, `team-${scheme}.png`) });
    if (scheme === 'light') {
      const kpiHours = await page.locator('.kpi', { hasText: 'Active hours' }).locator('.kpi-value').textContent();
      const want = `${(data.totals.activeMs / MS_PER_HOUR).toFixed(1)} h`;
      if (kpiHours !== want) failures.push(`headline active hours ${kpiHours}, API says ${want}`);
      const names = await page.locator('table.grid.team.people tbody tr td:first-child').allTextContents();
      if (names.join('|') !== data.people.map((p) => p.person).join('|')) failures.push(`people order ${names.join(', ')}`);
      const sorted = [...data.people].sort((a, b) => b.activeMs - a.activeMs).map((p) => p.person);
      if (names.join('|') !== sorted.join('|')) failures.push('people are not most active first');
      if ((await page.locator('table.grid.team.weeks tbody tr').count()) !== data.weeks.length) failures.push('week rows differ from the API');
      if (!(await page.getByText('half-written.json').count())) failures.push('the broken file is not listed as skipped');
      if (!(await page.locator('table.grid.team.coverage .rlegend', { hasText: '287 human reviewed' }).count())) failures.push('coverage legend lacks the count in words');
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: WAIT_MS }), page.getByRole('button', { name: /Download hours CSV/ }).click()]);
      const csv = fs.readFileSync(await dl.path(), 'utf8').trim().split('\r\n');
      if (csv.length - 1 !== data.weeks.length) failures.push(`hours CSV has ${csv.length - 1} rows, the page shows ${data.weeks.length}`);
      const csvHours = csv.slice(1).reduce((a, l) => a + Number(l.split(',')[3]), 0);
      if (Math.abs(csvHours - data.totals.activeMs / MS_PER_HOUR) > 0.05) failures.push(`hours CSV sums to ${csvHours}, the headline is ${data.totals.activeMs / MS_PER_HOUR}`);
      const [dl2] = await Promise.all([page.waitForEvent('download', { timeout: WAIT_MS }), page.getByRole('button', { name: /Download coverage CSV/ }).click()]);
      const cov = fs.readFileSync(await dl2.path(), 'utf8').trim().split('\r\n');
      if (cov.length - 1 !== data.coverage.length) failures.push('coverage CSV rows differ from the page');
      await page.setViewportSize(TALL);
      await page.screenshot({ path: path.join(out, 'team-full-light.png') });
    }
    await ctx.close();
  }
  const ctx = await browser.newContext({ viewport: VIEW, colorScheme: 'light' });
  const page = await ctx.newPage();
  await openTeam(page);
  await page.addStyleTag({ content: 'html { filter: grayscale(1); }' });
  await page.screenshot({ path: path.join(out, 'team-grayscale.png') });
  await ctx.close();
} finally {
  await browser.close();
  await desk.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
for (const e of errors) failures.push(`page error: ${e}`);
console.log(failures.length ? `FAIL\n${failures.join('\n')}` : `PASS: team screenshots in ${out}`);
process.exit(failures.length ? 1 : 0);
