# Djinn Desk

A setup for Claude Code that a new hire installs in about ten minutes, plus a local review desk that opens in the browser.

- **Plan review before code.** Agents write plans with a machine-readable list of the files each step touches. You accept, deny, or comment on each step and each file; it autosaves; Send hands the verdicts back to the agent. Files that two agents both plan to touch, or that are being edited elsewhere right now, are flagged EX-OVERLAP or EX-CONFLICT. Two steps of one plan that can write the same file at the same time are flagged INT-OVERLAP (their agents coordinate) or INT-CONFLICT (they do not).
- **Decision cards:** an agent asks the owner a question as a card: What, Example, Why it matters, its suggestion, and a few options. You pick one or write your own; every change saves at once; **Save and send** mails the answers back to the agent that asked (`djinn-desk card send`, format in `docs/CARD-FORMAT.md`).
- **Live edits:** which agent is editing which file now.
- **Work log:** every session and every task an agent marks (`djinn-desk work start` and `work done`) leaves a start, a stop, active and wall time, tokens, estimated cost and what it read. Filters and a CSV on the Work tab.
- **Human review:** mark a file, a folder or a whole backlog as human reviewed (Review tab, or `djinn-desk reviewed`). The record lives in the repo and is tied to file content, so an edit flips a file to CHANGED SINCE REVIEW by itself.
- **Team reports:** `djinn-desk report --publish` drops a small `report/1` file in a shared team folder (no prompts, code or file contents). The Team tab adds everyone's up: hours and tokens per person per week, tasks done, review coverage per repo, reads per task kind, with CSV downloads for leadership.
- **Mailbox:** sessions report to a coordinator by mail instead of waiting at a prompt nobody watches.
- **Docs, Usage, Conventions:** plans and docs rendered as pages, a token and cost dashboard, and the team rules.
- **Guards:** hooks that stop destructive commands and deletion code.
- **djinn:** a multi-agent code review (`/djinn:review`).

Nothing leaves your machine. The Desk listens on `127.0.0.1` only.

![Plan review](docs/screens/plans-review-light.png)

![Team page](docs/screens/team-light.png)

## Install

```
./install.sh                                              # Mac, Linux, WSL
powershell -ExecutionPolicy Bypass -File install.ps1      # Windows
```

Then follow `qa/human/first-hour.md`, and `qa/human/team-audit.md` for the work log, review and team reports. Rolling out to a team, and setting the team folder: `docs/ROLLOUT.md`. Check any time with `djinn-desk doctor`; remove with `djinn-desk uninstall`.

| Platform | Status |
|---|---|
| Linux | tested: clean Ubuntu 24.04 container, install, doctor, uninstall |
| WSL (recommended on Windows) | tested |
| Mac | untested |
| Windows native | untested, apart from the mailbox's Windows locking |

## Layout

```
install.py, install.sh, install.ps1   installer, doctor, uninstall (one Python file, two shims)
desk/                Djinn Desk: Node server (no npm dependencies), page, /desk command, live edit hook
mail/deskmail.py     portable mailbox, same folder format as tc
vendor/              pinned, scrubbed copies: tc (Linux and WSL), token tracker, markdown renderer
marketplace-plugins/djinn/   the review relay plugin
claude/              guard hooks and the CLAUDE.md template the installer imports
conventions/         team rules and the "how to work with Claude" guide
templates/           session preamble for workers that report to a coordinator
docs/                plan, plan file format, screenshots
qa/, tests/          walkthroughs, browser drive, server and mailbox tests
tools/privacy-check.py   scans the tree with patterns kept outside the repo
```

## Tests

```
for t in tests/*.test.mjs; do node --test "$t"; done
python3 -m unittest tests/test_deskmail.py tests/test_token_report.py
NODE_PATH=<folder with playwright> node qa/bot/desk-screens.mjs     # also work-, review-, team-, cards-screens.mjs
NODE_PATH=<folder with playwright> AXE_PATH=<axe-core's axe.min.js> node qa/bot/desk-a11y.mjs   # also cards-a11y.mjs
```

License: pending, see `LICENSE`.
