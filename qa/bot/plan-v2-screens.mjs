/**
 * Drive the format 2 plan view in Chromium on a copy of the real Desk v2 plan: open a file
 * row by mouse (the row, not the chevron) and one by keyboard (Enter), check aria-expanded,
 * open a folded comment box, use Expand all and Collapse all, and save screenshots of one
 * stage with two files open in light, dark and grayscale, plus the top of the plan.
 *
 * Usage:  NODE_PATH=<folder with playwright> node qa/bot/plan-v2-screens.mjs [OUT_DIR]
 *
 * @interacts  makes a temp git repo holding a copy of the plan and a temp DESK_HOME;
 *             starts the Desk server in process; launches headless Chromium; writes PNGs
 *             to OUT_DIR (default docs/screens). The real plan and its sidecar are never written.
 * @deps       playwright (from NODE_PATH), node:fs, node:os, node:path, node:child_process.
 * @complexity two color schemes plus one grayscale pass.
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
const VIEW = { width: 1360, height: 900 };
const TALL = { width: 1360, height: 3200 };
const PLAN = '2026-11-21-desk-v2-plans-first.md';
const STAGE = 'C';                                   // the stage shown with two files open
const OPEN_BY_MOUSE = 'desk/server/run.mjs';
const OPEN_BY_KEY = 'desk/static/morning.js';
const WAIT_MS = 5000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-plan-v2-'));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
const repo = path.join(tmp, 'djinn-desk');
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
fs.mkdirSync(path.join(repo, 'docs/plans'), { recursive: true });
fs.copyFileSync(path.join(repoRoot, 'docs/plans', PLAN), path.join(repo, 'docs/plans', PLAN));
const { createDesk } = await import('../../desk/server/index.mjs');
const desk = createDesk({ repos: [repo] });
const info = await desk.start(0);
const base = `http://127.0.0.1:${info.port}`;
fs.mkdirSync(out, { recursive: true });

const failures = [];
const errors = [];
const check = (ok, what) => { if (!ok) failures.push(what); };
const browser = await chromium.launch();

async function openPlan(scheme, gray = false) {
  const ctx = await browser.newContext({ viewport: VIEW, colorScheme: scheme });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${scheme}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${scheme} console: ${m.text()}`); });
  await page.goto(`${base}/#token=${info.token}`);
  await page.locator(`section[aria-label="Stage ${STAGE}"]`).waitFor({ timeout: WAIT_MS });
  if (gray) await page.addStyleTag({ content: 'html { filter: grayscale(1); }' });
  return { ctx, page };
}
const fileRow = (page, p) => page.locator(`section[aria-label="Stage ${STAGE}"] .file`, { hasText: p }).first();

try {
  for (const [scheme, gray] of [['light', false], ['dark', false], ['light', true]]) {
    const { ctx, page } = await openPlan(scheme, gray);
    const tag = gray ? 'grayscale' : scheme;
    // Top of the plan: goal, non-goals, the plan's expand tools.
    if (!gray) await page.screenshot({ path: path.join(out, `plan-v2-top-${tag}.png`) });
    const stage = page.locator(`section[aria-label="Stage ${STAGE}"]`);
    check(await stage.getByText('SERIES').count() > 0, `${tag}: stage ${STAGE} shows its run mode as a word`);
    check(await stage.getByText('Why:').count() > 0, `${tag}: stage ${STAGE} shows its why line`);
    // Open one file by clicking the row itself (its action word, not the chevron) and one by keyboard.
    const a = fileRow(page, OPEN_BY_MOUSE);
    await a.locator('.action').click();
    check(await a.locator('.file-toggle').getAttribute('aria-expanded') === 'true', `${tag}: row click opens ${OPEN_BY_MOUSE}`);
    const b = fileRow(page, OPEN_BY_KEY);
    await b.locator('.file-toggle').focus();
    await page.keyboard.press('Enter');
    check(await b.locator('.file-toggle').getAttribute('aria-expanded') === 'true', `${tag}: Enter opens ${OPEN_BY_KEY}`);
    check(await a.locator('.sketch').isVisible(), `${tag}: the code sketch shows in the open row`);
    if (scheme === 'light' && !gray) {
      // A folded comment opens on its button and gets focus.
      await b.getByRole('button', { name: `Add a comment: Comment on ${OPEN_BY_KEY}` }).click();
      check(await page.getByLabel(`Comment on ${OPEN_BY_KEY}`).evaluate((el) => el === document.activeElement), 'comment box opens focused');
      await page.getByLabel(`Comment on ${OPEN_BY_KEY}`).fill('Morning view: biggest number first, as planned.');
      await page.locator('#save-state', { hasText: 'Saved' }).waitFor({ timeout: WAIT_MS }).catch(() => failures.push('comment did not autosave'));
      // Space closes the keyboard-opened row again, then reopen it for the picture.
      await b.locator('.file-toggle').focus();
      await page.keyboard.press('Space');
      check(await b.locator('.file-toggle').getAttribute('aria-expanded') === 'false', 'Space closes the row');
      await page.keyboard.press('Space');
    }
    // The stage is taller than the window: grow the window, put the stage at the top of the
    // scrolling pane, and clip the picture to it (an element screenshot of a scrolled pane tears).
    await page.setViewportSize(TALL);
    await stage.evaluate((el) => { const m = document.getElementById('main'); m.scrollTop += el.getBoundingClientRect().top - m.getBoundingClientRect().top - 8; });
    const box = await stage.boundingBox();
    await page.screenshot({ path: path.join(out, `plan-v2-stage-${tag}.png`), clip: { x: box.x - 8, y: box.y - 8, width: box.width + 16, height: Math.min(box.height + 16, TALL.height - box.y) } });
    await page.setViewportSize(VIEW);
    if (scheme === 'light' && !gray) {
      await page.getByRole('button', { name: 'Expand all', exact: true }).click();
      const total = await page.locator('.file-toggle').count();
      check(await page.locator('.file-toggle[aria-expanded="true"]').count() === total, 'Expand all opens every file');
      await page.getByRole('button', { name: 'Collapse all', exact: true }).click();
      check(await page.locator('.file-toggle[aria-expanded="true"]').count() === 0, 'Collapse all shuts every file');
      await stage.getByRole('button', { name: 'Expand all in this stage' }).click();
      check(await page.locator('.file-toggle[aria-expanded="true"]').count() === await stage.locator('.file-toggle').count(), 'stage Expand all opens only that stage');
    }
    await ctx.close();
  }
} finally {
  await browser.close();
  await desk.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
for (const e of errors) failures.push(`page error: ${e}`);
console.log(failures.length ? `FAIL\n${failures.join('\n')}` : `PASS: screenshots in ${out}`);
process.exit(failures.length ? 1 : 0);
