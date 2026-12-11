# Plan files and plan reviews

Model:  Claude Opus 5.5, 2026-11-21
Status: matches desk/server/plans.mjs (formats plan-files/1 and plan-files/2, plan-review/1)

## The plan file (written by the agent)

Save the plan as `docs/plans/<date>-<slug>.md` in the repo or worktree where the work will happen. Write it for people first: goal, approach, steps, risks, what done means. Then add exactly one fenced block whose language is `plan-files`. Its body is JSON.

Two formats load. **Write new plans in format 2.** Format 1 still loads and is reviewed the same way, but the Desk can show only step titles and file paths for it.

## Format 2: stages, steps, files (`plan-files/2`)

A plan is stages; a stage is steps; a step is files. The Desk shows the plan as a document: the goal and non-goals, then each stage as a heading with its run mode (a word and a glyph: "⇉ PARALLEL" or "→ SERIES") and why, then each step with its text, test, size, agent and depends-on, then its files. A file row opens like an accordion to show what changes in it and the code sketch.

```
{
  "format": "plan-files/2",
  "plan_id": "billing-api/2026-11-21-invoice-rounding",
  "agent": "api-worker",
  "mailbox": "w1",
  "goal": ["Totals are rounded in three places and disagree by a cent.", "", "One helper, tested."],
  "non_goals": ["No change to stored amounts."],
  "stages": [
    { "id": "A", "title": "Helper and its tests", "run": "parallel",
      "why": "Parallel: no shared files. S2 writes tests against the helper's documented name.",
      "agents": ["w1", "w2"],
      "steps": [
        { "id": "S1", "title": "Round totals in one helper",
          "summary": ["Add `round_cents` to money.py, half-up to the cent.", "", "**Why.** Three call sites disagree."],
          "test": "tests/test_money.py passes; grep finds no other round(",
          "size": "small", "agent": "w1", "depends_on": [],
          "files": [
            { "path": "src/money.py", "action": "edit",
              "change": "New `round_cents(x)` helper; the old inline round goes.",
              "sketch": { "lang": "diff", "code": ["-    return round(x, 2)", "+    return round_cents(x)"] } } ] },
        { "id": "S2", "title": "Tests for half-cent cases", "summary": "...", "test": "...", "agent": "w2",
          "files": [ { "path": "tests/test_money.py", "action": "create", "change": "New file." } ] } ] },
    { "id": "B", "title": "Callers", "run": "series", "why": "Series: S3 needs S1's helper.",
      "steps": [ { "id": "S3", "title": "Invoice calls the helper", "summary": "...", "test": "...", "depends_on": ["S1"],
                   "files": [ { "path": "src/invoice.py", "action": "edit", "change": "..." } ] } ] }
  ]
}
```

Any text field marked *text* below takes one string or a list of lines (joined with newlines). Lists of lines are easier to write inside JSON. Text marked *markdown* is rendered: paragraphs, headings, lists, pipe tables, fenced code, `code`, **bold**, *italic*, links.

| Field | Required | Rule |
|---|---|---|
| `format` | yes | exactly `plan-files/2` |
| `plan_id`, `agent`, `mailbox` | yes | as in format 1 |
| `repo`, `branch`, `worktree` | no | shown on the card |
| `goal` | yes | *markdown*: what the plan is for, in plain words |
| `non_goals` | no | list of one-line strings |
| `stages` | yes | non-empty list; top-level `steps` is an error in format 2 |
| `stages[].id` | yes | unique within the plan (A, B, C reads well) |
| `stages[].title` | yes | one line |
| `stages[].run` | yes | `series` or `parallel` |
| `stages[].why` | yes | *text*: one or two sentences: why series or parallel ("parallel: no shared files", "series: S3 needs S1's endpoint") |
| `stages[].agents` | no | the lanes or agents that run the stage (list, or one name) |
| `stages[].steps` | yes | non-empty list |
| `stages[].coordinate` | no | list of `{ "path", "steps", "via", "how" }`: how two or more parallel steps that write one file take turns. `steps` names 2 or more steps of this stage, each of which lists `path`; `via` is the mailbox they use; `how` (*text*) says who touches the file first. See "Marks" |
| `steps[].id` | yes | unique across the whole plan (not just the stage); kept across revisions |
| `steps[].title` | yes | one line |
| `steps[].summary` | yes | *markdown*: what and why, plain words, open calls included |
| `steps[].test` | yes | *text*: how it is proven |
| `steps[].size` | no | text, for example "small" or "Medium. About 300 lines." |
| `steps[].agent` or `steps[].lane` | no | who builds it |
| `steps[].depends_on` | no | list of step ids; each must exist and not be the step itself |
| `files[].path`, `files[].action`, `files[].to` | yes | as in format 1; a path may appear once per step |
| `files[].change` | yes | *markdown*: what changes in this file, in plain words |
| `files[].sketch` | no | `{ "lang": "js", "code": <text> }`: a short code sketch or diff. With `"lang": "diff"` the + and - lines are marked |

Every validation error starts with `line N:`, the line in the plan file where the bad stage, step, file or field begins.

## Format 1 (`plan-files/1`)

```
{
  "format": "plan-files/1",
  "plan_id": "billing-api/2026-11-21-invoice-rounding",
  "agent": "api-worker",
  "mailbox": "w1",
  "repo": "billing-api",
  "branch": "Claude-Development-billing-api-rounding",
  "steps": [
    { "id": "S1", "title": "Round totals in one helper",
      "files": [ { "path": "src/money.py", "action": "edit" },
                 { "path": "src/invoice.py", "action": "edit" } ] },
    { "id": "S2", "title": "Tests for half-cent cases",
      "files": [ { "path": "tests/test_money.py", "action": "create" } ] }
  ]
}
```

