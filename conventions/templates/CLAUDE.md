# <ProjectName>, project guide

> **First instruction:** read this whole file before responding to any request.
> Conventions: the team conventions folder. Deviations are marked below.

<One paragraph: what this project is and who it is for.>

---

## Project-specific context

### What this is
<The goal. What "done" eventually looks like.>

### Tech stack
<Languages, frameworks, key dependencies, and why if the choice is unusual.>

### Architecture
<How the codebase is organized. The one or two ideas someone has to hold in
their head to navigate it.>

### Key patterns
<How state is managed. Where content lives. Anything a newcomer would get wrong
by guessing.>

### Current focus
<What is being actively worked on right now.>

### Off limits
<Files or systems not to touch without explicit permission.>

### Reviewer
<Who holds the ship gate and merges to main for this project. Default: the
project owner.>

---

## Layout

```
<tree of the folders that matter, one line each on what lives there>
docs/plans/        plan files with a plan-files block, plus their .review.json sidecars
docs/known-bugs/   INDEX.md plus one detail file per entry. See code/KNOWN-BUGS.md.
qa/human/          step-by-step scripts
qa/bot/            harness with mock backend and grayscale screenshots, where a loop exists
```

---

## Commands

```bash
<dev>          # run it locally
<build>        # production build
npm run voice      # style check, fails on em dashes and machine register
npm run docblocks  # fails on missing doc block tags
npm run test       # programmatic tests
npm run check      # the full gate. Run before every commit.
```

---

## Rules specific to this project

<Anything that is true here and not universal. Examples:

- Never commit customer data. No production database dumps, no exported
  customer lists.
- Status colors are semantic. The "overdue" color is never decorative.
- Money is integer cents everywhere. A float in a money path is a bug.
- All icons are hand-authored SVG. Render and inspect the PNG before
  committing.

Delete this section if there is nothing. Do not pad it.>

---

## Deviations from the conventions

<State each one and why. Silent divergence is what this section exists to
prevent. Delete the section if there are none.

Example:

*Deviation:* no `qa/bot/` step. This is a documentation site with no
simulation loop or recorded input to replay, so a bot playthrough would only
re-test the DOM that the programmatic tests already cover. Reinstate if an
interactive tool lands here.>

---

## Status

<Where things actually stand. What is real, what is placeholder, what is
assumed and needs confirming. Keep this honest; it is the first thing read
after a gap. Present tense only; history goes in docs/history.md.>
