# Feature workflow

Every feature, no exceptions.

## 1. Discuss

Agree on the design before writing code. Restate the goal, propose an approach,
name the tradeoffs, wait for a go-ahead. For anything bigger than a one-line
fix, the approach is a plan file under `docs/plans/` with a `plan-files`
block, reviewed step by step before code is written (`../CLAUDE.md`,
"Plan files").

Default to conversation, not delivery. Generate code when told to ("go",
"build it") or when the task is trivially simple.

## 2. Code

Implement on the development branch. One vertical slice at a time. Build it,
verify it in isolation, confirm it works, then start the next piece. Never
build A, B, and C in parallel and integrate at the end.

## 3. QA by human

`qa/human/<feature>.md`

A step-by-step script a person can follow without knowing the code. Numbered
steps, each with what to do and what they should see. Written so that a failure
can be reported as "step 14 did not match" and that is enough to act on.

Sections that have worked: the automated check first (the command), the
human checks (numbered, each with what to see), hardening that rides along
(check once), and what to send back (the exact lines to paste). A step that
could be blamed on the environment says so.

Include:
- The setup command and the URL or entry point
- A grayscale pass for anything with a palette, see `../code/ACCESSIBILITY.md`
- A keyboard-only pass for anything interactive
- A "known gaps" section at the end, stating what this feature does not do

## 4. QA by bot

`qa/bot/<feature>.*`

A scripted playthrough that drives the thing the way a human would, with
recorded inputs fed through the deterministic loop, asserting on observable
outcomes.

For a UI, the proven shape is a harness that drives the real built page
with a mocked backend, clicks through the flow, asserts the rules, and
writes every screenshot twice: color, and a per-pixel grayscale copy for the
color check ("does it still read"). In a desktop app the mock sits behind
the preload or IPC layer; for a browser app the same shape runs under
Playwright.

This step only applies where there is a deterministic loop to replay. A content
site or a static tool has nothing to record, and a bot script there would only
be re-testing the DOM that the programmatic tests already cover. **Skip it in
that case and say in the project's CLAUDE.md that it was skipped and why.**
Silent omission is the thing to avoid, not the omission itself.

## 5. Programmatic test

`tests/<feature>.test.*`

Unit and integration tests validating the logic directly.

Test the thing that would silently break. Content pipelines especially: a
config file with a syntax error does not crash, it just vanishes, and the page
renders empty with no complaint. Assert that content parses, that
cross-references resolve, and that required fields exist.

## 6. Ship gate

The reviewer's phase. The reviewer is the project owner unless the project's
CLAUDE.md names someone else. They run perf checks, bug hunting, and review
(`REVIEW.md`). Only then does the feature count as shipped and become
eligible to merge to `main`, and a human does that merge.

## Before presenting a feature as done

All required QA artifacts exist and pass. If one was skipped, that is stated
plainly along with the reason. "Done" means verified, not written.
