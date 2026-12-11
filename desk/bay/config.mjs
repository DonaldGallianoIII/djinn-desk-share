/**
 * The Test Bay config, `.djinn/bay.json` in a repo: load it, fill the defaults, and check every field,
 * failing with the field named in plain words (plan 2026-11-28-test-bay, step S5; open call 2: JSON, so
 * the Desk needs no YAML library).
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; tested by tests/bay-config.test.mjs on Linux
 *
 * Shape (templates/bay.json is the commented starter a repo copies):
 *   version        1
 *   static_checks  ["ruff check .", ...]       what a lane runs instead of tests
 *   groups         { name: { command, adapter, paths } }
 *                    command  the test command for this group; {tests} stands for the selected test ids
 *                             (required for a pytest group: the bay never appends files to a bare command)
 *                    adapter  "pytest" | "node": how touched files are captured (step S2)
 *                    paths    globs of the test files that belong to the group
 *   setup          a script path run once on the runner before tests, or null
 *   global_inputs  { glob: [group, ...] } or [{ glob, groups }]; "*" or no groups means every group
 *   age_check      { days, max_share } or false (open call 3)
 *   guard          { max_share, batch_max_share } (open call 4; batch_max_share: test runs over every
 *                  target as a share of one full suite, default 1, may be above 1)
 *   runners        { local: { slots, memory_max, startup_minutes },
 *                    ssh: { host, slots, startup_minutes },
 *                    "gcp-spot": { machine_type, region, zone, slots, hourly_usd, max_dollars,
 *                                  max_run_hours, startup_minutes, image } }
 *                    max_dollars 0 is allowed: no spend, so only a dry run gets past the budget check.
 * Machine-specific runner settings (an ssh host name, say) go in `.djinn/bay.local.json`, which git ignores, so a
 * host name never lands in a commit or a release: { "runners": { "ssh": { "host": "...", ... } } }. Each runner's
 * fields there are laid over bay.json's (a runner only in the local file is added). Only "runners" is allowed in it.
 * A lane worktree without its own local file uses the main worktree's (the .git file names it).
 * JSON has no comments, so any key that starts with "//" is a comment and is dropped on load, at any depth.
 * Unknown keys are errors, so a typo ("slot" for "slots") fails loudly instead of being ignored.
 *
 * @interacts  reads <repo>/.djinn/bay.json, <repo>/.djinn/bay.local.json (else the main worktree's), and a worktree's
 *             .git file to find the main worktree. Writes nothing. Callers: the bay command (S6), the lane hook's
 *             test command list (S4), the runners (S3), doctor (S8).
 * @deps       node:fs, node:path. No other imports.
 * @complexity O(G + I + R) per load: G groups, I global inputs, R runners; each is under 20 in practice.
 * @alloc      per call: the parsed JSON and one filled copy, returned. Nothing retained between calls.
 */
import fs from 'node:fs';
import path from 'node:path';

export const BAY_CONFIG = {
  version: 1,
  relPath: path.join('.djinn', 'bay.json'),
  localRelPath: path.join('.djinn', 'bay.local.json'),   // git-ignored machine settings, see the module block
  commentPrefix: '//',
  testsPlaceholder: '{tests}',
  adapters: ['pytest', 'node'],
  runnerNames: ['local', 'ssh', 'gcp-spot'],
  allGroups: '*',
  maxBytes: 1_000_000,             // a bay.json bigger than this is not a config
  defaults: {
    ageDays: 30,                   // open call 3
    ageMaxShare: 0.02,             // open call 3
    guardMaxShare: 0.6,            // open call 4
    guardBatchMaxShare: 1,         // a batch of more test runs than one full suite asks first
    localSlots: 4,
    localMemoryMax: '3G',          // the per slot cap the 09-30 crash taught us
    localStartupMinutes: 0,
    sshSlots: 4,
    sshStartupMinutes: 0.5,        // git bundles up, a fetch back
    spotSlots: 32,
    spotStartupMinutes: 3,         // boot from a baked image, plus the ssh path
    spotMaxRunHours: 3,            // open call 5: Google deletes the box after this even if the Desk dies
  },
};

