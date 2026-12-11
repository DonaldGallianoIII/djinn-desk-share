/**
 * Work rows as CSV, and the CSV cell rule team-csv.js reuses. Shared by the page (Download CSV builds the file from the rows on screen,
 * so it holds exactly what is shown) and the server's GET /api/work.csv (for scripts).
 * Plain ES module: no DOM, no node imports.
 *
 * Model:  Claude Opus 5.5, 2026-11-22
 * Status: blind reviewed once (Opus, 2026-11-22), findings fixed; tested by tests/desk-server.test.mjs
 *
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(R * C), R rows, C = 29 columns.
 * @alloc      the CSV string.
 */
const MS_PER_MIN = 60000;
const MIN_DECIMALS = 1;
const COST_DECIMALS = 4;
const DEFAULT_CHARS_PER_TOKEN = 4;   // the server sends its CHARS_PER_TOKEN; this is only the fallback

/** A task's kind for the CSV: the plan id, else the id before its last ':' or '/' (as worklog-join.mjs kindOf). */
function kindOf(r) {
  if (r.kind !== 'task') return '';
  if (r.plan) return r.plan;
  const cut = Math.max(r.id.lastIndexOf(':'), r.id.lastIndexOf('/'));
  return cut > 0 ? r.id.slice(0, cut) : r.id;
}

/** Columns: [header, (row, states) => value]. The page's columns plus the token breakdown. CPT names the ratio. */
const COLUMNS = [
  ['State', (r, st) => (st[r.state] || {}).word || r.state], ['Kind', (r) => (r.kind === 'session' && r.outside ? 'session outside tasks' : r.kind)],
  ['Task or session', (r) => r.id], ['Task kind', (r) => kindOf(r)], ['Person', (r) => r.user], ['Agent', (r) => r.who], ['Repo', (r) => r.repo], ['Branch', (r) => r.branch],
  ['Plan', (r) => r.plan], ['Step', (r) => r.step], ['Start', (r) => r.start], ['Stop', (r) => r.stop],
  ['Active minutes', (r) => (r.activeMs / MS_PER_MIN).toFixed(MIN_DECIMALS)], ['Wall minutes', (r) => (r.wallMs / MS_PER_MIN).toFixed(MIN_DECIMALS)],
  ['Open minutes', (r) => (r.openMs / MS_PER_MIN).toFixed(MIN_DECIMALS)], ['Shared with another task', (r) => (r.overlapped ? 'yes' : 'no')],
  ['Calls', (r) => r.calls], ['Input tokens', (r) => r.tokens.input], ['Output tokens', (r) => r.tokens.output],
  ['Cache read tokens', (r) => r.tokens.cacheRead], ['Cache write tokens', (r) => r.tokens.cacheWrite],
  ['Est. cost USD', (r) => r.costUsd.toFixed(COST_DECIMALS)], ['Unpriced calls', (r) => r.unpricedCalls],
  ['Reads (Read, Grep, Glob)', (r) => r.reads.count], ['Distinct files read', (r) => r.reads.files], ['Repeat reads', (r) => r.reads.repeats],
  ['Approx tokens read (text result chars / CPT)', (r) => r.reads.approxTokens], ['Image or PDF reads (not in tokens)', (r) => r.reads.nonText], ['Top files read', (r) => r.reads.top.map(([f, n]) => `${f} (${n})`).join('; ')],
];

/** One CSV cell. A cell a spreadsheet would run as a formula (=, +, -, @, tab, CR first) gets a leading quote mark. */
export function cell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The rows as CSV with RFC 4180 line ends. `states` maps a state key to { word } (WORK_STATES on the server);
 * `charsPerToken` names the ratio in the read tokens header. */
export function workCsv(rows, states, charsPerToken = DEFAULT_CHARS_PER_TOKEN) {
  return [COLUMNS.map(([h]) => h.replace('CPT', String(charsPerToken))), ...rows.map((r) => COLUMNS.map(([, f]) => f(r, states)))].map((l) => l.map(cell).join(',')).join('\r\n') + '\r\n';
}
