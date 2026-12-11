/**
 * The coordinator's lane list: which worktrees are lanes, kept outside every worktree.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: unreviewed; not yet wired (bay mark-lane in cli.mjs should call addLane)
 *
 * The lane hook (claude/hooks/guard-lane-tests.py) treats a session as a lane when its cwd is at or under
 * a path listed here. The file lives in the desk home (DJINN_DESK_HOME, else ~/.djinn-desk), not in the
 * worktree, so a lane cannot unmark itself by rewriting its own `.git` pointer or by sitting under a nested
 * `.git`. The `djinn-lane` marker in the worktree's git folder stays as a second signal.
 *
 * File: <desk home>/state/djinn-lanes.json, `{"version": 1, "lanes": ["/real/path", ...]}`. Paths are
 * real paths (symlinks resolved), sorted, with no duplicates. Written to a temp file in the same folder
 * and renamed over the old one, so the hook never reads half a file.
 *
 * @interacts  reads and writes <desk home>/state/djinn-lanes.json; the lane hook reads the same file.
 *             No caller yet: bay mark-lane (desk/bay/cli.mjs markLane) is the intended one.
 * @deps       node:fs, node:os, node:path.
 * @complexity O(L log L) per call, L listed lanes (one per live lane, tens).
 * @alloc      the parsed list and one temp file per write, renamed into place. Nothing retained.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LANES = {
  homeEnv: 'DJINN_DESK_HOME',
  homeFolder: '.djinn-desk',
  stateFolder: 'state',
  fileName: 'djinn-lanes.json',   // guard-lane-tests.py reads the same name (CONFIG["lane_list"])
  key: 'lanes',                   // guard-lane-tests.py CONFIG["lane_list_key"]
  version: 1,
};

/** The lane list's path for a desk home (default: DJINN_DESK_HOME, else ~/.djinn-desk). */
export function lanesFile(home = process.env[LANES.homeEnv] || path.join(os.homedir(), LANES.homeFolder)) {
  return path.join(home, LANES.stateFolder, LANES.fileName);
}

/** The listed lane paths, or [] when the file is missing or malformed (same reading as the hook). */
export function readLanes(file = lanesFile()) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  const list = data && typeof data === 'object' ? data[LANES.key] : null;
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && path.isAbsolute(p)) : [];
}

/** Write the list atomically: a temp file beside it, then rename. */
function writeLanes(file, lanes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = `${JSON.stringify({ version: LANES.version, [LANES.key]: [...new Set(lanes)].sort() }, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, file);
}

/** The real path of a worktree folder. Throws when it does not exist or is a filesystem root. */
function lanePath(worktree) {
  const real = fs.realpathSync(path.resolve(worktree));
  if (path.dirname(real) === real) throw new Error(`refusing to list a filesystem root as a lane: ${real}`);
  return real;
}

/** Add a worktree (its real path) to the lane list. Returns the lane path. */
export function addLane(worktree, file = lanesFile()) {
  const real = lanePath(worktree);
  const lanes = readLanes(file);
  if (!lanes.includes(real)) writeLanes(file, [...lanes, real]);
  return real;
}

/** Drop a worktree from the lane list (for unmarking, or when the lane's worktree is removed). Returns true when it was listed. */
export function removeLane(worktree, file = lanesFile()) {
  let real;
  try { real = fs.realpathSync(path.resolve(worktree)); } catch { real = path.resolve(worktree); }
  const lanes = readLanes(file);
  if (!lanes.includes(real)) return false;
  writeLanes(file, lanes.filter((p) => p !== real));
  return true;
}
