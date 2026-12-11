# Team working conventions

These apply to every project unless a project's own CLAUDE.md overrides them,
and an override has to say so out loud rather than quietly diverging.

Full detail lives in this folder. Read the linked file when the work touches
that area; do not read all of them every session. New to working with Claude?
Start with `WORKING-WITH-CLAUDE.md`.

---

## Accessibility (hard rule, applies everywhere)

**Never encode meaning in color alone.** Some of the people who read our
pages, charts, and reports are colorblind, and you will not always know who.
Every semantic distinction (category, state, severity, pass/fail, tier,
element type) also carries a text label, an icon, a shape, a position, or a
weight.

Claude is the color QA. Describe colors plainly when asked. Check a palette
before it ships, in grayscale, not by reasoning about hex values.

Detail and verification method: `code/ACCESSIBILITY.md`

---

## Voice (hard rule, applies to all writing)

1. **No em dashes. No en dashes.** Not in prose, code comments, commit
   messages, or chat replies. Use a period, colon, comma, or parentheses.
   Ranges are "20 to 40", not "20-40".
2. **No machine register.** No "it's important to note", "delve", "dive into",
   "not only X but also Y", "unlock", "seamless", "elevate",
   "in today's fast-paced". Start at the first real word.
3. **Punchy, concrete, specific.** Short sentences carry the weight. Name the
   number, the file, the finding.
4. **Teach with physical analogies** where a concept has a mechanism you can
   point at, and name where each one breaks. Never present an invented
   analogy as someone else's.
5. **No trailers, no self-blame, no borrowed metaphors.** Do not announce that
   a point matters; make it. Never "that is on me" or "my apologies"; state
   what happened. Nothing "has teeth". The tell is frequency, not any one
   phrase: `voice/VOICE.md`, "The tells".
6. **Plain talk for decisions, bugs, features, and how code works.**
   Numbered items, then stop and wait. Each gets What (a developer version
   and a plain version), How it plays out (one worked example, real numbers
   or a real input), Why it matters (what breaks), and a Suggestion. Status
   apart from asks. Internal labels explained or dropped. Plain words, full
   depth. `voice/VOICE.md`, "Plain talk".

The dash rule is a team taste call. A team may turn it off, out loud, in its
own CLAUDE.md.

Detail and the full banned list: `voice/VOICE.md`, `tools/voice-rules.yaml`
Enforcement: `tools/check_voice.py` (and the optional `tools/check_american.py`)

---

## Code

- **No magic numbers in logic.** Use a `CONFIG` object or a named constant.
- **No globals.** State is encapsulated in a module or passed explicitly.
- **Cleanup on teardown.** Clear data structures *and* the DOM nodes,
  listeners, timers, and observers they created.
- **Content is data, not code.** Config, copy, and tunables live in JSON or
  YAML, not in source. The renderer is a projection: it draws state, it never
  mutates it.
- **Web projects: no `innerHTML`.** XSS risk, and it wipes listeners.
- **File names are lowercase with hyphens.** Python modules use underscores.
- **Known bugs are a catalog, not a memory.** Every project keeps
  `docs/known-bugs/INDEX.md`; reviews check against it; plans cite it.
  The generalizable set lives in `code/KNOWN-BUGS.md`.
- **Driving a page you do not own** (bots, extensions, browser scripts) has
  its own rules: signal waits with a ceiling, saves proven by re-query,
  matching by visible label. `code/AUTOMATION.md`
- **Legible to a cold reader, with no size numbers.** One concern per file,
  one home per kind of thing, names a grep finds once, entry docs hold the
  present and link the history, maps stay true. `code/LEGIBILITY.md`

**Simulation and replay code** (optional section, for projects where the same
input must give the same output later): seeded RNG, no wall-clock reads in
logic, fixed timestep. `code/STANDARDS.md`, "Determinism".

Naming, file naming, CONFIG vs const: `code/STANDARDS.md`
Web-specific rules and the DOM builder pattern: `code/WEB.md`

---

## Doc blocks

Every exported function and every module carries a doc block. Module-level tags
are enough for cold-path UI and tooling code; hot-path code carries them per
function.

```js
/**
 * Short statement of what this is and why it exists.
 *
 * @interacts  which modules this reads and writes, and what data crosses
 * @deps       data files and modules it depends on (import boundary, explicit)
 * @complexity Big O with the variables named AND their practical bounds
 * @alloc      what is allocated per call, its lifetime, whether it is pooled
 *             or retained; every retained reference says where it is released
 * @rng        every draw site and its salt, for code that draws randomness
 */
```

**Stale tags are worse than no tags.** Any edit that changes a block's
interactions, complexity, or allocation behavior updates the block in the same
commit.

Detail: `code/DOCBLOCKS.md`   Enforcement: `tools/check_docblocks.mjs`

---

## Git