| Field | Required | Rule |
|---|---|---|
| `format` | yes | exactly `plan-files/1` |
| `plan_id` | yes | `<repo>/<date>-<slug>`, stable across revisions |
| `agent` | yes | the agent's name; live edits from the same agent are not flagged against its own plan |
| `mailbox` | yes | where the review mail goes |
| `repo`, `branch`, `worktree` | no | shown on the card |
| `steps[].id` | yes | unique within the plan, kept across revisions so verdicts carry over |
| `steps[].title` | yes | one line |
| `steps[].files[].path` | yes | relative to the repo root; no `..`, not absolute |
| `steps[].files[].action` | yes | `create`, `edit`, `delete`, or `rename` (a rename adds `"to"`) |

A block that fails any rule shows on the Plans panel as ERROR with every problem listed, each with its line. It is never silently skipped.

## Moving a plan from format 1 to format 2

1. Change `format` to `plan-files/2`. Add `goal` (and `non_goals` if the plan has them).
2. Group the steps into `stages` in build order. For each stage, pick `series` or `parallel` and say why in `why`. Two steps that edit the same file are not parallel.
3. Keep every step `id`, and every file `path` under the same step. Those two are the review keys: the sidecar stores verdicts as `steps.<id>.files.<path>`, the same in both formats.
4. Move each step's text from the prose into `summary`, write `test`, and give each file a `change` line (a `sketch` where it helps).
5. Check it: the Plans panel lists any error with its line.

What happens to marks already made. The rewrite changes the block, so its hash changes.
- **Review not yet sent** (`status: in_review`): every verdict and comment stays where the step id and path still match, and the round stays the same. The page says the plan text changed while you were marking.
- **Review already sent**: the usual new round (below). Accepts carry over, denials go back to pending with the old comment shown.

A step id or path that is renamed in the rewrite loses its marks. Keep them.

## The review sidecar (written by the Desk)

Next to the plan: `docs/plans/<date>-<slug>.review.json`.

```
{
  "format": "plan-review/1",
  "plan_id": "billing-api/2026-11-21-invoice-rounding",
  "plan_sha256": "<hash of the block the review is about>",
  "reviewer": "local user",
  "round": 1,
  "revision": 14,
  "updated_at": "2026-11-21T21:04:11.000Z",
  "status": "in_review",
  "overall_comment": "Good split.",
  "steps": {
    "S1": { "verdict": "accept", "comment": "",
            "files": { "src/money.py":   { "verdict": null, "comment": "" },
                       "src/invoice.py": { "verdict": "deny", "comment": "docs-worker plan S3 owns this file." } } },
    "S2": { "verdict": null, "comment": "Add the negative-amount case.", "files": {} }
  }
}
```

- `verdict` is `accept`, `deny`, or `null` (pending). In an accepted step, a file that is not denied counts as accepted.
- `status` goes `in_review`, then `sent` (the reviewer pressed Send to agent), then `done` (Close plan). Done plans drop out of the overlap view.
- `revision` rises on every save. A save that carries an older revision is refused, so two tabs cannot overwrite each other.
- **Changed before sending.** When the block changes while the review is still `in_review`, every mark is kept where the step id and path still match, and the round does not change.
- **New round.** When the agent changes the block after the review was sent, the hash no longer matches and round goes up by one. Accepted verdicts carry over where the step id and path still match. Denied ones go back to pending, with the old verdict and comment kept as `previous_verdict` and `previous_comment`.

## What the agent does with it

On the review mail, read the sidecar. Build only accepted steps and files. Answer every comment. Revise the denied parts in the plan (same `plan_id`, same step ids where the step survives), save it, and wait for the next round.

## Marks

Four marks. **INT-** is inside this plan's stage; **EX-** is external, from another plan or outside the plan (the owner, 2026-11-26). The glyph says the scope, a double border says conflict.

- **INT-OVERLAP (⇄):** two steps of this plan can run at the same time and write the same file, and the stage's `coordinate` list names that file and both steps. The mark shows the mailbox and the `how`.
- **INT-CONFLICT (⊠, double border):** the same, with no `coordinate` entry for the pair, or one of the two steps deletes or renames the file (coordination cannot save a file the other step removes). Fix it by running the steps in series or adding a `coordinate` entry.
- **EX-OVERLAP (▲):** another open plan in the same repo names the same file.
- **EX-CONFLICT (◆, double border):** the file is uncommitted in another worktree of the repo, or another agent edited it in the last two minutes (from the live edit hook).

Two steps **can run at the same time** when all three hold: they are in the same stage and it runs `parallel`; neither reaches the other through `depends_on`, directly or through a chain; and they have different agents (`agent` or `lane`; a step with neither is its own agent). Steps in different stages never run together. Format 1 plans have no stages, so they get no INT- marks.

```
"coordinate": [
  { "path": "desk/static/app.js", "steps": ["S3", "S4"], "via": "w2",
    "how": "S3 edits drawStep first and mails w2 when it is saved; S4 starts its part after that mail." }
]
```

When the review is sent, each agent's mail lists its shared files: an INT-OVERLAP line with the mailbox and the `how`, or an INT-CONFLICT line telling it to wait for the revised plan.
