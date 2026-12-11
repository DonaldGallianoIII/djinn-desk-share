/**
 * The Team tab's CSV files: hours, tokens and tasks per person per week, and review
 * coverage per repo. Built from the data the page shows, so a download never differs from
 * the screen. Plain ES module: no DOM, no node imports.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: unreviewed; tested by tests/team.test.mjs
 *
 * @interacts  none; pure.
 * @deps       ./work-csv.js (the cell rule: quoting and the formula guard).
 * @complexity O(W * C), W person-week rows (or repos), C columns (14, or 11 for coverage).
 * @alloc      the CSV string.
 */
import { cell } from './work-csv.js';

const MS_PER_HOUR = 3600000;
const HOUR_DECIMALS = 2;
const COST_DECIMALS = 2;
const PERCENT = 100;
const PCT_DECIMALS = 1;

const hours = (ms) => (ms / MS_PER_HOUR).toFixed(HOUR_DECIMALS);
const pct = (n, of) => (of ? ((n / of) * PERCENT).toFixed(PCT_DECIMALS) : (0).toFixed(PCT_DECIMALS));

const WEEK_COLUMNS = [
  ['Week of (Monday UTC)', (w) => w.week], ['Person', (w) => w.person], ['Machines', (w) => w.machines.join('; ')],
  ['Active hours', (w) => hours(w.activeMs)], ['Wall hours', (w) => hours(w.wallMs)],
  ['Tasks done', (w) => w.tasksDone], ['Tasks', (w) => w.tasks], ['Calls', (w) => w.calls],
  ['Input tokens', (w) => w.tokens.input], ['Output tokens', (w) => w.tokens.output],
  ['Cache read tokens', (w) => w.tokens.cacheRead], ['Cache write tokens', (w) => w.tokens.cacheWrite],
  ['Est. cost USD (list price)', (w) => w.costUsd.toFixed(COST_DECIMALS)], ['Unpriced calls', (w) => w.unpricedCalls],
];

const COVERAGE_COLUMNS = [
  ['Repo', (c) => c.repo], ['Files', (c) => c.files], ['Human reviewed', (c) => c.reviewed], ['Changed since review', (c) => c.changed],
  ['Not reviewed', (c) => c.not_reviewed], ['Human reviewed %', (c) => pct(c.reviewed, c.files)], ['Branch', (c) => c.branch],
  ['Commit', (c) => c.head], ['Reported by', (c) => c.reportedBy], ['Machine', (c) => c.machine], ['Reported at', (c) => c.reportedAt],
];

function csv(columns, rows) {
  return [columns.map(([h]) => h), ...rows.map((r) => columns.map(([, f]) => f(r)))].map((l) => l.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** Hours, tokens and tasks per person per week (the `weeks` list of GET /api/team), RFC 4180 line ends. */
export function teamWeeksCsv(weeks) { return csv(WEEK_COLUMNS, weeks); }

/** Review coverage per repo (the `coverage` list of GET /api/team). */
export function teamCoverageCsv(coverage) { return csv(COVERAGE_COLUMNS, coverage); }
