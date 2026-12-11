# Review, before and after code lands

## Blind review before the first live run

Before a tool touches anything real (a live site, a customer's machine, a
production database), a fresh agent with no conversation context reads the
code cold, with environment facts but none of the author's reasoning. Its
output goes to `docs/reviews/<name>-review-<date>.md` with the attribution
header, findings numbered by severity with `file:line` and a concrete
scenario each ("the modal steals focus mid-word; the next Enter fills the
form"). The disposition of every finding is recorded in the commit that adds
the file. Deferred items are listed with the reason, not dropped. Config
comments then cite the finding by number and date.

Model: see the team table in `AGENTS.md`.

## The review relay

For non-trivial changes, parallel specialist reviewers each read every
changed file in full plus the files it touches, with a skeptical
verification clause: trace the real code path before asserting; if a guard
stops your attack, say so and move on. Roles: bugs (leaks, races, error
handling), integration (callers, state sync, disposal chain), security and
senior review, format (a linter, nothing more), breaker (an attacker, not a
reviewer), and where relevant a forward-looking reviewer that flags only
decisions that would be expensive to undo later.

A synthesis reviewer deduplicates, resolves conflicts by reading the file,
ranks by severity (HIGH, MEDIUM, LOW), flags any changed file no reviewer
covered, and gives a one-line verdict: SHIP, FIX THEN SHIP, or ESCALATE.
Round two is scoped to the fix diffs plus blast radius. Three rounds maximum,
then a human. LOW never blocks. Future-facing findings are tracked as debt,
never block.

A first-pass checker runs before the rest on every relay: it reads the
project's known-bugs index (`../code/KNOWN-BUGS.md`) and checks each changed
file against each pattern mechanically. After a relay ships, a consolidator
proposes new index entries for HIGH and MEDIUM findings that are new and
generalizable, and marks re-triggered entries as recurring.

The implementation ships with Djinn Desk as the `djinn` plugin. Run it with
`/djinn:review`; every agent in it runs on Opus.

## What a reviewer looks for, in order

Design, then whether it does what the task said and nothing else, then
clarity, then tests that would fail on a wrong implementation, then
security and performance. Style belongs to the linter and the checkers, not
to a person. A PR over a few hundred lines is split before it is reviewed.

For code an agent wrote, add: imports resolve; no duplicated functionality;
no change outside the task (and, where a reviewed plan exists, no file
outside its accepted steps); tests assert behavior, not existence; the doc
block tags match the code.

## Two test lanes

**Iteration lane:** while editing, run only the tests that reference the
changed modules (a static selector over the diff), seconds to a few
minutes. **Landing lane:** the full suite once per commit-worthy item,
never per edit. The landing lane is the backstop for what the selector
misses; that is its job, so it is never skipped. Coverage-based selection
that under-attributes (a cached compile that never executes the traced
lines) is worse than no selection, because silent under-selection is the one
unacceptable direction.

## Hardware budget

Background work uses at most half of the machine's GPU memory and RAM while
someone is working at it. Never run parallel agents that each start a heavy
runtime; scope parallel reviewers to read-only tools and run anything that
executes code serially. Warn before anything that will spike. Override only
on explicit consent.

## Proactive performance callouts

When writing per-frame or per-request code, say what it costs and how to
throttle it before being asked. Does it need to run every frame? Every Nth?
Time-based? Name the allocation, the draw call, the upload, and the
mitigation in the conversation, even when minor.

## Session logs

A session that changed something leaves `docs/session-log-<date>.md` in
three parts: what was built, with versions; what went wrong and what each
failure taught, numbered, one cause each; and proof, a concrete run with
numbers. Findings about a third-party system go into a dated findings log
in the project's CLAUDE.md naming the capture or export each came from.

## File structure

No line limit and no token count, for files or for docs. Split a file when it
holds unrelated concerns, and keep one concern in one file however long it
runs. Splitting to hit a number was tried and failed: it cuts files that are
three lines over, and the pieces are harder to follow than the whole. Common
sense architecture decides. `../code/LEGIBILITY.md`
