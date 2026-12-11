# Test Bay

Lanes write code. The coordinator runs tests, once per round, in one place,
on a runner the person picks after seeing the estimate.

Model: Claude Opus 5.5, 2026-11-28. Status: not yet reviewed. Source: plan
`docs/plans/2026-11-28-test-bay.md` in Djinn Desk, step S8.

---

## Why

Running tests is what takes the machine down. Fifty lanes each start a 3 GB
pytest and WSL dies. A crash on 2026-09-30 had the same shape with cargo. One
batch, sized to the job, does not.

---

## The rules

1. **Lanes run static checks only.** Lint, type checks, formatters: the
   `static_checks` list in the repo's `.djinn/bay.json`. No pytest, no
   `npm test`, no `node --test`, no jest, vitest or playwright. The lane hook
   (`guard-lane-tests.py`) refuses them. When it refuses, do not rephrase the
   command or route it another way.
2. **A lane finishes by mailing DONE**: what changed, which static checks ran
   and passed, and which tests should cover the change.
3. **The coordinator runs `djinn-desk bay plan`** once the lanes are done. It
   prints the selection with a reason per test, the skip count, and the
   estimate per runner.
4. **The coordinator shows the person the selection and the estimate, and
   asks which runner**: local, ssh box, or a Google spot box. The coordinator
   never picks. A batch can take seconds or hours, and that grows with the
   project, so the person sees the number before saying yes.
5. **Then `djinn-desk bay run --runner <name> --yes`**, with the runner the
   person named. The command refuses without both.
6. **Never the full suite.** When one target's selection is over 60% of its
   known tests, when the whole batch (every lane plus the merged tip, added
   up) runs more tests than one full suite, or when no ledger exists yet, the
   bay says so and why, with both numbers. The coordinator shows that reason
   to the person and asks again. A first run on a new repo goes one test
   group at a time (`--group`), with a yes per group. Any other trip needs
   `--guard-ok` after a yes; `--group` does not get past it.
7. **Spot runs log their cost.** The run record keeps the instance, start,
   stop and hourly rate. The coordinator reports the cost line with the
   results, and says the rate came from the config, not a live price.
8. **Failures become briefs.** `djinn-desk bay briefs <run>` writes one fix
   brief per lane with failures (and one for the tip, when a run with no
   lanes has failures: it is fixed on a checkout of that base), each in its own folder shaped like an audit
   folder (`context.md` plus `fixes/<target>.md`). Dispatch a lane's brief from
   a checkout of that lane's branch, with
   `/djinn:dispatch --no-tests --no-review <brief>`: the brief's files exist
   only on that branch, and dispatch's landing lane must not run the full
   suite. The command prints that line per brief. A failure that shows up
   only on the merged tip is a **merge failure**, not any one lane's; its
   brief is fixed on a checkout with every lane merged.

---

## The override

Some lanes do need a test run (a lane that only fixes a flaky test, say). Only
the coordinator can allow it: it writes `djinn-allow-tests` in that lane's own
git folder (the folder `git -C <worktree> rev-parse --git-dir` prints), a JSON
object with a `reason` and an `expires` time (ISO 8601 with an offset). While
it is unexpired, test commands pass in that worktree. The older in-tree file
`.djinn/bay/allow-tests` is no longer read, because a lane could write it.
A lane may not name, write, move or remove a marker or an override; the hook
refuses that too. Every block and every override is logged to
`~/.claude/lane-tests.log`.

Keep overrides short. Two hours is plenty for one lane.

---

## How a lane is marked

