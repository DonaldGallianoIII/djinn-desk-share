/**
 * Drive the Review tab in Chromium on a fixture repo: mark a file, a folder (confirm dialog)
 * and the whole backlog (note required), reload and check the states hold, edit a reviewed
 * file and check it turns CHANGED SINCE REVIEW, then save screenshots in light, dark and
 * grayscale. Fails on any page error.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed
 *
 * Usage:  NODE_PATH=<folder with playwright> node qa/bot/review-screens.mjs [OUT_DIR]
 *
 * @interacts  makes a temp git repo and DESK_HOME; starts the Desk server in process; launches
 *             headless Chromium; writes PNGs to OUT_DIR (default docs/screens).
 * @deps       playwright (from NODE_PATH), git, node:fs, node:os, node:path, node:child_process.
 * @complexity a dozen files, three looks.
 * @alloc      the temp folder (removed at the end) and one browser.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const out = path.resolve(process.argv[2] || path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'docs', 'screens'));
const require = createRequire(path.join(process.env.NODE_PATH || '.', 'noop.js'));
const { chromium } = require('playwright');
const VIEW = { width: 1360, height: 900 };
const WAIT_MS = 5000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-review-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const repo = path.join(tmp, 'research-notes');
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
const FILES = {
  'README.md': '# Research notes\n',
  'docs/market/pricing.md': '# Pricing\n\nModel: Claude Sonnet 5\nStatus: research, not yet reviewed\n',
  'docs/market/competitors.md': '# Competitors\n\nStatus: unreviewed\n',
  'docs/legal/terms.md': '# Terms\n\nStatus: unreviewed\n',
  'docs/legal/privacy.md': '# Privacy\n\nStatus: unreviewed\n',
  'src/report.py': '"""Status: unreviewed"""\n',
};
fs.mkdirSync(repo, { recursive: true });
g('init', '-q', '-b', 'main');
g('config', 'user.name', 'Rita Reviewer');
g('config', 'user.email', 'rita@example.invalid');
for (const [p, b] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true }); fs.writeFileSync(path.join(repo, p), b); }
g('add', '.');
g('commit', '-qm', 'notes');

const { createDesk } = await import('../../desk/server/index.mjs');
const desk = createDesk({ repos: [repo] });
const info = await desk.start(0);
const base = `http://127.0.0.1:${info.port}`;
fs.mkdirSync(out, { recursive: true });
const failures = [];
const errors = [];
const browser = await chromium.launch();
const count = (page, word) => page.locator('table.grid.review .badge', { hasText: word }).count();

async function openReview(page, scheme) {
  page.on('pageerror', (e) => errors.push(`${scheme}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${scheme} console: ${m.text()}`); });
  page.on('dialog', (d) => d.accept());
  await page.goto(`${base}/#token=${info.token}`);
  await page.locator('#rail button', { hasText: 'Review' }).click();
  await page.locator('h1', { hasText: 'Review' }).waitFor({ timeout: WAIT_MS });
}
const until = async (page, fn, what) => {
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end) { if (await fn()) return; await page.waitForTimeout(100); }
  failures.push(what);
};

try {
  const ctx = await browser.newContext({ viewport: VIEW, colorScheme: 'light' });
  const page = await ctx.newPage();
  // Scans are async: the worktree list fills after the first poll.
  await page.goto(`${base}/#token=${info.token}`);
  await page.waitForTimeout(1500);
  await openReview(page, 'light');
  // 1. One file at the root.
  await page.locator('tr', { hasText: 'README.md' }).getByRole('button', { name: /Mark reviewed/ }).click();
  await until(page, async () => (await count(page, 'HUMAN REVIEWED')) === 1, 'file mark: README.md not HUMAN REVIEWED');
  // 2. A folder, after its confirm dialog.
  await page.locator('tr', { hasText: 'docs/' }).getByRole('button', { name: /Mark folder \(4\)/ }).click();
  await page.locator('[aria-live]', { hasText: 'Marked reviewed: 4 file(s)' }).waitFor({ timeout: WAIT_MS }).catch(() => failures.push('folder mark: no "Marked reviewed: 4 file(s)"'));
  // 3. Into the folder: the agent's claim shows beside the state.
  await page.locator('button.linkish', { hasText: 'docs/' }).click();
  await page.locator('button.linkish', { hasText: 'market/' }).click();
  await page.getByText('agent says: research, not yet reviewed').waitFor({ timeout: WAIT_MS }).catch(() => failures.push('no agent claim shown'));
  await page.screenshot({ path: path.join(out, 'review-folder-light.png') });
  // 4. Everything: the button stays disabled until a note is written.
  await page.locator('button.linkish', { hasText: 'repo root' }).click();
  const all = page.getByRole('button', { name: /Mark everything at this commit/ });
  if (!(await all.isDisabled())) failures.push('backlog button enabled without a note');
  await page.getByLabel('What was read, and when (required)').fill('read during the November walks');
  await all.click();
  await page.locator('[aria-live]', { hasText: 'Marked reviewed: 6 file(s)' }).waitFor({ timeout: WAIT_MS }).catch(() => failures.push('backlog mark: no "Marked reviewed: 6 file(s)"'));
  // 5. Reload: the marks hold. Then an edit on disk turns a file back.
  fs.appendFileSync(path.join(repo, 'src/report.py'), 'x = 1\n');
  await page.reload();
  await page.locator('#rail button', { hasText: 'Review' }).click();
  await page.locator('button.linkish', { hasText: 'src/' }).click();
  await until(page, async () => (await count(page, 'CHANGED SINCE REVIEW')) === 1, 'edit after review: src/report.py not CHANGED SINCE REVIEW');
  await page.locator('button.linkish', { hasText: 'repo root' }).click();
  await until(page, async () => (await count(page, 'HUMAN REVIEWED')) === 1, 'reload: README.md lost its mark');
  await page.screenshot({ path: path.join(out, 'review-light.png') });
  await page.addStyleTag({ content: 'html { filter: grayscale(1); }' });
  await page.screenshot({ path: path.join(out, 'review-grayscale.png') });
  const ledger = fs.readFileSync(path.join(repo, '.djinn', 'reviews.jsonl'), 'utf8').trim().split('\n');
  if (ledger.length !== 1 + 4 + 6) failures.push(`ledger has ${ledger.length} lines, expected 11`);
  await ctx.close();

  const dark = await browser.newContext({ viewport: VIEW, colorScheme: 'dark' });
  const dp = await dark.newPage();
  await dp.goto(`${base}/#token=${info.token}`);
  await dp.waitForTimeout(800);
  await openReview(dp, 'dark');
  await dp.locator('button.linkish', { hasText: 'src/' }).waitFor({ timeout: WAIT_MS });
  await dp.screenshot({ path: path.join(out, 'review-dark.png') });
  await dark.close();
} finally {
  await browser.close();
  await desk.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
for (const e of errors) failures.push(`page error: ${e}`);
console.log(failures.length ? `FAIL\n${failures.join('\n')}` : `PASS: review screenshots in ${out}`);
process.exit(failures.length ? 1 : 0);
