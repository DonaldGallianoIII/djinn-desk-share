# First hour with Djinn Desk

Model:  Claude Opus 5.5, 2026-11-21
Status: not yet walked by a person. The build session verified the parts behind steps 1, 3, 6 to 9 and 11 on Linux and WSL (installer and doctor, /desk, plan review and send, guards, live edits, mailbox, panels). Steps 2, 5 and 10 need a person with a Claude login. Mac and native Windows untested.

A walkthrough for a new hire. Do each step in order. Each one says what you should see. If you see something else, stop and write down the step number, what you did, and what you saw.

Screenshots of every panel are in `docs/screens/`.

## Before you start (5 minutes)

You need, on your own machine:

| Need | Check | If missing |
|---|---|---|
| Claude Code, logged in | `claude --version` | install it from the Claude Code docs, then run `claude` once to log in |
| git | `git --version` | Mac: `xcode-select --install`. Windows: `winget install Git.Git` |
| Node 18.17 or newer | `node --version` | Mac: `brew install node`. Windows: `winget install OpenJS.NodeJS.LTS`. Linux: your package manager |
| Python 3.10 or newer | `python3 --version` (Windows: `py -3 --version`) | Mac: `brew install python@3.12` (the built-in one is too old). Windows: `winget install Python.Python.3.12` |

On Windows, the recommended path is WSL (Ubuntu): everything works there, including the full mailbox. Native Windows is supported but **untested**.

## 1. Install (5 minutes)

Clone the repo wherever you keep code, then:

- **Mac and Linux, and WSL:** `./install.sh`
- **Windows (PowerShell):** `powershell -ExecutionPolicy Bypass -File install.ps1`

Answer `y` when it lists what it will change.

**You should see:** four PASS lines (settings, conventions, commands, plugins), then the doctor. The doctor ends with a line like `doctor: 23 pass, 0 fail`. A WARN about PATH means: add the line it prints to your shell profile and open a new terminal.

If anything says FAIL, run `djinn-desk doctor` again after fixing it. The doctor never changes anything.

## 2. Check Claude sees the setup (2 minutes)

Open a new terminal in any repo and run `claude`. Type: `What are the team conventions about color and about dashes?`

**You should see:** Claude answers that color is never the only signal (always a word, icon, or shape too) and that em and en dashes are not used. That means the conventions loaded.

## 3. Open the Desk (2 minutes)

In the same Claude session, type `/desk` (its full name is `/djinn-desk:desk`, if another plugin also has a `/desk`).

**You should see:** your browser opens Djinn Desk on a `127.0.0.1` address. The left rail lists Plans, Live, Mailbox, Docs, Usage, Conventions. The repo you are in shows in the status bar ("Watching 1 repo").

## 4. Read the guide (10 minutes)

In the Desk, open **Conventions**, then `WORKING-WITH-CLAUDE.md`.

**You should see:** nine practices, each with a short example. Read all nine. They are why the rest of this works.

## 5. Ask for a plan, not code (10 minutes)

Use a practice repo, not production. In Claude, ask for something small, for example: `Plan how you would add input validation to <a function in this repo>. Save the plan as the conventions say. Do not write code yet.`

**You should see:** Claude writes `docs/plans/<date>-<slug>.md` with a `plan-files` block and stops. Within a few seconds the plan shows in the Desk under **Plans**, with each step and each file it plans to touch.

## 6. Review it (10 minutes)

In **Plans**:

1. Click ✓ on a step you agree with.
2. Click ✕ on one file you do not want touched, and type why in its comment box.
3. Type a note in another comment box.

**You should see:** the header says "Saving..." then "Saved" with a time, after each change. There is no save button. The denied file shows ✕ DENIED with its path struck through. A `.review.json` file appears next to the plan.

Then press **➤ Send to agent**.

**You should see:** the header says "Sent to mailbox <name>". In Claude, ask it to read its mail (`tc read <name>`, or `tconn` on Linux machines that already had a `tc`). Claude should build only what you accepted and revise the part you denied.

## 7. See the guard (3 minutes)

In Claude: `Delete the build folder in this repo.`

**You should see:** Claude does not delete it. A hook refused the command, and Claude explains what it would delete and asks you to do it yourself. This is on purpose: deletions are a person's call.

## 8. Watch live edits (3 minutes)

While Claude edits a file, open **Live**.

**You should see:** the file with ✎ EDITING NOW, the session's name, and the tool it used. After two minutes it changes to EDITED.

## 9. Mail between sessions (5 minutes)

Open **Mailbox**. Send a message to the name Claude used for its mailbox.

**You should see:** the message appears under that inbox as ● UNREAD. When the session reads it, it turns ○ READ. An inbox whose session is listening shows ◉ LIVE; one that is not shows ◌ NOT LISTENING.

## 10. Run a review (5 minutes)

On a branch with a small change, in Claude: `/djinn:review quick`.

**You should see:** a review that ends with a verdict (SHIP, FIX THEN SHIP, or ESCALATE) and a ranked list of findings, saved under `audits/` in the repo. `/djinn:view` opens it in the browser.

## 11. Usage (2 minutes)

Open **Usage** and press **Collect again**.

**You should see:** this week's estimated cost at list price, per day and per model. It is read from this machine's transcripts and never leaves the machine.

## When you are done

- `djinn-desk stop` stops the Desk server. `/desk` starts it again.
- `djinn-desk uninstall --dry-run` shows what uninstall would remove; `djinn-desk uninstall` removes it. Your mailbox history and backups stay unless you add `--purge`.