const TOP_KEYS = ['version', 'static_checks', 'groups', 'setup', 'global_inputs', 'age_check', 'guard', 'runners'];
const GROUP_KEYS = ['command', 'adapter', 'paths'];
const RUNNER_KEYS = {
  local: ['slots', 'memory_max', 'startup_minutes'],
  ssh: ['host', 'slots', 'startup_minutes'],
  'gcp-spot': ['machine_type', 'region', 'zone', 'slots', 'hourly_usd', 'max_dollars', 'max_run_hours', 'startup_minutes', 'image'],
};
const MEMORY_RE = /^\d+(\.\d+)?[KMGT]?$/;
const GROUP_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** A config error that names the field, such as `runners.ssh.host`. */
export class BayConfigError extends Error {
  constructor(field, message, file) {
    super(`${file ? `${file}: ` : ''}${field}: ${message}`);
    this.name = 'BayConfigError';
    this.field = field;
    this.file = file || null;
  }
}

/** A copy of v with every "//" key removed, at any depth. */
function dropComments(v) {
  if (Array.isArray(v)) return v.map(dropComments);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (!k.startsWith(BAY_CONFIG.commentPrefix)) out[k] = dropComments(x);
    return out;
  }
  return v;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.trim() !== '';

function unknownKeys(obj, allowed, where, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push({ field: where ? `${where}.${k}` : k, message: `unknown field (allowed: ${allowed.join(', ')})` });
  }
}

function positiveInt(v, field, errors) {
  if (!Number.isInteger(v) || v < 1) errors.push({ field, message: `must be a whole number of 1 or more, got ${JSON.stringify(v)}` });
}

function nonNegative(v, field, errors) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) errors.push({ field, message: `must be a number of 0 or more, got ${JSON.stringify(v)}` });
}

function share(v, field, errors) {
  if (typeof v !== 'number' || !(v > 0 && v <= 1)) errors.push({ field, message: `must be a share above 0 and at most 1 (0.6 is 60%), got ${JSON.stringify(v)}` });
}

function stringList(v, field, errors) {
  if (!Array.isArray(v) || v.some((x) => !isStr(x))) errors.push({ field, message: 'must be a list of non-empty strings' });
}

function checkGroups(groups, errors) {
  if (!isObj(groups) || !Object.keys(groups).length) {
    errors.push({ field: 'groups', message: 'must name at least one test group, such as { "unit": { "command": "...", "adapter": "pytest" } }' });
    return;
  }
  for (const [name, g] of Object.entries(groups)) {
    const at = `groups.${name}`;
    if (!GROUP_NAME_RE.test(name) || name === BAY_CONFIG.allGroups) errors.push({ field: at, message: 'a group name uses letters, digits, dot, dash and underscore only' });
    if (!isObj(g)) { errors.push({ field: at, message: 'must be an object with command and adapter' }); continue; }
    unknownKeys(g, GROUP_KEYS, at, errors);
    if (!isStr(g.command)) errors.push({ field: `${at}.command`, message: 'is required: the command that runs this group\'s tests' });
    else if (g.adapter === 'pytest' && !g.command.includes(BAY_CONFIG.testsPlaceholder)) {
      // Without the placeholder the test files would be appended to whatever the command already names
      // (`pytest tests/` plus the files runs the whole folder): a silent full suite (P1 HIGH-3).
      errors.push({ field: `${at}.command`, message: `must contain ${BAY_CONFIG.testsPlaceholder} where the selected test files go, so a pytest group never runs more than the bay picked` });
    }
    if (!BAY_CONFIG.adapters.includes(g.adapter)) errors.push({ field: `${at}.adapter`, message: `must be one of ${BAY_CONFIG.adapters.join(', ')}, got ${JSON.stringify(g.adapter)}` });
    if (g.paths !== undefined) stringList(g.paths, `${at}.paths`, errors);
  }
}

function checkGlobalInputs(gi, groupNames, errors) {
  const known = (groups, at) => {
    const list = typeof groups === 'string' ? [groups] : groups;
    if (list === undefined) return;
    if (!Array.isArray(list) || list.some((x) => !isStr(x))) { errors.push({ field: at, message: 'must be a list of group names' }); return; }
    for (const g of list) if (g !== BAY_CONFIG.allGroups && !groupNames.has(g)) errors.push({ field: at, message: `names group "${g}", which is not in groups` });
  };
  if (Array.isArray(gi)) {
    gi.forEach((x, i) => {
      const at = `global_inputs[${i}]`;
      if (!isObj(x) || !isStr(x.glob)) { errors.push({ field: at, message: 'must be { "glob": "...", "groups": [...] }' }); return; }
      unknownKeys(x, ['glob', 'groups'], at, errors);
      known(x.groups, `${at}.groups`);
    });
  } else if (isObj(gi)) {
    for (const [glob, groups] of Object.entries(gi)) known(groups, `global_inputs.${glob}`);
  } else {
    errors.push({ field: 'global_inputs', message: 'must be { glob: [group, ...] } or a list of { glob, groups }' });
  }
}

