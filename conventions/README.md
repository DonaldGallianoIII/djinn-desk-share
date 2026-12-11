# Conventions

How this team writes and builds. One place, so every project agrees and no
repo has to reinvent the rules.

`CLAUDE.md` here is the compact ruleset. The subfolders hold the detail, read
on demand rather than every session. `WORKING-WITH-CLAUDE.md` is the one-page
guide for a new hire.

```
CLAUDE.md                     The rules, compact. This is what gets loaded everywhere.
WORKING-WITH-CLAUDE.md        Nine practices for working with Claude, one example each.
voice/VOICE.md                How writing should sound, the tells, plain talk for decisions.
code/STANDARDS.md             Naming, CONFIG vs const, file naming, determinism.
code/DOCBLOCKS.md             The @interacts/@deps/@complexity/@alloc format.
code/ACCESSIBILITY.md         The color rule and how to actually verify it.
code/WEB.md                   Web-specific: no innerHTML, the DOM builder pattern.
code/KNOWN-BUGS.md            The known-bug catalog: index plus detail, and the generalizable entries.
code/known-bugs/              One file per bug type per language.
code/AUTOMATION.md            Driving a page you do not own: signal waits, label anchoring, the human gate.
code/LEGIBILITY.md            A repo a cold reader can navigate: one concern per file, true maps, no size numbers.
workflow/AGENTS.md            Subagent attribution, the team's model table, research briefs.
workflow/GIT.md               Branches, merge policy, commit messages.
workflow/FEATURE-WORKFLOW.md  Discuss, code, QA, test, ship gate.
workflow/REVIEW.md            Blind review, the review relay, test lanes, hardware budget, session logs.
workflow/EXPERIMENTS.md       Optional pack for ML teams: paired comparisons, A/A noise floor, McNemar.
tools/                        The checkers that enforce this, ready to copy.
templates/CLAUDE.md           Starter file for a new project.
```

## How projects pick this up

**Automatically.** The Djinn Desk installer adds a marked block to
`~/.claude/CLAUDE.md` that imports these rules, and Claude Code loads that file
in every project on the machine. Nothing to configure per repo.

To confirm it is wired up, open `~/.claude/CLAUDE.md` and look for the block
between `claude-harness:start` and `claude-harness:end`, or run
`harness doctor`.

**Per project**, add a line near the top of the repo's own `CLAUDE.md`:

```markdown
> Conventions: the team conventions folder. Deviations are marked below.
```

That line is not required for loading. It is there so a human reading the repo
knows where the rules came from.

## Overriding

A project may override any rule here, but the override has to be explicit and
say why. Silent divergence is the thing this folder exists to prevent.

Write it in the project's CLAUDE.md like this:

```markdown
*Deviation from conventions:* no `qa/bot/` step. This is a documentation site
with no simulation loop or recorded input to replay, so a bot playthrough
would only re-test the DOM that the programmatic tests already cover.
```

## The checkers

`tools/` holds the working checkers. They are meant to be copied into a repo,
not run from here, so each project can tune its own rule list.

| Tool | What it fails on |
|---|---|
| `check_voice.py` | em dashes, en dashes, curly quotes, machine register, spoken slang |
| `check_docblocks.mjs` | missing module block, missing tags, undocumented exports |
| `check_american.py` (optional) | British spellings, by curated word list |

Wiring them in, for a Node project:

```jsonc
// package.json
"scripts": {
  "voice": "python3 tools/check_voice.py",
  "docblocks": "node tools/check_docblocks.mjs",
  "check": "npm run voice && npm run docblocks && npm run test && npm run build"
}
```

`check_voice.py` needs `PyYAML` and reads its rules from `voice-rules.yaml`
next to it. Both files travel together. Setup detail: `tools/README.md`.

Rules that live only in a document get followed for about two weeks. Rules that
break the build get followed. That is the whole reason these exist.

## Keeping this current

When a rule is worth keeping, it belongs here rather than in one repo's
CLAUDE.md. When a rule here turns out to be wrong, fix it here and the next
session in every project picks it up after the next `git pull`.

This folder lives in a git repo. Commit changes so the history explains why a
rule exists, which is usually the part that gets lost.
