# Subagents

Rules for when Claude dispatches another agent to research something or to
write into a repo.

---

## Attribution is mandatory

**Any file an agent writes into a repo carries an attribution header naming the
model that produced it.**

```markdown
---
title: <what this is>
author: Claude Sonnet 5 (research agent)
date: <YYYY-MM-DD>
status: research, not yet reviewed
---

> Produced by an automated research agent running Claude Sonnet 5. Every
> factual claim below carries a source. Claims marked UNVERIFIED could not be
> confirmed and must not be used without checking.
```

**Why this is a hard rule.** Six months from now nobody can tell by looking
whether a document was researched, reviewed, or generated. Models differ in
reliability and in how they fail. A claim from a research agent that nobody has
checked is a different kind of object from a claim in a reviewed design doc,
and the file has to say which it is.

The `status` line matters as much as the model line. Unreviewed agent output
sitting in a repo without that label eventually gets treated as settled fact,
usually by the person who has forgotten where it came from.

Source files an agent writes carry the same information in their module doc
block, one line is enough: `Model: Claude Opus 5.5. Status: reviewed by
<reviewer> on <date>` or `Status: not yet reviewed`.

---

## Pick the model deliberately, and say which

State the model in the dispatch and in the output. Do not let it default.

Reasons to run research on a different model than the one holding the
conversation:

- **Independence.** A model reviewing or fact-checking its own output shares
  its own blind spots. The adversarial reviewer and the fact-checker should not
  be the same model that wrote the thing.
- **Cost.** Research that is mostly search and synthesis does not need the most
  expensive model available.
- **Diversity of failure.** Two models are unlikely to be confidently wrong in
  the same direction.

When the user names a model, use exactly that model and say so in the summary.

---

## Which model does what (team default)

This table is the team default. Edit it here, in one place, when the team
decides otherwise, and say why in the commit message. A project may override
a row in its own CLAUDE.md, out loud.

| Job | Model | Why |
|---|---|---|
| Writing code | Opus | Fewest bugs per change in our experience; correctness over cost. |
| Code review, every reviewer in the relay | Opus | A reviewer weaker than the author misses what the author missed. |
| Escalation, after Opus has coded and reviewed and the problem is still there | Fable | The strongest model, used when the others are stuck. |
| Web search, bulk reading, summarizing pages | Sonnet or Haiku | Search and reading do not need the most expensive model. Neither writes code, neither reviews code. |

Rules around the table:

- **Name the model on every dispatch.** A generic agent with no model set
  inherits the model of the session that spawned it. One session on the most
  expensive model once spawned about 100 agents on that same model just to
  read web pages, because the dispatch did not name a cheaper one.
- **Correctness over cheap and fast.** Never trade a review pass or a test for
  a cheaper model or a shorter run.

## Coordinator and workers: every brief carries a task id

When a coordinator session hands work to a worker session, the brief names a
**task id**, so the work log can say how long each piece took and what it
cost. A plan step's id is `<plan_id>:<step id>`, for example
`billing-api/2026-03-04-invoice-rounding:S2`; the plan approval mail lists
the commands with these filled in. Work outside a plan gets a short id the
coordinator picks, for example `billing-api/fix-flaky-payments`.

- The worker runs `djinn-desk work start <task-id>` before its first edit
  and `djinn-desk work done <task-id>` when it mails DONE
  (`djinn-desk work stop <task-id>` to park it unfinished).
- One task open per session at a time. Starting a second one warns and
  closes nothing.
- The log holds times, ids and names, never prompt text. The Desk's Work tab
  shows it.

## Research agents

Give a research agent:

- **Numbered research questions**, not a topic. "Research payment
  processors" produces a survey. Eight specific questions produce findings.
- **A source requirement.** Every claim carries a URL. Anything unverifiable is
  labeled UNVERIFIED rather than dropped or asserted.
- **The style rules of the destination repo.** The agent is writing into a
  linted repo and does not know the rules unless told. Paste the banned
  characters and phrases into the prompt.
- **An explicit output path.**
- **Permission to report gaps.** Say plainly that a short honest section beats
  a long confident one, and that "no evidence found" is a finding.

---

## Review before use

Agent output is a draft, never a deliverable. It goes into a `research/` or
`docs/research/` location, keeps its unreviewed status label, and moves only
after a human reads it.

Never fold agent research directly into customer-facing material without that
step.

---

## Do not dispatch without being asked

Subagents cost real money and can consume a lot of it quickly. Dispatch when
the user asks for it, or ask first. This is not a tool to reach for on your own
initiative.
