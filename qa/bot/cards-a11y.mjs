/**
 * Accessibility audit of the Cards tab with axe-core: every card state (open, answered, changed from the suggestion,
 * Something else waiting for words, sent, dismissed, broken) in the light and the dark theme, against WCAG 2.1 A and
 * AA. Fails on any violation and prints each one with the elements it hit. Complements the greyscale shots in
 * cards-screens.mjs, which cannot see labels, roles or contrast ratios.
 *
 * Model:  Claude Opus 5.5, 2026-12-10
 * Status: run on Linux (WSL), headless Chromium
 *
 * Usage:  NODE_PATH=<folder with playwright> AXE_PATH=<axe.min.js> node qa/bot/cards-a11y.mjs
 *
 * @interacts  makes a temp DESK_HOME and mail root under the OS temp dir and leaves them for the OS to clear (agents in
 *             this repo write no delete code); runs mail/deskmail.py; starts the Desk server in process; launches
 *             headless Chromium; reads axe-core from AXE_PATH and injects it into the page.
 * @deps       playwright (from NODE_PATH), axe-core (AXE_PATH), python3, node:fs, node:os, node:path,
 *             node:child_process, ../../desk/static/card-model.js.
 * @complexity two themes, three page states, one axe run each (a few hundred elements).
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
const VIEW = { width: 1360, height: 1000 };
const WAIT_MS = 8000;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-cards-a11y-'));
const home = path.join(tmp, 'home');
const mailRoot = path.join(tmp, 'mailbox');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ root, mail_root: mailRoot }));
process.env.DJINN_DESK_HOME = home;
const { cardMail, parseCard } = await import('../../desk/static/card-model.js');
const example = parseCard(fs.readFileSync(path.join(root, 'docs', 'CARD-FORMAT.md'), 'utf8')).card;
const mail = (from, text) => execFileSync('python3', [path.join(root, 'mail', 'deskmail.py'), 'send', '--from', from, '--to', 'desk'], { input: text, env: { ...process.env, DESK_MAIL_ROOT: mailRoot } });
mail('w1', cardMail({ ...example, card_id: 'w1/a11y-open' }));
mail('w2', cardMail({ ...example, card_id: 'w2/a11y-send', blocks_agent: false, title: 'To send' }));
mail('w3', cardMail({ ...example, card_id: 'w3/a11y-dismiss', blocks_agent: false, title: 'To dismiss' }));
mail('w4', '```desk-card\n{ "format": "desk-card/1", "card_id": "w4/x", "title": "broken", "questions": [] }\n```\n');

const { createDesk } = await import('../../desk/server/index.mjs');
const desk = createDesk({ repos: [] });
const info = await desk.start(0);
const browser = await chromium.launch();
const found = [];

/** Run axe on the main pane and keep each violation with where it was seen. */
async function audit(page, where) {
  await page.addScriptTag({ content: AXE });
  const r = await page.evaluate(async (tags) => {
    const res = await window.axe.run(document.getElementById('main'), { runOnly: { type: 'tag', values: tags } });
    return res.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 4).map((n) => `${n.target.join(' ')}: ${n.failureSummary.split('\n').slice(1, 2).join(' ').trim()}`), count: v.nodes.length }));
  }, TAGS);
  for (const v of r) found.push({ where, ...v });
}

try {
  for (const scheme of ['light', 'dark']) {
    // bypassCSP only so axe can be injected: the Desk's policy (rightly) refuses inline scripts.
    const ctx = await browser.newContext({ viewport: VIEW, colorScheme: scheme, bypassCSP: true });
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.accept());
    await page.goto(`http://127.0.0.1:${info.port}/#token=${info.token}`);
    await page.locator('#rail button', { hasText: 'Cards' }).click();
    await page.locator('.qcard').first().waitFor({ timeout: WAIT_MS });
    await audit(page, `${scheme}: open cards, nothing picked, a broken card`);
    if (scheme === 'dark') {
      const first = page.locator('section.card-group').first();
      await first.locator('.qcard').nth(0).locator('.q-option').first().click();
      await first.locator('.qcard').nth(1).locator('.q-option').nth(1).click();
      await page.locator('.card-bar-line', { hasText: 'Saved.' }).first().waitFor({ timeout: WAIT_MS });
      await audit(page, 'dark: answered, changed from the suggestion');
      await page.locator('.card-filters button', { hasText: 'All' }).click();
      await page.locator('section.card-group.sent').first().waitFor({ timeout: WAIT_MS });
      await audit(page, 'dark: All, with sent and dismissed cards');
    }
    if (scheme === 'light') {
      const first = page.locator('section.card-group').first();
      await first.locator('.qcard').nth(0).locator('.q-option').first().click();
      await first.locator('.qcard').nth(0).locator('textarea').fill('a note');
      await first.locator('.qcard').nth(1).locator('.q-option', { hasText: 'Something else' }).click();
      const send = page.locator('section.card-group', { hasText: 'To send' });
      await send.locator('.qcard').nth(1).locator('.q-option').nth(1).click();
      await page.locator('.card-bar-line', { hasText: 'Saved.' }).first().waitFor({ timeout: WAIT_MS });
      await audit(page, 'light: answered, changed from the suggestion, Something else waiting for words');
      await send.locator('button.send').click();
      await page.locator('.card-result').waitFor({ timeout: WAIT_MS });
      await page.locator('section.card-group', { hasText: 'To dismiss' }).locator('button', { hasText: 'Dismiss' }).click();
      await page.locator('.card-filters button', { hasText: 'All' }).click();
      await page.locator('section.card-group.sent').nth(1).waitFor({ timeout: WAIT_MS });
      await audit(page, 'light: All, with a sent and a dismissed card');
    }
    await ctx.close();
  }
} catch (e) {
  found.push({ where: 'run', id: 'crashed', impact: 'n/a', help: e.message, nodes: [], count: 0 });
} finally {
  await browser.close();
  await desk.stop();
}
for (const v of found) {
  console.log(`VIOLATION ${v.id} (${v.impact}) x${v.count} [${v.where}]: ${v.help}`);
  for (const n of v.nodes) console.log(`    ${n}`);
}
console.log(found.length ? `FAIL: ${found.length} violation group(s)` : 'PASS: no axe violations in any card state, light and dark');
process.exit(found.length ? 1 : 0);