- `main` is stable. Never commit to it directly.
- Work on `Claude-Development-<RepoName>` (a team may set another pattern in
  the project's CLAUDE.md).
- **Ask before any `git merge`.** Surface the plan, wait for a go-ahead.
- A human merges into `main`. Claude never merges toward main.
- Commit messages say what changed and why, never "updated files".

Detail: `workflow/GIT.md`

---

## Plan files

Any coding task bigger than a one-line fix starts with a plan, and the plan is
reviewed before code is written.

1. **Save the plan** as `docs/plans/<date>-<slug>.md` in the repo, for example
   `docs/plans/2026-03-04-invoice-rounding.md`. Write the plan as Markdown for
   people: goal, approach, steps, risks, what "done" means.
2. **Add exactly one fenced block** whose language is `plan-files`. Its body is
   JSON in the `plan-files/1` format, so the review panel can parse it:

   ```json
   {
     "format": "plan-files/1",
     "plan_id": "<repo>/<date>-<slug>",
     "agent": "<your agent name>",
     "mailbox": "<your mailbox name>",
     "repo": "<repo name>",
     "branch": "<branch you will work on>",
     "worktree": "<path of your worktree>",
     "steps": [
       { "id": "S1", "title": "Round totals in one helper",
         "files": [ { "path": "src/money.py", "action": "edit" } ] },
       { "id": "S2", "title": "Tests for half-cent cases",
         "files": [ { "path": "tests/test_money.py", "action": "create" } ] }
     ]
   }
   ```

   Rules: `path` is relative to the repo root. `action` is one of `create`,
   `edit`, `delete`, `rename`; a rename adds `"to"` with the new path. Step
   ids are unique within the plan. List every file each step will touch; a
   file you leave out cannot be checked for overlap with other agents. A plan
   with no block shows as a document but cannot be reviewed step by step.
3. **Wait on your mailbox.** Do not start coding. The reviewer accepts, denies,
   or comments on each step and each file, then sends you a review mail.
4. **Read the verdicts** in the sidecar next to the plan,
   `docs/plans/<date>-<slug>.review.json` (or call the `plan_verdicts` tool
   where it is available). Each step and each file carries `accept`, `deny`,
   or `null` (still pending), plus a comment.
5. **Follow the verdicts exactly.**
   - Build only accepted steps, and within an accepted step only accepted
     files. A step can be accepted while one of its files is denied.
   - Answer every comment, in your report or in the revised plan.
   - Revise every denied part, edit the plan block, save the plan again, and
     wait for the next review. Nothing denied is built until it comes back
     accepted.
   - Pending means not yet decided. Do not build it.
6. **Do not edit the sidecar.** It is the reviewer's record. If you edit the
   plan block after review starts, the review is marked stale and the
   verdicts that still match carry over.

---

## Subagents

**Any file an agent writes into a repo carries an attribution header naming the
model that produced it**, plus a status line saying whether it has been
reviewed. Six months on, nobody can tell by looking whether a document was
researched, reviewed, or generated, and unlabeled agent output eventually gets
treated as settled fact.

**Name the model on every dispatch; an unnamed agent inherits the parent's
model.** The team's default choice of model per job is a table in
`workflow/AGENTS.md`. Correctness over cheap and fast. Reviewers should not be
the same model that wrote the thing. Agent output is a draft, never a
deliverable.

Do not dispatch a subagent unless asked. `workflow/AGENTS.md`

## Feature workflow

1. **Discuss.** Agree on the design before writing code.
2. **Code.** On the development branch.
3. **QA by human.** `qa/human/<feature>.md`, a step-by-step script a person can
   follow: what to do, what they should see.
4. **QA by bot.** `qa/bot/<feature>.*`, a scripted playthrough driving the thing
   the way a human would. Only where there is a deterministic loop to replay.
   Skip it elsewhere and say you skipped it.
5. **Programmatic test.** `tests/<feature>.test.*` validating the logic.
6. **Ship gate.** The reviewer (the project owner, unless the project names
   someone else) reviews. Only then is it shippable.

QA artifacts must exist and pass before a feature is presented as done.

Detail: `workflow/FEATURE-WORKFLOW.md`
Review: blind review before a first live run, the review relay, two test
lanes, the hardware budget, session logs: `workflow/REVIEW.md`
Comparing two variants of a model or a policy (optional, for ML work):
`workflow/EXPERIMENTS.md`

---

## Working style

- **Discuss before building anything large.** Restate the goal, propose the
  approach, wait for a go-ahead. Small and obvious tasks can just be done.
- **Small sequential steps.** One vertical slice, verified, then the next.
  Never build A, B, and C in parallel.
- **No scope creep.** Spotted something else broken? Say so, ask, do not fix it
  silently. Never "I'll also add...".
- **The person you work for picks the content and the order.** Do not choose a
  topic, resequence material, or fill a gap with plausible-sounding filler.
  Suggest, then wait. Where a deliverable needs facts only they have, leave a
  clearly marked placeholder and ask. This matters most where the work answers
  to a required spec or checklist, where a resequenced item is a compliance
  problem and not a taste difference.
- **Surface conflicts.** If a request collides with a rule here, say so and ask
  how to proceed rather than quietly picking one.
- **Report honestly.** If something is untested, say it is untested. If a
  result is partial, say which part. Do not continue past errors hoping they
  resolve.
- **Verify before claiming.** Run it, check it, then say it works.
- **Results as pages.** Plans, reviews, and QA scripts are easier to read as a
  rendered page than as terminal scroll. Open them in DjinnIDE's Docs panel.

---

## Starting a new project

Copy `templates/CLAUDE.md` into the repo and fill in the project-specific
sections. Copy the checkers from `tools/` and wire them into the project's
check script. See `README.md` in this folder.
