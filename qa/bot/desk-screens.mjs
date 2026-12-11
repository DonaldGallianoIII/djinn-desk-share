/**
 * Drive the Desk in Chromium against the demo workspace: review a plan (accept, deny,
 * comment, autosave, send), visit every panel, and save screenshots in light, dark and
 * grayscale. Fails on any page error or a missing state word.
 *
 * Usage:  NODE_PATH=<folder with playwright> node qa/bot/desk-screens.mjs [OUT_DIR]
 *
 * @interacts  makes a temp workspace and DESK_HOME; starts the Desk server in process;
 *             launches headless Chromium; writes PNGs to OUT_DIR (default docs/screens).
 * @deps       playwright (from NODE_PATH), node:fs, node:os, node:path, node:child_process.
 * @complexity six panels times three looks.
 * @alloc      the temp folder (removed at the end) and one browser.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const out = path.resolve(process.argv[2] || path.join(repoRoot, 'docs', 'screens'));
const require = createRequire(path.join(process.env.NODE_PATH || '.', 'noop.js'));
const { chromium } = require('playwright');
const VIEW = { width: 1360, height: 860 };
const SAVE_WAIT_MS = 4000;
const TALL = { width: 1360, height: 1560 };
async function shootTall(page, file) {
  await page.setViewportSize(TALL);
  await page.evaluate(() => document.getElementById('main').scrollTo(0, 0));
  await page.screenshot({ path: file });
  await page.setViewportSize(VIEW);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-demo-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const repo = execFileSync(process.execPath, [path.join(repoRoot, 'qa/fixtures/make-demo.mjs'), tmp], { encoding: 'utf8', env: process.env }).trim();
// Usage shows generated sample data only: never this machine's real transcripts.
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'empty-claude');
const tracker = path.join(repoRoot, 'vendor/usage/token_report.py');
execFileSync('python3', [tracker, 'sample'], { stdio: 'ignore' });
execFileSync('python3', [tracker, 'render', '--data', path.join(repoRoot, 'vendor/usage/examples'), '--out', path.join(process.env.DJINN_DESK_HOME, 'state/usage/html')], { stdio: 'ignore' });
const { createDesk } = await import('../../desk/server/index.mjs');
const desk = createDesk({ repos: [repo] });
const info = await desk.start(0);
const base = `http://127.0.0.1:${info.port}`;
const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'X-Desk-Token': info.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const wt2 = path.join(tmp, 'billing-api-docs');
await post('/api/activity', { tool_name: 'Edit', cwd: wt2, session_id: 'b7d1e2f0aa', desk_agent: 'docs-worker', tool_input: { file_path: path.join(wt2, 'src/invoice.py') } });
await post('/api/activity', { tool_name: 'Write', cwd: wt2, session_id: 'b7d1e2f0aa', desk_agent: 'docs-worker', tool_input: { file_path: path.join(wt2, 'README.md') } });
await post('/api/activity', { tool_name: 'Edit', cwd: repo, session_id: 'c9a0f3d2bb', desk_agent: 'export-worker', tool_input: { file_path: path.join(repo, 'src/export.py') } });

fs.mkdirSync(out, { recursive: true });
const errors = [];
const browser = await chromium.launch();
const failures = [];
const expect = async (page, text, where) => {
  try { await page.getByText(text, { exact: false }).first().waitFor({ timeout: 5000 }); } catch { failures.push(`${where}: expected to see "${text}"`); }
};

try {
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: VIEW, colorScheme: scheme });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${scheme}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${scheme} console: ${m.text()}`); });
    await page.goto(`${base}/#token=${info.token}`);
    await expect(page, 'invoice-rounding', 'plans');
    await expect(page, 'OVERLAP', 'plans');
    await expect(page, 'CONFLICT', 'plans');
    if (scheme === 'light') {
      // Review: accept S1, deny invoice.py with a comment, comment on S2; autosave; send.
      await page.locator('.list button', { hasText: 'invoice-rounding' }).click();
      const s1 = page.locator('section[aria-label="Step S1"]');
      await s1.getByRole('button', { name: 'Accept' }).first().click();
      const inv = page.locator('section[aria-label="Step S1"] .file-row', { hasText: 'src/invoice.py' });
      await inv.getByRole('button', { name: 'Deny' }).click();
      // Comment boxes fold away until opened.
      await page.getByRole('button', { name: 'Add a comment: Comment on src/invoice.py' }).click();
      await page.getByLabel('Comment on src/invoice.py').fill('docs-worker plan S3 owns this file. Call the helper from money.py only.');
      await page.getByRole('button', { name: 'Add a comment: Comment on step S2' }).click();
      await page.getByLabel('Comment on step S2').fill('Add the negative-amount case.');
      await page.locator('#save-state', { hasText: 'Saved' }).waitFor({ timeout: SAVE_WAIT_MS });
      await shootTall(page, path.join(out, 'plans-review-light.png'));
      const side = JSON.parse(fs.readFileSync(path.join(repo, 'docs/plans/2026-11-21-invoice-rounding.review.json'), 'utf8'));
      if (side.steps.S1.files['src/invoice.py'].verdict !== 'deny') failures.push('sidecar: invoice.py not denied after autosave');
      if (!side.steps.S2.comment.includes('negative-amount')) failures.push('sidecar: S2 comment not saved');
    } else {
      await page.locator('.list button', { hasText: 'invoice-rounding' }).click();
      await shootTall(page, path.join(out, 'plans-review-dark.png'));
    }
    for (const [label, file, word] of [['Live', 'live', 'EDITING NOW'], ['Mailbox', 'mailbox', 'LIVE'], ['Docs', 'docs', 'README.md'], ['Conventions', 'conventions', 'CLAUDE.md'], ['Usage', 'usage', 'Collect again']]) {
      if (scheme === 'dark' && !['Live', 'Mailbox'].includes(label)) continue;
      await page.locator('#rail button', { hasText: label }).click();
      if (label === 'Mailbox') await expect(page, 'NOT LISTENING', 'mailbox');
      else await expect(page, word, label);
      if (label === 'Docs') { await page.locator('.list button', { hasText: '2026-11-21-invoice-rounding.md' }).first().click(); await page.waitForTimeout(800); }
      if (label === 'Conventions') { await page.locator('.list button', { hasText: 'WORKING-WITH-CLAUDE.md' }).first().click(); await page.waitForTimeout(800); }
      if (label === 'Usage') await page.waitForTimeout(1500);
      await page.screenshot({ path: path.join(out, `${file}-${scheme}.png`), fullPage: false });
    }
    await ctx.close();
  }
  // Grayscale: the plan review must still read without color.
  const ctx = await browser.newContext({ viewport: VIEW, colorScheme: 'light' });
  const page = await ctx.newPage();
  await page.goto(`${base}/#token=${info.token}`);
  await page.locator('.list button', { hasText: 'invoice-rounding' }).click();
  await expect(page, 'DENIED', 'grayscale');
  await page.addStyleTag({ content: 'html { filter: grayscale(1); }' });
  await shootTall(page, path.join(out, 'plans-review-grayscale.png'));
  // Send to agent, then check the mail landed.
  await page.getByRole('button', { name: /Send to agent/ }).click();
  await page.locator('#save-state', { hasText: 'Sent to mailbox w1' }).waitFor({ timeout: SAVE_WAIT_MS }).catch(() => failures.push('send: no "Sent to mailbox w1"'));
  const box = path.join(process.env.DJINN_DESK_HOME, 'mailbox', 'mail', 'to-w1');
  const mails = fs.existsSync(box) ? fs.readdirSync(box).filter((n) => n.endsWith('.md')) : [];
  if (!mails.length) failures.push('send: no mail in w1');
  await ctx.close();
} finally {
  await browser.close();
  await desk.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
for (const e of errors) failures.push(`page error: ${e}`);
console.log(failures.length ? `FAIL\n${failures.join('\n')}` : `PASS: screenshots in ${out}`);
process.exit(failures.length ? 1 : 0);