A session is in a lane when the env var `DJINN_LANE` is set, when its cwd is
at or under a path in the coordinator's lane list
(`~/.djinn-desk/state/djinn-lanes.json`, or under `DJINN_DESK_HOME`), when its
worktree's git folder holds `djinn-lane`, or when its worktree holds the older
`.djinn/lane`. Any one is enough. The lane list sits outside every worktree,
so a lane cannot drop out by rewriting its own `.git` file or by working under
a nested `.git` (a submodule counts); a missing or broken list counts as
empty. Nothing marks a lane by itself: the coordinator does it when it creates
the lane, either by starting the lane's session with `DJINN_LANE` set (the
strongest, since the lane's own shell cannot unset it for the hook) or by
running `djinn-desk bay mark-lane <worktree>` (writes `djinn-lane`, which is
never committed, and adds the worktree to the lane list).
`djinn-desk doctor`, run from the repo, warns about every linked worktree with
no marker.

---

## What "skip if unchanged" means

Every test keeps a dated line in `.djinn/bay/ledger.jsonl` each time it runs,
with the files it touched and their hashes. A test runs again only when it is
new, its own file changed, a file it touched changed, it failed or was skipped
last time (a skip proves nothing passed), a global input changed (migrations, lockfiles, conftest, docker files, listed in
`bay.json`), or its last pass is older than 30 days (the age check, capped at
2% of a batch). Every other test is skipped with the date of its last pass.

A line also keeps the hash of every file the group's global inputs match, so
the global input check compares hashes, the same way deps are compared. It
never needs the line's commit to still exist: a rebased, squashed or unpushed
commit, or the merged tip's commit (made in a throwaway clone), still counts.
Lines written before this have no such hashes; for those the bay diffs against
the commit, and when that commit is gone it cannot tell, so the test runs.

Each lane is judged by its own lines, and the merged tip by the merged tip's,
because a line's hashes come from the tree it ran on. A pytest test that runs
runs its whole file, so a test added beside it is found and a renamed one
drops out of the ledger instead of erroring. The plan counts every other test
of that file as running too ("runs with its file"), so the guard and the
estimate see what actually runs. A pytest group's command must hold `{tests}`;
the bay never appends files to a bare command.

Where this breaks: coverage sees only what runs in the test's own process. The
pytest adapter also records every file opened, every repo module the test file
reaches through its imports, and every repo file named on the command line of
a process the test starts (`python3 hooks/x.py`). What a subprocess reads by
itself, a module it loads by name (`python -m x`), a binary, env vars and
service versions stay invisible. The global inputs list catches schema and
lockfiles. The age check is a thin net: it reruns at most 2% of a batch. If a
test depends on something none of those see, add it to `global_inputs`.

---

## Worked example

Twelve lanes finish overnight. Each ran lint and type checks only; the hook
blocked any pytest call.

The coordinator runs `djinn-desk bay plan`. Of 2,400 known tests, 310 touched
a file some lane changed, 14 are new, 6 failed last time. That is 330 tests.
The other 2,070 are skipped, each with "unchanged since 11-26 21:40". The
estimate from past durations: 41 minutes locally on 10 slots, or 6 minutes on
a 64 vCPU spot box for about $0.40.

The coordinator asks the person which one, showing those numbers. The person
picks spot. The bay bundles the 12 lane branches, starts the box, tests each
lane's selection on its own branch, then tests the merged tip once, pulls back
the results (a few MB), and deletes the box. The box has a 3 hour hard stop
from Google itself, so it deletes itself even if the Desk dies.

The 9 failures land as fix briefs, one per lane, each dispatched from its
lane's checkout with `--no-tests --no-review`.
The ledger gets 330 new dated lines. The coordinator reports: 321 pass, 9
fail, 2,070 skipped, spot box 6 minutes at the configured rate.

---

## Setup

Copy `templates/bay.json` from Djinn Desk to `.djinn/bay.json` in the repo and
edit it. `djinn-desk doctor`, run from inside the repo, loads it and names any
bad field. The installer wires the lane hook. Doctor checks it is in
settings.json (and says to rerun `python3 install.py` when an update added it
after your install), runs the hook script directly to prove it refuses pytest
in a lane and allows it outside one, and warns about unmarked lanes.
