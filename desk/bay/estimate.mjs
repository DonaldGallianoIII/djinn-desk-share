/**
 * The Test Bay estimate: how long a selected batch takes, and what it costs, on each configured runner
 * (plan 2026-11-28-test-bay, step S5). The coordinator shows this to the user before asking which runner.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-config.test.mjs on Linux
 *
 * Per runner:
 *   work      the sum of each selected test's last recorded duration_ms. A test with no recorded
 *             duration counts at its group's median (the median of the latest duration of every test in
 *             that group in the ledger); a group with no history uses the median over all tests; a ledger
 *             with no durations at all uses ESTIMATE.noHistoryMs and says so.
 *   minutes   startup_minutes + max(work / slots, longest single test). The plan says work divided by
 *             slots; the longest test is a floor on top of that, because one 20 minute test on 64 slots
 *             still takes 20 minutes.
 *   dollars   gcp-spot only: hourly_usd from bay.json times minutes / 60. The rate is from config, never a
 *             live price, and the line says so. local and ssh cost nothing the Desk can see: 0.
 * Spot also flags a batch over max_dollars or over max_run_hours (the box would be deleted mid run).
 *
 * @interacts  none; pure. Reads the ledger lines and selection rows it is given (shapes from step S1:
 *             ledger { test, group, ran_at, duration_ms, ... }, selection { test, group, run, ... }) and the
 *             filled config from ./config.mjs. Callers: the bay command (S6), the runners' estimate (S3).
 * @deps       none.
 * @complexity O(E + S + T log T): E ledger lines (thousands), S selected tests (up to about 2,400), T tests
 *             with a recorded duration (the sort for each median).
 * @alloc      per call: a latest-duration map over the ledger, one sorted list per group for its median, and
 *             the returned object. Nothing retained between calls.
 */

// Dogfood touch, 2026-11-28: a comment only, to prove a one file change selects only the tests that touched it.
export const ESTIMATE = {
  noHistoryMs: 1000,          // a test is guessed at one second when no test in the ledger has a duration
  msPerMinute: 60000,
  minutesPerHour: 60,
  rateNote: 'rate from bay.json, not a live price',
  freeNote: 'no charge the Desk can see',
  minuteDecimals: 1,
  dollarDecimals: 2,
};

const SPOT = 'gcp-spot';

/** The latest recorded duration per test, by ran_at (a later line wins a tie): Map test -> { ms, group }. */
function latestDurations(ledger) {
  const out = new Map();
  for (const e of ledger || []) {
    if (!e || typeof e.test !== 'string') continue;
    const ms = e.duration_ms;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) continue;
    const t = Date.parse(e.ran_at);
    const at = Number.isNaN(t) ? -Infinity : t;
    const prev = out.get(e.test);
    if (!prev || at >= prev.at) out.set(e.test, { ms, group: e.group || 'default', at });
  }
  return out;
}

/** Median of a non-empty list of numbers (mean of the middle two for an even count). */
function median(list) {
  const s = [...list].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function round(x, decimals) {
  const f = 10 ** decimals;
  return Math.round(x * f) / f;
}

/**
 * The work in a selection: total and longest milliseconds, and how many tests were guessed.
 *
 * @param selection  rows from select() (rows with run === false are skipped), or plain { test, group } rows
 * @param ledger     ledger lines, any order
 * @returns { tests, work_ms, longest_ms, guessed, no_history }
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(E + S + T log T), see the module block.
 * @alloc      the latest-duration map and per group lists, dropped on return.
 */
export function batchWork(selection, ledger) {
  const latest = latestDurations(ledger);
  const byGroup = new Map();
  for (const { ms, group } of latest.values()) {
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(ms);
  }
  const medians = new Map();
  for (const [g, list] of byGroup) medians.set(g, median(list));
  const all = [...latest.values()].map((x) => x.ms);
  const overall = all.length ? median(all) : null;
  const rows = (selection || []).filter((r) => r && r.run !== false);
  let work = 0;
  let longest = 0;
  let guessed = 0;
  for (const r of rows) {
    const id = typeof r === 'string' ? r : r.test;
    const group = (typeof r === 'object' && r.group) || 'default';
    let ms = latest.get(id)?.ms;
    if (ms === undefined) {
      guessed += 1;
      ms = medians.get(group) ?? overall ?? ESTIMATE.noHistoryMs;
    }
    work += ms;
    if (ms > longest) longest = ms;
  }
  return { tests: rows.length, work_ms: work, longest_ms: longest, guessed, no_history: overall === null };
}

/**
 * The estimate for one runner, from batchWork's result and that runner's filled config.
 *
 * @returns { runner, slots, startup_minutes, test_minutes, minutes, dollars, rate_usd_per_hour, note,
 *            over_budget, over_max_run, line }
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(1).
 * @alloc      the returned object.
 */
export function estimateRunner(name, work, runnerConfig) {
  const slots = runnerConfig.slots;
  const startup = runnerConfig.startup_minutes ?? 0;
  const testMinutes = Math.max(work.work_ms / slots, work.longest_ms) / ESTIMATE.msPerMinute;
  const minutes = startup + (work.tests ? testMinutes : 0);
  const out = {
    runner: name, slots, startup_minutes: startup, test_minutes: work.tests ? testMinutes : 0, minutes,
    dollars: 0, rate_usd_per_hour: null, note: ESTIMATE.freeNote, over_budget: false, over_max_run: false, line: '',
  };
  if (name === SPOT) {
    out.rate_usd_per_hour = runnerConfig.hourly_usd;
    out.dollars = runnerConfig.hourly_usd * minutes / ESTIMATE.minutesPerHour;
    out.note = ESTIMATE.rateNote;
    out.over_budget = out.dollars > runnerConfig.max_dollars;
    out.over_max_run = minutes > runnerConfig.max_run_hours * ESTIMATE.minutesPerHour;
  }
  const mins = round(minutes, ESTIMATE.minuteDecimals);
  const cost = name === SPOT ? `about $${round(out.dollars, ESTIMATE.dollarDecimals).toFixed(ESTIMATE.dollarDecimals)} (${out.note})` : out.note;
  const flags = [];
  if (out.over_budget) flags.push(`OVER BUDGET: max is $${runnerConfig.max_dollars}`);
  if (out.over_max_run) flags.push(`OVER THE ${runnerConfig.max_run_hours} HOUR HARD STOP: the box would be deleted mid run`);
  out.line = `${name}: ${mins} minutes on ${slots} slots, ${cost}${flags.length ? `. ${flags.join('. ')}` : ''}`;
  return out;
}

/**
 * The estimate for every configured runner, in config order (local first).
 *
 * @param selection  rows from select()
 * @param ledger     ledger lines
 * @param config     the filled config from loadBayConfig / parseBayConfig
 * @returns { tests, guessed, no_history, work_ms, runners: [estimateRunner result, ...] }
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(E + S + T log T + R), R runners (at most 3).
 * @alloc      the returned object.
 */
export function estimate(selection, ledger, config) {
  const work = batchWork(selection, ledger);
  const runners = Object.entries(config.runners).map(([name, rc]) => estimateRunner(name, work, rc));
  return { tests: work.tests, guessed: work.guessed, no_history: work.no_history, work_ms: work.work_ms, runners };
}
