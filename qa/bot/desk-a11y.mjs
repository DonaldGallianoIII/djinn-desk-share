/**
 * Accessibility audit of every Desk tab with axe-core (WCAG 2.1 A and AA), light and dark: Plans (the list and one
 * plan open), Live, Work, Review, Team, Test Bay, Mailbox, Docs, Conventions, and the whole page around them. Fails
 * on any violation and prints each with an example element. The Cards tab has its own, deeper audit
 * (cards-a11y.mjs). Usage is left out: it reads every transcript on the machine, a heavy run.
 *
 * Model:  Claude Opus 5.5, 2026-12-10
 * Status: run on Linux (WSL), headless Chromium; clean after the select and Test Bay label fixes of 2026-12-10
 *
 * Usage:  NODE_PATH=<folder with playwright> AXE_PATH=<axe.min.js> node qa/bot/desk-a11y.mjs
 *
 * @interacts  makes a temp DESK_HOME and mail root under the OS temp dir and leaves them for the OS to clear (agents in
 *             this repo write no delete code); sends two mails there with deskmail; starts the Desk in process,
 *             watching this repo read only; launches headless Chromium with the page's CSP bypassed so axe can be
 *             injected.
 * @deps       playwright (from NODE_PATH), axe-core (AXE_PATH), python3, node:fs, node:os, node:path, node:child_process.
 * @complexity 2 themes x 11 views, one axe run each.
 * @alloc      the temp folder and one browser.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const require = createRequire(path.join(process.env.NODE_PATH || '.', 'noop.js'));
const { chromium } = require('playwright');
if (!process.env.AXE_PATH) { console.error('set AXE_PATH to axe-core\'s axe.min.js'); process.exit(2); }
const AXE = fs.readFileSync(process.env.AXE_PATH, 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const TABS = ['Plans', 'Live', 'Work', 'Review', 'Team', 'Test Bay', 'Mailbox', 'Docs', 'Conventions'];
const VIEW = { width: 1360, height: 1000 };
const SETTLE_MS = 1800;   // a tab fetches its data after the click; this covers it on a small repo

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-a11y-'));
fs.mkdirSync(path.join(tmp, 'home'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'home', 'config.json'), JSON.stringify({ root, mail_root: path.join(tmp, 'mail') }));
process.env.DJINN_DESK_HOME = path.join(tmp, 'home');
for (const [from, to] of [['w1', 'lead'], ['lead', 'w1']]) {
  execFileSync('python3', [path.join(root, 'mail', 'deskmail.py'), 'send', '--from', from, '--to', to], { input: `hello from ${from}`, env: { ...process.env, DESK_MAIL_ROOT: path.join(tmp, 'mail') } });
}
const { createDesk } = await import('../../desk/server/index.mjs');
const desk = createDesk({ repos: [root] });
const info = await desk.start(0);
const browser = await chromium.launch();
const found = [];

async function audit(page, where, whole) {
  await page.addScriptTag({ content: AXE });
  const v = await page.evaluate(async ([tags, whole]) => {
    const r = await window.axe.run(whole ? document : document.getElementById('main'), { runOnly: { type: 'tag', values: tags } });
    return r.violations.map((x) => `${x.id} (${x.impact}) x${x.nodes.length}: ${x.help} | e.g. ${x.nodes[0].target.join(' ')}`);
  }, [TAGS, whole]);
  for (const x of v) found.push(`${where}: ${x}`);
}

try {
  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: VIEW, colorScheme: scheme, bypassCSP: true });
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${info.port}/#token=${info.token}`);
    await page.waitForTimeout(SETTLE_MS);
    for (const tab of TABS) {
      await page.locator('#rail button', { hasText: tab }).first().click();
      await page.waitForTimeout(SETTLE_MS);
      await audit(page, `${scheme} ${tab}`, false);
    }
    await page.locator('#rail button', { hasText: 'Plans' }).click();
    await page.waitForTimeout(SETTLE_MS);
    if (await page.locator('.pick').count()) {
      await page.locator('.pick').first().click();
      await page.waitForTimeout(SETTLE_MS);
      await audit(page, `${scheme} Plans, one plan open`, false);
    } else found.push(`${scheme}: no plan to open, so the plan view was not audited`);
    await audit(page, `${scheme} whole page`, true);
    await ctx.close();
  }
} catch (e) {
  found.push(`crashed: ${e.message}`);
} finally {
  await browser.close();
  await desk.stop();
}
for (const f of found) console.log(`VIOLATION ${f}`);
console.log(found.length ? `FAIL: ${found.length}` : 'PASS: no axe violations on any Desk tab, light and dark');
process.exit(found.length ? 1 : 0);
