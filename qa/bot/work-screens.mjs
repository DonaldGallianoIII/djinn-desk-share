/**
 * Drive the Work tab in Chromium against a demo work log: every state word shows, the
 * person filter narrows the table, Download CSV holds exactly the rows shown, and
 * screenshots are saved in light, dark and grayscale. Fails on any page error.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed
 *
 * Usage:  NODE_PATH=<folder with playwright> node qa/bot/work-screens.mjs [OUT_DIR]
 *
 * The demo log is the scenario of tests/worklog-join.test.mjs, moved in time so its
 * "now" is the real now (an OPEN task stays open), plus a second person's session.
 * Transcripts are copies of tests/fixtures/worklog with their timestamps moved the same way.
 *
 * @interacts  makes a temp DESK_HOME and transcript folder; starts the Desk server in process;
 *             launches headless Chromium; writes PNGs to OUT_DIR (default docs/screens).
 * @deps       playwright (from NODE_PATH), node:fs, node:os, node:path.
 * @complexity three looks, a dozen rows.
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
const VIEW = { width: 1360, height: 860 };
const WAIT_MS = 5000;
const MS_PER_MIN = 60000;
const FIXTURE_NOW = Date.parse('2026-03-04T13:40:00.000Z');
const STATE_WORDS = ['OPEN', 'DONE', 'NO STOP', 'PARKED'];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-work-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const shift = Math.round((Date.now() - FIXTURE_NOW) / MS_PER_MIN) * MS_PER_MIN;
const moved = (iso) => new Date(Date.parse(iso) + shift).toISOString();
const fix = path.join(repoRoot, 'tests', 'fixtures', 'worklog');
const trDir = path.join(tmp, 'transcripts');
for (const rel of ['sess-a.jsonl', 'sess-a/subagents/agent-x1.jsonl', 'sess-b.jsonl', 'sess-c.jsonl', 'sess-d.jsonl', 'sess-r.jsonl', 'sess-r/subagents/agent-y1.jsonl']) {
  const dst = path.join(trDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const lines = fs.readFileSync(path.join(fix, rel), 'utf8').trim().split('\n').map((l) => { const r = JSON.parse(l); if (r.timestamp) r.timestamp = moved(r.timestamp); return JSON.stringify(r); });
  fs.writeFileSync(dst, lines.join('\n') + '\n');
}
const tr = (s) => path.join(trDir, `${s}.jsonl`);
const at = (hhmm, day = '2026-03-04') => moved(`${day}T${hhmm}:00.000Z`);
const ann = { agent: 'api-worker', user: 'Ana Lead', host: 'box-1', repo: 'billing-api', branch: 'feature-rounding' };
const ben = { agent: 'docs-worker', user: 'Ben Writer', host: 'box-2', repo: 'docs-site', branch: 'guide' };
const LOG = [
  { ev: 'session_start', t: at('10:00'), session: 'sess-a', ...ann, transcript: tr('sess-a') },
  { ev: 'task_start', t: at('10:05'), session: 'sess-a', task: 'billing-api/rounding:S1', plan: 'billing-api/rounding', step: 'S1', ...ann },
  { ev: 'task_done', t: at('10:50'), session: 'sess-a', task: 'billing-api/rounding:S1', ...ann },
  { ev: 'task_start', t: at('11:00'), session: 'sess-a', task: 'billing-api/rounding:S2', plan: 'billing-api/rounding', step: 'S2', ...ann },
  { ev: 'task_stop', t: at('11:40'), session: 'sess-a', task: 'billing-api/rounding:S2', ...ann },
  { ev: 'session_end', t: at('12:00'), session: 'sess-a', reason: 'logout' },
  { ev: 'session_start', t: at('13:00'), session: 'sess-b', ...ben, transcript: tr('sess-b') },
  { ev: 'task_start', t: at('13:05'), session: 'sess-b', task: 'docs-site/install-guide', ...ben },
  { ev: 'session_stop', t: at('13:21'), session: 'sess-b', transcript: tr('sess-b') },
  { ev: 'session_start', t: at('08:00'), session: 'sess-c', ...ann, transcript: tr('sess-c') },
  { ev: 'task_start', t: at('08:05'), session: 'sess-c', task: 'billing-api/flaky-payments', ...ann },
  { ev: 'session_end', t: at('08:30'), session: 'sess-c', reason: 'other' },
  { ev: 'session_start', t: at('09:00'), session: 'sess-d', ...ann, transcript: tr('sess-d') },
  { ev: 'session_end', t: at('09:20'), session: 'sess-d', reason: 'other' },
  // Reads (S11): two tasks of one kind in a docs session, with Read, Grep and Glob uses and a subagent read.
  { ev: 'session_start', t: at('10:00'), session: 'sess-r', ...ben, cwd: '/work/docs-site', transcript: tr('sess-r') },
  { ev: 'task_start', t: at('10:05'), session: 'sess-r', task: 'docs-site:intro', ...ben },
  { ev: 'task_done', t: at('10:30'), session: 'sess-r', task: 'docs-site:intro', ...ben },
  { ev: 'task_start', t: at('10:35'), session: 'sess-r', task: 'docs-site:faq', ...ben },
  { ev: 'task_done', t: at('10:55'), session: 'sess-r', task: 'docs-site:faq', ...ben },
  { ev: 'session_end', t: at('11:00'), session: 'sess-r' },
];
fs.mkdirSync(path.join(process.env.DJINN_DESK_HOME, 'state'), { recursive: true });
fs.writeFileSync(path.join(process.env.DJINN_DESK_HOME, 'state', 'worklog.jsonl'), LOG.map((l) => JSON.stringify({ v: 1, ...l })).join('\n') + '\n');

const { createDesk } = await import('../../desk/server/index.mjs');
const desk = createDesk({ repos: [] });
const info = await desk.start(0);
const base = `http://127.0.0.1:${info.port}`;
fs.mkdirSync(out, { recursive: true });
const failures = [];
const errors = [];
const browser = await chromium.launch();

async function openWork(page) {
  await page.goto(`${base}/#token=${info.token}`);
  await page.locator('#rail button', { hasText: 'Work' }).click();
  await page.locator('table.grid.work').waitFor({ timeout: WAIT_MS });
}

try {
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: VIEW, colorScheme: scheme, acceptDownloads: true });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${scheme}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${scheme} console: ${m.text()}`); });
    await openWork(page);
    for (const w of STATE_WORDS) {
      if (!(await page.locator('table.grid.work .badge', { hasText: new RegExp(`^\\s*${w}$`) }).count())) failures.push(`${scheme}: no ${w} badge`);
    }
    await page.screenshot({ path: path.join(out, `work-${scheme}.png`) });
    if (scheme === 'light') {
      // Reads: open the intro task's detail; its top file and the kind table must show, with no file contents.
      const intro = page.locator('table.grid.work tbody tr', { hasText: 'docs-site:intro' });
      await intro.locator('summary', { hasText: '6 read(s), 2 file(s)' }).click().catch(() => failures.push('reads: no "6 read(s), 2 file(s)" on docs-site:intro'));
      await intro.locator('.topfiles li', { hasText: 'README.md' }).waitFor({ timeout: WAIT_MS }).catch(() => failures.push('reads: README.md not in the top files'));
      await page.getByText('read in 2 of 3 task(s) (67%)').first().waitFor({ timeout: WAIT_MS }).catch(() => failures.push('kinds: README.md not read in 2 of 3 docs-site tasks'));
      if ((await page.content()).includes('FIXTURE-FILE-CONTENT')) failures.push('reads: file contents reached the page');
      await intro.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(out, 'work-reads-light.png') });
      await page.getByRole('heading', { name: 'Reads by task kind' }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(out, 'work-kinds-light.png') });
      await page.evaluate(() => document.getElementById('main').scrollTo(0, 0));
    }
    if (scheme === 'light') {
      const apiGet = async (q) => (await fetch(`${base}/api/work${q}`, { headers: { 'X-Desk-Token': info.token } })).json();
      const total = (await apiGet('')).rows.length;
      const all = await page.locator('table.grid.work tbody tr').count();
      if (all !== total) failures.push(`expected ${total} rows, saw ${all}`);
      const benRows = (await apiGet('?person=Ben%20Writer')).rows.length;
      await page.getByLabel('Person').selectOption('Ben Writer');
      await page.locator('.work-summary', { hasText: `${benRows} row(s) of ${total}` }).waitFor({ timeout: WAIT_MS }).catch(() => failures.push(`person filter: summary did not read ${benRows} row(s) of ${total}`));
      const shown = await page.locator('table.grid.work tbody tr').count();
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: WAIT_MS }), page.getByRole('button', { name: /Download CSV/ }).click()]);
      const csv = fs.readFileSync(await dl.path(), 'utf8').trim().split('\r\n');
      if (csv.length - 1 !== shown) failures.push(`CSV has ${csv.length - 1} rows, the page shows ${shown}`);
      if (csv.slice(1).some((l) => !l.includes('Ben Writer'))) failures.push('CSV holds a row the filter hides');
      fs.writeFileSync(path.join(tmp, 'work.csv'), csv.join('\n'));
    }
    await ctx.close();
  }
  const ctx = await browser.newContext({ viewport: VIEW, colorScheme: 'light' });
  const page = await ctx.newPage();
  await openWork(page);
  await page.addStyleTag({ content: 'html { filter: grayscale(1); }' });
  await page.screenshot({ path: path.join(out, 'work-grayscale.png') });
  await ctx.close();
} finally {
  await browser.close();
  await desk.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
for (const e of errors) failures.push(`page error: ${e}`);
console.log(failures.length ? `FAIL\n${failures.join('\n')}` : `PASS: work screenshots in ${out}`);
process.exit(failures.length ? 1 : 0);