function checkRunners(runners, errors) {
  if (!isObj(runners)) { errors.push({ field: 'runners', message: 'must be an object keyed by runner name' }); return; }
  for (const [name, r] of Object.entries(runners)) {
    const at = `runners.${name}`;
    if (!RUNNER_KEYS[name]) { errors.push({ field: at, message: `unknown runner (allowed: ${BAY_CONFIG.runnerNames.join(', ')})` }); continue; }
    if (!isObj(r)) { errors.push({ field: at, message: 'must be an object' }); continue; }
    unknownKeys(r, RUNNER_KEYS[name], at, errors);
    if (r.slots !== undefined) positiveInt(r.slots, `${at}.slots`, errors);
    if (r.startup_minutes !== undefined) nonNegative(r.startup_minutes, `${at}.startup_minutes`, errors);
  }
  const local = runners.local;
  if (isObj(local) && local.memory_max !== undefined && !(typeof local.memory_max === 'string' && MEMORY_RE.test(local.memory_max))) {
    errors.push({ field: 'runners.local.memory_max', message: `must look like "3G" or "512M", got ${JSON.stringify(local.memory_max)}` });
  }
  const ssh = runners.ssh;
  if (isObj(ssh) && !isStr(ssh.host)) errors.push({ field: 'runners.ssh.host', message: 'is required: the ssh host name or alias to run on' });
  const spot = runners['gcp-spot'];
  if (isObj(spot)) {
    const at = 'runners.gcp-spot';
    for (const k of ['machine_type', 'region']) if (!isStr(spot[k])) errors.push({ field: `${at}.${k}`, message: 'is required' });
    for (const k of ['zone', 'image']) if (spot[k] !== undefined && !isStr(spot[k])) errors.push({ field: `${at}.${k}`, message: 'must be a non-empty string' });
    if (typeof spot.hourly_usd !== 'number' || !(spot.hourly_usd > 0)) errors.push({ field: `${at}.hourly_usd`, message: 'is required: the box\'s hourly rate in dollars, from the pricing page (the estimate uses it as is, never a live price)' });
    // 0 is allowed and means no spend: every estimate is over budget, so bay run refuses it unless --dry-run.
    if (typeof spot.max_dollars !== 'number' || !Number.isFinite(spot.max_dollars) || spot.max_dollars < 0) {
      errors.push({ field: `${at}.max_dollars`, message: 'is required: the most one batch may cost, in dollars (0 means dry run only)' });
    }
    if (spot.max_run_hours !== undefined && (typeof spot.max_run_hours !== 'number' || !(spot.max_run_hours > 0))) {
      errors.push({ field: `${at}.max_run_hours`, message: 'must be a number of hours above 0' });
    }
  }
}

/**
 * Every problem in a parsed config (comments already dropped), as [{ field, message }]. Empty means good.
 *
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(G + I + R), see the module block.
 * @alloc      the returned error list.
 */
export function checkBayConfig(raw) {
  const errors = [];
  if (!isObj(raw)) return [{ field: '(top)', message: 'must be a JSON object' }];
  unknownKeys(raw, TOP_KEYS, '', errors);
  if (raw.version !== BAY_CONFIG.version) errors.push({ field: 'version', message: `must be ${BAY_CONFIG.version}, got ${JSON.stringify(raw.version)}` });
  if (raw.static_checks !== undefined) stringList(raw.static_checks, 'static_checks', errors);
  checkGroups(raw.groups, errors);
  const groupNames = new Set(isObj(raw.groups) ? Object.keys(raw.groups) : []);
  if (raw.setup !== undefined && raw.setup !== null && !isStr(raw.setup)) errors.push({ field: 'setup', message: 'must be a script path or null' });
  if (raw.global_inputs !== undefined) checkGlobalInputs(raw.global_inputs, groupNames, errors);
  if (raw.age_check !== undefined && raw.age_check !== false) {
    if (!isObj(raw.age_check)) errors.push({ field: 'age_check', message: 'must be { days, max_share } or false' });
    else {
      unknownKeys(raw.age_check, ['days', 'max_share'], 'age_check', errors);
      if (raw.age_check.days !== undefined) positiveInt(raw.age_check.days, 'age_check.days', errors);
      if (raw.age_check.max_share !== undefined) share(raw.age_check.max_share, 'age_check.max_share', errors);
    }
  }
  if (raw.guard !== undefined) {
    if (!isObj(raw.guard)) errors.push({ field: 'guard', message: 'must be { max_share, batch_max_share }' });
    else {
      unknownKeys(raw.guard, ['max_share', 'batch_max_share'], 'guard', errors);
      if (raw.guard.max_share !== undefined) share(raw.guard.max_share, 'guard.max_share', errors);
      const b = raw.guard.batch_max_share;
      if (b !== undefined && !(typeof b === 'number' && b > 0 && Number.isFinite(b))) errors.push({ field: 'guard.batch_max_share', message: `must be a number above 0 (1 is one full suite), got ${JSON.stringify(b)}` });
    }
  }
  if (raw.runners !== undefined) checkRunners(raw.runners, errors);
  return errors;
}

