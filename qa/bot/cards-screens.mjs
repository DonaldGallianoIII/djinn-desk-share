/**
 * Drive the Cards tab in Chromium against a temp mailbox: two cards and one broken card arrive by mail; answer one
 * question with the suggestion and a note, one with a changed pick, leave one open; reload and check the picks held
 * (server drafts); Save and send a partial card and read the answer mail in the agent's inbox; answer and send the
 * second card by keyboard only (Tab, arrows, Enter). Screenshots in light, dark, greyscale and a 390 px phone width.
 * Fails on any page error.
 *
 * Model:  Claude Opus 5.5, 2026-12-10
 * Status: run on Linux (WSL), headless Chromium
 *
 * Usage:  NODE_PATH=<folder with playwright> node qa/bot/cards-screens.mjs [OUT_DIR]
 *
 * @interacts  makes a temp DESK_HOME and mail root under the OS temp dir and leaves them for the OS to clear (agents in
 *             this repo write no delete code); runs mail/deskmail.py; starts the Desk server in process; launches
 *             headless Chromium; writes PNGs to OUT_DIR (default docs/screens).
 * @deps       playwright (from NODE_PATH), python3, node:fs, node:os, node:path, node:child_process,
 *             ../../desk/static/card-model.js.
 * @complexity three cards, a dozen clicks, eight screenshots.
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
const out = path.resolve(process.argv[2] || path.join(root, 'docs', 'screens'));
const require = createRequire(path.join(process.env.NODE_PATH || '.', 'noop.js'));
const { chromium } = require('playwright');
const VIEW = { width: 1360, height: 1000 };
const PHONE = { width: 390, height: 844 };
const WAIT_MS = 8000;
const POLL_MS = 100;
const MAX_TABS = 40;   // Tab presses allowed to reach Save and send in the keyboard run

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-cards-qa-'));
const home = path.join(tmp, 'home');
const mailRoot = path.join(tmp, 'mailbox');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ root, mail_root: mailRoot }));
process.env.DJINN_DESK_HOME = home;
const { cardMail } = await import('../../desk/static/card-model.js');
const deskmail = path.join(root, 'mail', 'deskmail.py');
const mail = (from, text) => execFileSync('python3', [deskmail, 'send', '--from', from, '--to', 'desk'], { input: text, env: { ...process.env, DESK_MAIL_ROOT: mailRoot } });

const BIG = {
  format: 'desk-card/1', card_id: 'agent-1/2026-12-10-loads', title: 'Three calls on the cost fix', blocks_agent: true, repo: 'freight-app', revision: 1, intro: '',
  questions: [
    { id: 'q1', question: 'Count the loads covered over before the fix, on Test?', topic: 'Real data',
      what: 'When carrier D covered over carrier C, the old price stayed live, so load cost counted both carriers. Fixed and merged.',
      example: 'C accepted load 34 at $1,750, D covered it at $1,600. Cost read $3,350. After the fix it reads $1,600.',
      why_it_matters: 'Old loads with the double cost show wrong margins and could pay C for a load it did not haul.',
      suggestion: 'A read-only count with the test key: numbers only, no names, so you know how many to look at.',
      options: [{ key: 'A', label: 'Yes, count them, numbers only', what: '' }, { key: 'B', label: 'No, do not read Test', what: '' }], suggested: 'A', hint: '' },
    { id: 'q2', question: 'Fix the old loads now or after the next release?', topic: 'Real data',
      what: 'The fix stops new double costs. Old loads keep theirs until someone edits them.', example: 'Load 34 still reads $3,350 today.',
      why_it_matters: 'A margin report run before the cleanup counts the double cost.', suggestion: 'After the release, in one script, with a dry run first.',
      options: [{ key: 'A', label: 'After the release', what: 'One script, dry run first.' }, { key: 'B', label: 'Now', what: 'By hand, load by load.' }], suggested: 'A', hint: '' },
    { id: 'q3', question: 'Tell the carriers?', topic: 'Money and people',
      what: 'Carrier C was never paid twice; the double cost was only on our side.', example: 'No invoice went out with the $3,350.',
      why_it_matters: 'A mail to carriers about a bug they never saw invites questions.', suggestion: 'No mail; note it in the release notes.',
      options: [{ key: 'A', label: 'No mail, release notes only' }, { key: 'B', label: 'Mail the two carriers' }], suggested: 'A', hint: '' },
  ],
};
const SMALL = {
  format: 'desk-card/1', card_id: 'agent-2/2026-12-10-name', title: 'Name for the new report', revision: 1, intro: '', repo: '', branch: '', plan_id: '', blocks_agent: false,
  questions: [{ id: '1', question: 'What do we call the weekly margin report?', topic: '', what: 'A new report, one page, every Monday.',
    example: 'Subject line: "Margins, week 49".', why_it_matters: 'The name goes in the mail subject people filter on.',
    suggestion: '"Margins, week N": short and sorts by week.', options: [{ key: 'A', label: 'Margins, week N' }, { key: 'B', label: 'Weekly margin report' }], suggested: 'A', hint: '' }],
};
mail('agent-1', cardMail(BIG));
mail('agent-2', cardMail(SMALL));
mail('agent-3', '```desk-card\n{ "format": "desk-card/1", "card_id": "agent-3/x", "title": "broken", "questions": [] }\n```\n');

const { createDesk } = await import('../../desk/server/index.mjs');
const desk = createDesk({ repos: [] });
const info = await desk.start(0);
const base = `http://127.0.0.1:${info.port}`;
fs.mkdirSync(out, { recursive: true });
const failures = [];
const errors = [];
const check = (ok, what) => { if (!ok) failures.push(what); };
const browser = await chromium.launch();

async function open(ctx, scheme) {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${scheme}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${scheme} console: ${m.text()}`); });
  page.on('dialog', (d) => d.accept());   // Dismiss asks first
  await page.goto(`${base}/#token=${info.token}`);
  // With cards open, the Desk lands on the Cards tab by itself (owner's call, 2026-12-10).
  if (scheme === 'light') check(await page.locator('#rail button[aria-current="page"]', { hasText: 'Cards' }).waitFor({ timeout: WAIT_MS }).then(() => true, () => false), 'the Desk lands on Cards when cards are open');
  await page.locator('#rail button', { hasText: 'Cards' }).click();
  await page.locator('h1', { hasText: 'Cards' }).waitFor({ timeout: WAIT_MS });
  await page.locator('.qcard').first().waitFor({ timeout: WAIT_MS });
  return page;
}
const until = async (page, fn, what) => {
  const end = Date.now() + WAIT_MS;
  while (Date.now() < end) { if (await fn()) return true; await page.waitForTimeout(POLL_MS); }
  failures.push(`timed out: ${what}`);
  return false;
};
const grey = (page) => page.addStyleTag({ content: 'html { filter: grayscale(1); }' });
const SHOT_MAX_H = 4000;    // tallest full-length screenshot, in CSS pixels
const SHOT_CHROME_H = 160; // top bar and status bar around the scrolling main pane
/** The main pane scrolls on its own, so a full shot grows the viewport to its height first, then puts it back. */
async function shot(page, name, full = true) {
  const size = page.viewportSize();
  if (full) {
    const h = await page.evaluate(() => document.getElementById('main').scrollHeight);
    await page.setViewportSize({ width: size.width, height: Math.min(h + SHOT_CHROME_H, SHOT_MAX_H) });
  }
  await page.screenshot({ path: path.join(out, name) });
  if (full) await page.setViewportSize(size);
}
const big = (page) => page.locator('section.card-group', { hasText: BIG.title });
const q = (page, n) => big(page).locator('.qcard').nth(n);
const replies = (name) => { const d = path.join(mailRoot, 'mail', `to-${name}`); return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.md')) : []; };

try {
  const ctx = await browser.newContext({ viewport: VIEW, colorScheme: 'light' });
  let page = await open(ctx, 'light');
  check(await page.locator('.card-filters button', { hasText: 'Open (4)' }).count() === 1, 'filter reads Open (4)');
  check((await page.title()).startsWith('(4) '), 'tab title carries the open count');
  check(await q(page, 0).locator('.q-pill', { hasText: 'OPEN' }).count() === 1, 'Q1 starts OPEN');
  check(await q(page, 0).locator('.q-status', { hasText: 'Not answered yet.' }).count() === 1, 'Q1 says Not answered yet.');
  check(await q(page, 0).locator('.q-suggested', { hasText: 'suggested' }).count() === 1, 'the suggested option says so in words');
  check(await page.locator('.card-error', { hasText: 'agent-3' }).count() === 1, 'the broken card is listed as ERROR');
  await shot(page, 'cards-open-light.png');
  await grey(page);
  await shot(page, 'cards-open-grayscale.png');
  await ctx.close();

  const ctx2 = await browser.newContext({ viewport: VIEW, colorScheme: 'light' });
  page = await open(ctx2, 'light-2');
  await q(page, 0).locator('.q-option', { hasText: 'Yes, count them' }).click();
  await q(page, 0).locator('textarea').fill('Numbers only, and the date range too.');
  await q(page, 1).locator('.q-option', { hasText: 'Now' }).click();
  await until(page, async () => (await big(page).locator('.card-bar-line', { hasText: 'Saved.' }).count()) === 1, 'the card bar says Saved.');
  check(await q(page, 0).locator('.q-pill', { hasText: 'ANSWERED' }).count() === 1, 'Q1 turns ANSWERED');
  check(await q(page, 1).locator('.q-flag', { hasText: 'CHANGED FROM SUGGESTED' }).isVisible(), 'Q2 shows CHANGED FROM SUGGESTED');
  check(await q(page, 0).locator('.q-flag').isHidden(), 'Q1 (the suggestion) shows no changed flag');
  check(await big(page).locator('button.send', { hasText: '1 not answered goes back as later' }).count() === 1, 'Save and send names the partial send');
  await shot(page, 'cards-answered-light.png');
  await grey(page);
  await shot(page, 'cards-answered-grayscale.png');
  // The drafts live on the server: a reload shows the same picks.
  await page.reload();
  await page.locator('#rail button', { hasText: 'Cards' }).click();
  await page.locator('.qcard').first().waitFor({ timeout: WAIT_MS });
  check(await q(page, 1).locator('input[value="B"]').isChecked(), 'after reload Q2 still has Now picked');
  check(await q(page, 0).locator('textarea').inputValue() === 'Numbers only, and the date range too.', 'after reload the Q1 note is still there');

  await big(page).locator('button.send').click();
  await until(page, async () => (await page.locator('.card-result', { hasText: 'sent to agent-1' }).count()) === 1, 'the page says the card was sent');
  await until(page, async () => replies('agent-1').length === 1, 'the answer mail lands in agent-1');
  const reply = replies('agent-1').length ? fs.readFileSync(path.join(mailRoot, 'mail', 'to-agent-1', replies('agent-1')[0]), 'utf8') : '';
  check(/"choice": "A"[\s\S]*"note": "Numbers only/.test(reply), 'reply carries Q1 A with its note');
  check(/"id": "q2",\s*"choice": "B"/.test(reply), 'reply carries Q2 B');
  check(/"id": "q3",\s*"choice": "later"/.test(reply), 'reply carries Q3 as later');
  check(await page.locator('.card-filters button', { hasText: 'Open (1)' }).count() === 1, 'Open drops to 1 after the send');

  // Keyboard only: into agent-2's first option, arrow to B, Tab on to Save and send, Enter.
  const small = page.locator('section.card-group', { hasText: SMALL.title });
  await small.locator('input[type=radio]').first().focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  let reached = false;
  for (let i = 0; i < MAX_TABS && !reached; i++) {
    await page.keyboard.press('Tab');
    reached = await page.evaluate(() => (document.activeElement && document.activeElement.textContent || '').startsWith('Save and send'));
  }
  check(reached, 'Tab reaches Save and send');
  await page.keyboard.press('Enter');
  await until(page, async () => replies('agent-2').length === 1, 'the keyboard-sent answer lands in agent-2');
  const reply2 = replies('agent-2').length ? fs.readFileSync(path.join(mailRoot, 'mail', 'to-agent-2', replies('agent-2')[0]), 'utf8') : '';
  check(/"choice": "B"/.test(reply2), 'keyboard run sent option B');

  await page.locator('.card-filters button', { hasText: 'All' }).click();
  await page.locator('section.card-group.sent').first().waitFor({ timeout: WAIT_MS });
  check(await page.locator('section.card-group.sent .badge', { hasText: 'SENT' }).count() === 2, 'All shows both sent cards marked SENT');
  check(await page.locator('section.card-group.sent .card-meta', { hasText: 'from the Desk page' }).count() === 2, 'All says both went out from the Desk page');
  await shot(page, 'cards-all-light.png');
  await grey(page);
  await shot(page, 'cards-all-grayscale.png');
  await ctx2.close();

  // A fresh card for the dark and phone looks.
  mail('agent-1', cardMail({ ...BIG, card_id: 'agent-1/2026-12-10-loads-2' }));
  const dark = await browser.newContext({ viewport: VIEW, colorScheme: 'dark' });
  page = await open(dark, 'dark');
  await q(page, 1).locator('.q-option', { hasText: 'Now' }).click();
  await shot(page, 'cards-dark.png');
  // A new card redraws the rail's count; keyboard focus on a tab button must survive it (walk 2026-12-10 found it lost).
  await page.locator('#rail button', { hasText: 'Plans' }).focus();
  const before = await page.locator('#rail button', { hasText: 'Cards' }).locator('.count').textContent();
  mail('agent-2', cardMail({ ...SMALL, card_id: 'agent-2/2026-12-10-name-2' }));
  await until(page, async () => (await page.locator('#rail button', { hasText: 'Cards' }).locator('.count').textContent()) !== before, 'the rail count rises when a card arrives');
  check(await page.evaluate(() => (document.activeElement.textContent || '').startsWith('Plans')), 'keyboard focus stays on its tab button across a rail redraw');
  await dark.close();
  // Review fixes (2026-12-10): card ids a.b and a_b must not share radios; Take every suggestion hands focus to Send.
  mail('agent-4', cardMail({ ...SMALL, card_id: 'agent-4/a.b', title: 'Twin one' }));
  mail('agent-4', cardMail({ ...SMALL, card_id: 'agent-4/a_b', title: 'Twin two' }));
  const twins = await browser.newContext({ viewport: VIEW, colorScheme: 'light' });
  page = await open(twins, 'twins');
  const one = page.locator('section.card-group', { hasText: 'Twin one' });
  const two = page.locator('section.card-group', { hasText: 'Twin two' });
  await two.locator('.q-option', { hasText: 'Weekly margin report' }).click();
  // Take every suggestion on the other twin, by keyboard: it picks A there, and focus lands on that card's Send.
  await one.locator('button', { hasText: 'Take every suggestion' }).focus();
  await page.keyboard.press('Enter');
  await until(page, async () => one.locator('input[value="A"]').isChecked(), 'Take every suggestion picks A in twin one');
  check(await page.evaluate(() => document.activeElement.classList.contains('send')), 'after Take every suggestion by keyboard, focus is on Save and send');
  check(await two.locator('input[value="B"]').isChecked(), 'twin two keeps B: cards with ids a.b and a_b do not share radios');
  // Dismiss twin two: it leaves Open, agent-4 is told, and All shows it as DISMISSED.
  const before4 = replies('agent-4').length;
  await two.locator('button', { hasText: 'Dismiss' }).click();
  await until(page, async () => replies('agent-4').length === before4 + 1, 'the dismiss mail lands in agent-4');
  const newest4 = replies('agent-4').sort().at(-1);
  check(!!newest4 && fs.readFileSync(path.join(mailRoot, 'mail', 'to-agent-4', newest4), 'utf8').includes('"choice": "dismissed"'), 'the dismiss mail carries choice dismissed');
  await page.locator('.card-filters button', { hasText: 'All' }).click();
  const gone = page.locator('section.card-group.sent', { hasText: 'Twin two' });
  await gone.first().waitFor({ timeout: WAIT_MS }).catch(() => {});
  check(await gone.locator('.badge', { hasText: 'DISMISSED' }).count() >= 1, 'All shows the dismissed card as DISMISSED');
  await gone.first().scrollIntoViewIfNeeded();
  await grey(page);
  await page.screenshot({ path: path.join(out, 'cards-dismissed-grayscale.png') });
  await twins.close();
  const phone = await browser.newContext({ viewport: PHONE, colorScheme: 'light', isMobile: true });
  page = await open(phone, 'phone');
  await shot(page, 'cards-phone.png', false);
  await phone.close();
} catch (e) {
  failures.push(`crashed: ${e.stack || e.message}`);
} finally {
  await browser.close();
  await desk.stop();
}
failures.push(...errors);
console.log(failures.length ? `FAIL\n${failures.join('\n')}` : `PASS: card screenshots in ${out}`);
process.exit(failures.length ? 1 : 0);
