/**
 * Build a demo workspace for screenshots and the first-hour walkthrough: a repo with two
 * worktrees, three plans (two overlap on one file), one uncommitted change in the second
 * worktree, some mail, and a few recorded edits.
 *
 * Usage:  node qa/fixtures/make-demo.mjs DIR     prints DIR/repo
 *
 * @interacts  writes DIR (repo, worktree, home); runs git and the Python mailbox.
 * @deps       node:child_process, node:fs, node:path.
 * @complexity a fixed handful of files.
 * @alloc      none retained.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(process.argv[2] || 'demo');
const here = path.dirname(fileURLToPath(import.meta.url));
const deskmail = path.resolve(here, '..', '..', 'mail', 'deskmail.py');
const repo = path.join(root, 'billing-api');
const wt2 = path.join(root, 'billing-api-docs');
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@example.invalid', '-C', cwd, ...a], { encoding: 'utf8' });
const write = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const block = (o) => '```plan-files\n' + JSON.stringify({ format: 'plan-files/1', repo: 'billing-api', ...o }, null, 2) + '\n```\n';

fs.mkdirSync(root, { recursive: true });
g(root, 'init', '-q', '-b', 'main', repo);
write(path.join(repo, 'src/money.py'), 'def round_cents(x):\n    return round(x, 2)\n');
write(path.join(repo, 'src/invoice.py'), 'from money import round_cents\n');
write(path.join(repo, 'src/export.py'), 'def to_csv(rows):\n    pass\n');
write(path.join(repo, 'README.md'), '# billing-api\n\nA demo service for the Djinn Desk walkthrough.\n');
g(repo, 'add', '.');
g(repo, 'commit', '-qm', 'demo: initial');
g(repo, 'worktree', 'add', '-q', '-b', 'Claude-Development-billing-api-docs', wt2);

write(path.join(repo, 'docs/plans/2026-11-21-invoice-rounding.md'), `# Invoice rounding

Totals are rounded in three places and disagree by a cent on half-cent amounts.
Move rounding into one helper and test the edge cases.

${block({ plan_id: 'billing-api/2026-11-21-invoice-rounding', agent: 'api-worker', mailbox: 'w1', branch: 'Claude-Development-billing-api-rounding', steps: [
  { id: 'S1', title: 'Round totals in one helper', files: [{ path: 'src/money.py', action: 'edit' }, { path: 'src/invoice.py', action: 'edit' }] },
  { id: 'S2', title: 'Tests for half-cent cases', files: [{ path: 'tests/test_money.py', action: 'create' }] },
] })}`);
write(path.join(repo, 'docs/plans/2026-11-21-export-csv.md'), `# CSV export

${block({ plan_id: 'billing-api/2026-11-21-export-csv', agent: 'export-worker', mailbox: 'w3', steps: [
  { id: 'S1', title: 'Write rows with the csv module', files: [{ path: 'src/export.py', action: 'edit' }] },
] })}`);
write(path.join(wt2, 'docs/plans/2026-11-21-docs-refresh.md'), `# Docs refresh

${block({ plan_id: 'billing-api/2026-11-21-docs-refresh', agent: 'docs-worker', mailbox: 'w2', branch: 'Claude-Development-billing-api-docs', steps: [
  { id: 'S1', title: 'Rewrite the README quick start', files: [{ path: 'README.md', action: 'edit' }] },
  { id: 'S3', title: 'Document invoice fields in docstrings', files: [{ path: 'src/invoice.py', action: 'edit' }] },
] })}`);
write(path.join(wt2, 'README.md'), '# billing-api\n\nWork in progress on the docs lane.\n');

const env = { ...process.env, DESK_MAIL_ROOT: path.join(process.env.DJINN_DESK_HOME || path.join(root, 'home'), 'mailbox') };
const mail = (from, to, text) => execFileSync('python3', [deskmail, 'send', '--from', from, '--to', to, text], { env });
mail('w1', 'lead', 'Plan saved: docs/plans/2026-11-21-invoice-rounding.md. Waiting on review.');
mail('w2', 'lead', 'Slice 1 done: README quick start rewritten. Verified: the commands in it run. One question: keep the old badge row?');
mail('lead', 'w2', 'Drop the badge row. Go on to S3 after the plan review comes back.');
execFileSync('python3', [deskmail, 'status', 'w2', 'Working on S1, README quick start'], { env });
console.log(repo);