/** The checked config with every default filled. Local is always present; ssh and gcp-spot only when configured. */
function fill(raw) {
  const d = BAY_CONFIG.defaults;
  const r = raw.runners || {};
  const runners = {
    local: {
      slots: r.local?.slots ?? d.localSlots,
      memory_max: r.local?.memory_max ?? d.localMemoryMax,
      startup_minutes: r.local?.startup_minutes ?? d.localStartupMinutes,
    },
  };
  if (r.ssh) runners.ssh = { host: r.ssh.host, slots: r.ssh.slots ?? d.sshSlots, startup_minutes: r.ssh.startup_minutes ?? d.sshStartupMinutes };
  if (r['gcp-spot']) {
    const s = r['gcp-spot'];
    runners['gcp-spot'] = {
      machine_type: s.machine_type, region: s.region, zone: s.zone ?? null, image: s.image ?? null,
      slots: s.slots ?? d.spotSlots, hourly_usd: s.hourly_usd, max_dollars: s.max_dollars,
      max_run_hours: s.max_run_hours ?? d.spotMaxRunHours, startup_minutes: s.startup_minutes ?? d.spotStartupMinutes,
    };
  }
  const groups = {};
  for (const [name, g] of Object.entries(raw.groups)) groups[name] = { command: g.command, adapter: g.adapter, paths: g.paths ?? [] };
  return {
    version: raw.version,
    static_checks: raw.static_checks ?? [],
    groups,
    setup: raw.setup ?? null,
    global_inputs: raw.global_inputs ?? {},
    age_check: raw.age_check === false ? false : { days: raw.age_check?.days ?? d.ageDays, max_share: raw.age_check?.max_share ?? d.ageMaxShare },
    guard: { max_share: raw.guard?.max_share ?? d.guardMaxShare, batch_max_share: raw.guard?.batch_max_share ?? d.guardBatchMaxShare },
    runners,
  };
}

/**
 * Parse bay.json text into a filled config. `local`, when given, is { raw, file }: a parsed bay.local.json
 * ({ runners }) laid over the runners before the checks. An error in a runner field the local file sets, or in a
 * runner only the local file names, is reported against the local file. Throws BayConfigError naming the first bad field; `errors` on the thrown error
 * lists every one.
 *
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(B + G + I + R), B bytes of text.
 * @alloc      the parsed object and its filled copy, returned.
 */
export function parseBayConfig(text, file, local = null) {
  let raw;
  try { raw = JSON.parse(text); } catch (e) { throw new BayConfigError('(json)', `is not valid JSON: ${e.message}`, file); }
  raw = dropComments(raw);
  const localRunners = local && isObj(local.raw) && isObj(local.raw.runners) ? local.raw.runners : null;
  if (localRunners && isObj(raw)) raw = { ...raw, runners: withLocalRunners(raw.runners, localRunners) };
  const errors = checkBayConfig(raw);
  if (errors.length) {
    const [, name, key] = /^runners\.([^.]+)(?:\.(.+))?$/.exec(errors[0].field) || [];
    const fromLocal = localRunners && name && isObj(localRunners[name]) && (key === undefined ? true : key in localRunners[name] || !(local.bayRunners || {})[name]);
    const err = new BayConfigError(errors[0].field, errors.length > 1 ? `${errors[0].message} (and ${errors.length - 1} more)` : errors[0].message, fromLocal ? local.file : file);
    err.errors = errors;
    throw err;
  }
  return fill(raw);
}

/** The bay.json path of a repo's working tree. */
export function bayConfigFile(repo) { return path.join(repo, BAY_CONFIG.relPath); }

/**
 * Load a repo's bay.json, with its git-ignored bay.local.json laid over the runners. { exists: false, config: null,
 * file } when there is no bay.json; otherwise { exists: true, config, file, localFile } (localFile null when there is
 * none). A bad file throws BayConfigError with the field named.
 *
 * @interacts  reads <repo>/.djinn/bay.json and the local file (see loadLocal).
 * @deps       node:fs, node:path.
 * @complexity O(B + G + I + R), see parseBayConfig.
 * @alloc      the file text and the filled config, returned.
 */
export function loadBayConfig(repo) {
  const file = bayConfigFile(repo);
  const text = readConfigText(file);
  if (text === null) return { exists: false, config: null, file };
  const local = loadLocal(repo);
  if (local) {
    // Which runners bay.json itself names, so an error in a runner only the local file adds is put on the local file.
    try { const own = JSON.parse(text); local.bayRunners = isObj(own) && isObj(own.runners) ? own.runners : {}; } catch { local.bayRunners = {}; }
  }
  return { exists: true, config: parseBayConfig(text, file, local), file, localFile: local ? local.file : null };
}

/** A config file's text, or null when it does not exist. Throws BayConfigError when it is not a small regular file. */
function readConfigText(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  if (!stat.isFile()) throw new BayConfigError('(file)', 'is not a regular file', file);
  if (stat.size > BAY_CONFIG.maxBytes) throw new BayConfigError('(file)', `is ${stat.size} bytes, over the ${BAY_CONFIG.maxBytes} byte limit`, file);
  return fs.readFileSync(file, 'utf8');
}

/** The main worktree of a linked worktree, from its .git file ("gitdir: <main>/.git/worktrees/<name>"), or null. */
function mainWorktreeOf(repo) {
  let text;
  try { text = fs.readFileSync(path.join(repo, '.git'), 'utf8'); } catch { return null; }   // a folder, or no git
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return null;
  const gitdir = path.resolve(repo, m[1]);
  const parts = gitdir.split(path.sep);
  // <main>/.git/worktrees/<name>: three levels up is the main worktree.
  const linked = parts.length > 3 && parts[parts.length - 2] === 'worktrees' && parts[parts.length - 3] === '.git';
  return linked ? path.resolve(gitdir, '..', '..', '..') : null;
}

/**
 * The machine's local runner settings: <repo>/.djinn/bay.local.json, else the main worktree's. { raw, file } or null.
 * Only { "runners": { name: { field: value } } } is allowed; anything else throws BayConfigError naming the file.
 * @complexity O(B) bytes of the local file plus R runners.
 * @alloc      the parsed object.
 */
function loadLocal(repo) {
  const main = mainWorktreeOf(repo);
  for (const dir of main ? [repo, main] : [repo]) {
    const file = path.join(dir, BAY_CONFIG.localRelPath);
    const text = readConfigText(file);
    if (text === null) continue;
    let raw;
    try { raw = dropComments(JSON.parse(text)); } catch (e) { throw new BayConfigError('(json)', `is not valid JSON: ${e.message}`, file); }
    const errors = [];
    if (!isObj(raw)) errors.push({ field: '(top)', message: 'must be a JSON object: { "runners": { ... } }' });
    else {
      unknownKeys(raw, ['runners'], '', errors);
      if (raw.runners !== undefined && !isObj(raw.runners)) errors.push({ field: 'runners', message: 'must be an object keyed by runner name' });
      else for (const [name, r] of Object.entries(raw.runners || {})) if (!isObj(r)) errors.push({ field: `runners.${name}`, message: 'must be an object' });
    }
    if (errors.length) { const err = new BayConfigError(errors[0].field, errors[0].message, file); err.errors = errors; throw err; }
    return { raw, file };
  }
  return null;
}

/** bay.json's runners with the local file's laid over them, field by field; the checks then run on the result. */
function withLocalRunners(runners, local) {
  if (!isObj(local)) return runners;
  const out = isObj(runners) ? { ...runners } : {};
  for (const [name, r] of Object.entries(local)) out[name] = { ...(isObj(out[name]) ? out[name] : {}), ...r };
  return out;
}

/**
 * Every group's test command, for the lane hook (S4) to block. [{ group, command }].
 *
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(G).
 * @alloc      the returned list.
 */
export function testCommands(config) {
  return Object.entries(config?.groups || {}).map(([group, g]) => ({ group, command: g.command }));
}
