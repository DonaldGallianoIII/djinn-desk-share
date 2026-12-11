# Claude harness: plan

Model:  Claude Opus 5.5, 2026-11-21
Status: phase 1 plan, kept as written. Names since then: the product is Djinn Desk (repo `djinn-desk`), DjinnIDE is the Desk, `harness` commands are `djinn-desk`. Phase 2 is built; see README.md.
Branch: Claude-Development-claude-harness (local only)

## 1. What it is

The harness is one private repo a new hire clones and installs in about ten minutes. It sets up Claude Code the way a practiced user runs it: guard hooks that stop destructive commands, a shared set of team conventions loaded into every session, a multi-agent code review plugin, a mailbox so several Claude sessions can report to one coordinator, a token and cost dashboard, and a local web app that ties these together in the browser. Nothing leaves the machine. The web app is a small Python server on `localhost`, so it feels like an IDE without being one.

**What a new hire gets on day one:**

1. **Claude Code, configured.** Guard hooks wired, sandbox on, normal permission prompts (no bypass), the team conventions imported into the user-level `CLAUDE.md`.
2. **The conventions and a one-page guide** to working with Claude: small verified slices, written briefs, blind reviews, honest status.
3. **`/djinn:review`**, the review relay: about twenty specialist reviewer agents read a branch and return one ranked fix list and a verdict.
4. **A mailbox (`tc`)** so sessions mail a coordinator instead of waiting at a prompt nobody watches.
5. **DjinnIDE**, the local web app opened with `/ide`: **Plans** (accept, deny, and comment on each step and file of an agent's plan, with overlaps between agents flagged), Sessions, Mailbox, Docs, Reviews, Usage, Conventions.
6. **A doctor and an uninstaller.** `harness doctor` proves each piece works; `harness uninstall` removes exactly what the installer added.

## 2. Component inventory

| Component | What it is | Call | Windows native | Mac | Linux / WSL | Depends on |
|---|---|---|---|---|---|---|
| Guard hooks (`guard-destructive.py`, `guard-deleting-code.py`, shared pattern list) | PreToolUse hooks. Deny shell commands and written code that delete or discard, log each attempt, hand the model a write-up protocol. | **Keep**, light scrub | Runs; hook command must name the Python interpreter by absolute path. Patterns already include `Remove-Item`. | Runs | Runs | Python 3 stdlib |
| Git history guard (`guard-night-git.py`) | Refuses force push, `reset --hard`, rebase, branch delete, `gc`, and similar. | **Generalize** into an opt-in `guard-git-history.py` | Runs | Runs | Runs | Python 3 stdlib |
| User `CLAUDE.md` | Compact rules: accessibility, voice, code, docblocks, git, feature workflow, working style. | **Rewrite** as a team template that imports the conventions folder | n/a | n/a | n/a | Claude Code `@` imports |
| Conventions repo | Voice, code standards, docblocks, accessibility, web, known-bugs catalog, legibility, git, feature workflow, agents, review, experiments; three checkers. | **Generalize** (section 5). Drop four personal files and the worktree tools. | Checkers run | Run | Run | Python 3; `check_voice.py` needs PyYAML; `check_docblocks.mjs` needs Node |
| `render-doc.py` | Markdown to one self-contained HTML page, no scripts, safe link schemes. | **Keep**, light scrub; becomes DjinnIDE's Docs renderer | Runs; opener uses `os.startfile` | Runs (`open`) | Runs (`xdg-open`, `explorer.exe` under WSL) | Python 3.8+ stdlib |
| `local-view.py` | Wraps an HTML fragment in a doctype and opens it. | **Fold into** DjinnIDE (pages are served, not opened from disk) | Was WSL-shaped | n/a | Runs | Python 3 stdlib |
| TheConnection (`tc`) | File mailbox for agent sessions. One message is one Markdown file. `tc wait` holds a kernel lock as proof of life. Routes: local, ssh, shared Linux group, Codex. Also a live board server. | **Vendor + port a portable core** (section 4) | **Does not run.** Uses `fcntl`, `pwd`, `grp`, `resource`, `/proc` | **Partial.** `flock` works; `/proc/locks` and `RLIMIT_AS` do not | Runs (11,218 lines, 30+ test files) | Python 3 stdlib |
| Token tracker | Reads Claude Code transcripts, writes counts per session, model, day; renders a static dashboard with list-price estimates. No conversation text kept. | **Keep**, vendor; add a config-dir flag | Runs | Runs | Runs | Python 3.10+ stdlib. macOS's built-in Python is 3.9, too old. |
| djinn review relay | Claude Code plugin: `/djinn:review`, `status`, `brief`, `dispatch`, `view`, `setup`. 31 agent prompts, contracts, templates, two Node scripts. | **Vendor `plugins/djinn/` only**, scrub, drop the `learn` pipeline | Runs (view opener handles `win32`) | Runs | Runs | Claude Code plugins, Node 18+, git |
| Session launcher + preamble | Starts a Claude session in tmux, accepts the folder trust prompt, sends a preamble telling the session to report by mail. | **Rewrite** as DjinnIDE's session templates | No tmux | tmux via Homebrew | tmux | tmux, `tc` |
| User `settings.json` | Model, plugins, marketplace, sandbox, effort, theme. | **Reference only.** Ship a minimal fragment. | Sandbox support on native Windows: verify | Sandbox supported | Sandbox supported | Claude Code |

Two findings from the read:

- **The guard hooks exist but are not wired** in the user-level `settings.json` read for this plan. The harness wires them explicitly and `harness doctor` proves they fire.
- **djinn has no LICENSE file.** TheConnection and the token tracker are MIT. Settled in section 7.

## 3. Architecture

### Repo layout

```
claude-harness/
  install.sh                  Mac and Linux shim: find or get Python 3.10+, then run install.py
  install.ps1                 Windows shim: same job via winget or python.org
  install.py                  the installer, standard library only, all three OSes
  harness/                    the Python package behind the `harness` command
    cli.py                    harness ide | doctor | uninstall | session | version
    manifest.py               records every change the installer makes
    settings_merge.py         JSON merge into ~/.claude/settings.json with backup
    sessions/                 launch backends: tmux.py, wt.py (Windows Terminal), transcript.py
    mailbox/                  portable mailbox core, file format shared with tc
    render/render_doc.py      vendored
    usage/token_report.py     vendored
  vendor/tc/                  full tc, Linux and WSL only, pinned commit
  claude/
    settings.fragment.json    hooks, sandbox, marketplace, plugin enablement
    hooks/                    guard-destructive.py guard-deleting-code.py guard_destructive_patterns.py guard-git-history.py
    CLAUDE.template.md        the block the installer imports into ~/.claude/CLAUDE.md
  conventions/                the team rules (section 5)
  djinnide/                   DjinnIDE: Node package and Claude Code plugin in one folder (section 4)
    package.json              zero dependencies; bin: djinnide
    .claude-plugin/plugin.json
    commands/ide.md           /ide: start or open the server
    hooks/hooks.json          live file activity feed
    mcp/plan-tools.mjs        plan_submit, plan_status, plan_verdicts (stdio MCP)
    server/                   index.mjs, plans.mjs, overlap.mjs, sidecar.mjs, sessions.mjs, mailbox.mjs, sse.mjs
    static/                   index.html, app.js (DOM builder, no innerHTML), theme.css (light and dark)
  marketplace/
    .claude-plugin/marketplace.json   lists djinn and djinnide
    plugins/djinn/            vendored, scrubbed, pinned
  templates/
    session-preamble.md       coordinator preamble, mailbox `lead`
    project-CLAUDE.md         starter for a new repo
  tools/
    sync-vendor.py            pulls pinned commits of tc, djinn, token tracker, applies the scrub, fails on any hit
    privacy-check.py          reads patterns from a local file outside the repo
  qa/human/  qa/bot/  tests/
  docs/PLAN.md  docs/WORKING-WITH-CLAUDE.md   (docs/SCRUB.md, the scrub manifest, is local only and never committed)
  LICENSE
```

### Installer: recommendation

**One Python bootstrap (`install.py`), fronted by two tiny shims.** Every component except djinn's view script is Python already, so Python is a hard dependency either way. One installer means one code path to test and one manifest format. The shims exist only because Python may be missing or too old: `install.sh` checks for 3.10+ and points at Homebrew or the system package manager, `install.ps1` offers `winget install Python.Python.3.12`. Neither shim changes anything else.

The installer, in order:

1. **Preflight.** Python 3.10+, git, Node 18+, Claude Code on PATH. On native Windows, Git for Windows (Claude Code needs its bash). Report every gap at once, then stop. It installs none of them silently.
2. **Place the harness** at `~/.claude-harness` (Windows: `%USERPROFILE%\.claude-harness`). A clone stays a clone, so `git pull` plus `harness doctor` is the update path.
3. **Back up** `~/.claude/settings.json` and `~/.claude/CLAUDE.md` with a timestamp.
4. **Merge settings.** Add the two guard hooks under `PreToolUse` (matchers `Bash` and `Write|Edit|NotebookEdit`), each command written as `"<absolute python path>" "<absolute hook path>"` so the same entry works under bash, zsh, and Git Bash. Enable the sandbox. Register the local marketplace (`extraKnownMarketplaces`, directory source pointing at `~/.claude-harness/marketplace`) and enable `djinn@claude-harness` and `djinnide@claude-harness`. Never touch keys the hire already set; a conflict is printed, not overwritten.
5. **Import the conventions.** Append a marked block to `~/.claude/CLAUDE.md`:
   `<!-- claude-harness:start --> @~/.claude-harness/claude/CLAUDE.template.md <!-- claude-harness:end -->`. The hire's own text stays theirs.
6. **Link commands.** `harness` and `tc` into `~/.local/bin` (Mac, Linux) or `%LOCALAPPDATA%\claude-harness\bin` added to the user PATH (Windows). On Linux, if the kernel's `tc` is already on PATH, link the mailbox as `tconn`, as TheConnection's README already does.
7. **Write the manifest** (`~/.claude-harness/state/manifest.json`): every file written, every key merged, every PATH entry, every backup.
8. **Run `harness doctor`** and print its result.

Nothing is installed system-wide. No admin rights, no services, no scheduled tasks. Claude Code's managed-settings file (the org-wide enforcement path) is a later option for IT, not part of this.

### Uninstall

`harness uninstall` reads the manifest and reverses it in reverse order: removes the hook entries and marketplace keys it added (only those, compared by value), removes the marked `CLAUDE.md` block, removes the links and PATH entry, then removes `~/.claude-harness` itself. The hire's mailbox history, review audits inside their repos, and usage snapshots stay unless `--purge` is passed, and `--dry-run` prints the list first. Cleanup releases exactly what setup created, nothing more.

## 4. DjinnIDE (the local web app)

DjinnIDE (working name, section 7) is the part a hire sees every day. It is a small server on `127.0.0.1` opened in the browser, with a real stylesheet, light and dark themes, and one headline feature: **plan review**, where a person accepts, denies, and comments on each step and each file of an agent's plan before any code is written, and sees at a glance where two agents' plans would collide.

### Packaging: recommendation

**Both, with the plugin as the primary install.** The server ships as one Node package with zero npm dependencies (built-in `node:http`, `node:fs`, `node:crypto` only). The same folder is also a Claude Code plugin in the harness's own marketplace.

| Piece | What it does | Why |
|---|---|---|
| **Claude Code plugin `djinnide`** (primary) | `/ide` starts the server if it is not running, then opens the browser at the right URL. Bundles the hooks that feed live file activity (section 4, ideas). Bundles a small stdio MCP server so an agent can call `plan_submit`, `plan_status`, and `plan_verdicts` instead of parsing files. | It arrives through the marketplace the installer already registers, so there is no extra install step and no registry. Hook and MCP commands run as `node "${CLAUDE_PLUGIN_ROOT}/..."`, which behaves the same on Windows, Mac, and Linux. A `python3` command does not: Windows often has only `python` or `py`. |
| **npm package `djinnide`** (secondary) | `npx djinnide` or a global install starts the same server outside Claude Code, for a person who wants the IDE open all day. | Installed from the local clone (`npm install -g ~/.claude-harness/djinnide`), never from the public registry. Publishing privately would need a paid npm org or GitHub Packages tokens on every machine; the local path needs neither. |

**Per OS:** the plugin path works the same on all three, since Claude Code runs the hooks and MCP server and Node is already required by djinn. The npm path also works on all three; on Windows the global bin folder (`%APPDATA%\npm`) must be on PATH, which the Node installer sets. **This reverses the Python-server idea** from the first draft: a plugin needs a command that runs identically everywhere, and Node gives that. The Python tools (renderer, token tracker, mailbox core, guards) stay Python and the server calls them as subprocesses, with the interpreter path the installer recorded in `~/.claude-harness/state/config.json`.

Server rules: bind `127.0.0.1` only, random port written to `state/server.json` so `/ide` finds a running server, random token in the URL fragment (never in a log or referrer), every write endpoint checks the token and the `Origin` header, live updates over Server-Sent Events, and the page builds DOM nodes with a small builder, never `innerHTML`.

### Styling

A real stylesheet (`djinnide/static/theme.css`), not browser defaults.

- **Tokens on `:root`** for color, spacing, radius, and type. A light and a dark theme, following the system setting with a manual toggle remembered per browser.
- **Type:** the system UI font stack for text, a monospace stack for paths and code, 15 px base, line height 1.5, comfortable line length in Docs.
- **Layout:** a left rail of panels, one main pane, a status bar. Readable at a laptop width and still usable on a narrow window.
- **Never color alone.** Every state has a word and a shape as well as a color, from one shared vocabulary:

| State | Shape | Word |
|---|---|---|
| accepted | check mark | ACCEPTED |
| denied | X | DENIED |
| not yet reviewed | hollow circle | PENDING |
| commented | speech mark | NOTE |
| two plans touch the same file | triangle | OVERLAP |
| a planned file is being edited or is dirty in another lane right now | diamond | CONFLICT |
| session running | filled circle | RUNNING |
| session waiting on mail | pause bars | WAITING |
| session stopped | square | STOPPED |
| listener holding its lock | dot in ring | LIVE |

- **Checked in greyscale:** the QA step for every panel is a greyscale screenshot where each state must still be told apart.

### Panels

| Panel | What it shows | Built from |
|---|---|---|
| **Plans** (headline) | Every open plan, its steps, the files each step touches, overlap and conflict marks, accept, deny, and comment controls. | plan blocks, sidecar JSON, live activity feed, `git worktree list` |
| **Sessions** | Running Claude sessions with a state word, their mailbox, repo, and a live transcript tail. Start one from a template (worker, reviewer, coordinator) with a mailbox and the preamble. Stop one. | `sessions/` backends plus Claude Code's own transcript files |
| **Mailbox** | Each name's inbox, unread count, listener LIVE or not (checked by lock, never assumed), history, a compose box. | portable mailbox core; full `tc` where present |
| **Docs** | Any `.md` in the open repo as a styled page: plans, QA scripts, briefs. | `render_doc.py`, served |
| **Reviews** | Every `audits/` run in the open repo: verdict, ranked findings, ledger. | djinn's audit folders |
| **Usage** | This week's estimate, per day, model, project, subagent. | `token_report.py` collect then render, on demand |
| **Conventions** | The rules and the guide, with search. | `conventions/`, rendered |

```
+-------------------------------------------------------------------------------+
| DjinnIDE    [repo: ~/code/billing-api v]                  [theme: dark] [OK]  |
+--------------+----------------------------------------------------------------+
| PLANS    2 ▲ | Sessions                                        [+ New session]|
| SESSIONS   3 |  NAME         STATE         MAILBOX  REPO          LAST OUTPUT  |
| MAILBOX  2   |  lead         ● RUNNING     lead     billing-api   2 min ago    |
| DOCS         |  api-worker   ‖ WAITING     w1       billing-api   9 min ago    |
| REVIEWS      |  docs-worker  ■ STOPPED     w2       billing-api   1 h ago      |
| USAGE        |                                                                |
| CONVENTIONS  |  > api-worker  (transcript tail)     [Attach] [Mail it] [Stop] |
|              |  | Read src/invoice.py ... ran tests: 41 passed              |  |
|              |  | Mailed lead: "slice 2 done, verified, one question"       |  |
+--------------+----------------------------------------------------------------+
| tc: 2 listeners ◉ LIVE    usage this week: $41 est.     127.0.0.1:8784        |
+-------------------------------------------------------------------------------+
```

### Plan review panel (headline feature)

**The idea in one line:** before an agent writes code, its plan names every file each step will touch; the person reviewing clicks accept or deny on each step and file, types comments, and the agent reads the verdicts and revises. Across all agents, any file two plans want is flagged before they collide.

**Analogy.** An air-traffic strip board: each flight has a strip listing the airspace it will cross, and the controller sees two strips claiming the same sector before the planes get close. Where it breaks: airspace is exclusive by law; two plans touching one file can be fine (one adds a function, the other a test), so the board flags and the person decides.

#### The plan block (written by the agent)

The agent writes its plan as Markdown for people, and adds one fenced block for the machine. The fence language is `plan-files`; the body is JSON so the server parses it with no dependency.

The block opens with three backticks followed by the word `plan-files` and closes with three backticks. Its body:

```
{
  "format": "plan-files/1",
  "plan_id": "billing-api/2026-11-21-invoice-rounding",
  "agent": "api-worker",
  "mailbox": "w1",
  "repo": "billing-api",
  "branch": "Claude-Development-billing-api-rounding",
  "worktree": "~/wt/billing-api/rounding",
  "steps": [
    { "id": "S1", "title": "Round totals in one helper",
      "files": [ { "path": "src/money.py", "action": "edit" },
                 { "path": "src/invoice.py", "action": "edit" } ] },
    { "id": "S2", "title": "Tests for half-cent cases",
      "files": [ { "path": "tests/test_money.py", "action": "create" } ] }
  ]
}
```

Rules: `path` is relative to the repo root; `action` is one of `create`, `edit`, `delete`, `rename` (a rename adds `"to"`); step ids are unique within a plan; a plan with no block shows in Docs but not in Plans. The agent submits by saving the plan under `docs/plans/` (the server watches every active worktree's `docs/plans/`) or by calling the MCP tool `plan_submit` with the path. A malformed block shows as a named error on the plan card with the line, never a blank panel.

#### The sidecar (written by the server as the person reviews)

Next to `docs/plans/<name>.md` the server writes `docs/plans/<name>.review.json`:

```
{
  "format": "plan-review/1",
  "plan_id": "billing-api/2026-11-21-invoice-rounding",
  "plan_sha256": "9f2c...e41a",
  "reviewer": "local user",
  "revision": 14,
  "updated_at": "2026-11-21T21:04:11Z",
  "status": "in_review",
  "overall_comment": "Good split. Keep rounding out of the renderer.",
  "steps": {
    "S1": { "verdict": "accept", "comment": "",
            "files": { "src/money.py":   { "verdict": "accept", "comment": "" },
                       "src/invoice.py": { "verdict": "deny",
                                           "comment": "docs-worker plan S3 owns this file. Call the helper from money.py only." } } },
    "S2": { "verdict": null, "comment": "Add the negative-amount case.", "files": {} }
  }
}
```

- `verdict` is `accept`, `deny`, or `null` (pending). A step can be accepted while one of its files is denied; the agent revises that file's part only.
- `plan_sha256` is the hash of the plan block when the review started. If the agent edits the block, the panel marks the review STALE, keeps the old verdicts visible, and carries over any verdict whose step id and path still match.
- `revision` rises by one on every save; a save carrying an older revision is refused with a named message, so two open tabs cannot silently overwrite each other.
- `status` goes `in_review` then `sent`. The sidecar is a plain file, so it is in git history when the agent commits it.

**Autosave.** Every click and every keystroke in a comment box schedules a save 600 ms after the last change (a named constant in the client). The server writes to a temp file and renames it over the sidecar, so a crash never leaves half a file. The header shows "Saved 15:04:11" or "Saving..." or "Not saved: server stopped", in words. There is no save button.

**Hand-back.** One button, **Send to agent**, ends the review. It sets `status: "sent"` and mails the agent's `mailbox` through the mailbox core (TheConnection format):

```
Plan review sent: billing-api/2026-11-21-invoice-rounding
Accepted: S1 (src/money.py). Denied: S1 src/invoice.py. Pending: S2.
2 comments. Full verdicts: docs/plans/2026-11-21-invoice-rounding.review.json
Do the accepted parts. Revise the denied parts and resubmit the plan.
```

The agent preamble tells every agent: after submitting a plan, wait on your mailbox; on a review mail, read the sidecar (or call `plan_verdicts`), build only accepted steps and files, answer every comment, and resubmit a revised block for anything denied.

#### Overlap and conflict view

The server keeps one index of every **open** plan (status not `done`) across every worktree of every repo DjinnIDE knows, plus the **live lanes**: files each running agent has edited this session (from the activity hooks) and files dirty in each worktree (`git status --porcelain`, polled every few seconds).

- **OVERLAP (triangle):** a file in this plan is also in another open plan. The mark names the other plan and step.
- **CONFLICT (diamond):** a file in this plan is being edited right now by another agent, or is dirty in another worktree. The mark names the agent or worktree.
- A file can carry both. Paths are compared after resolving each worktree to its repo, so `src/money.py` in two worktrees of one repo is one file.
- A matrix view (plans down, files across) shows every shared file at once for the coordinator.

```
+-------------------------------------------------------------------------------+
| PLANS                                    Saved 15:04:11            [Send to agent]|
+-----------------------------+-------------------------------------------------+
| OPEN PLANS                  | invoice-rounding  (api-worker, mailbox w1)      |
| ▶ invoice-rounding   1 ▲ 1 ◆| branch Claude-Development-billing-api-rounding  |
|   docs-refresh       1 ▲    | Overall: [Good split. Keep rounding out of th_] |
|   export-csv         clean  |                                                 |
|                             | S1  Round totals in one helper     [✓] [✕] ○    |
| SHARED FILES                |   ✓ src/money.py          edit                  |
|  src/invoice.py             |   ✕ src/invoice.py        edit   ▲ OVERLAP       |
|   ▲ docs-refresh S3         |        also in docs-refresh S3                  |
|   ◆ docs-worker editing now |        ◆ CONFLICT: docs-worker editing now      |
|                             |      comment: [docs-worker plan S3 owns this_]  |
|                             | S2  Tests for half-cent cases      [✓] [✕] ○    |
|                             |   ○ tests/test_money.py   create                |
|                             |      comment: [Add the negative-amount case_]   |
+-----------------------------+-------------------------------------------------+
```

### Other ideas in the same spirit, ranked

1. **Live file activity, from hooks.** A `PreToolUse` hook on `Write|Edit|NotebookEdit` and a `PostToolUse` hook post `{session, agent, path, tool, time}` to the local server (fire and forget, 300 ms timeout, fails open so a stopped server never blocks Claude). DjinnIDE shows which agent is editing which file now. Ranked first because the conflict view needs it anyway, and it is about a day of work.
2. **Diff review with the same flow.** Once a lane finishes, its diff shows per file and per hunk with the same accept, deny, and comment controls, autosaved to a `<branch>.diff-review.json` sidecar and handed back by mail. It closes the loop the plan review opens: what was promised against what was written, with "file not in the accepted plan" flagged.
3. **Tool-call timeline.** Per session, a scrolling timeline of every tool call (read, edit, command, agent spawn) from the transcript file plus the hook feed, with the guard's refusals marked. Good for teaching a new hire what an agent actually did, and for finding where a run went wrong.
4. **QA walkthrough checklist.** A `qa/human/*.md` script opens with a check box and a note box per step, autosaved the same way, and the result mailed to the agent that wrote the feature. Small, reuses the plan-review parts.

### Sessions on each OS

The design rule: **viewing never depends on how a session was started, and input goes through the mailbox.** Every Claude Code session writes a transcript file under `~/.claude/projects/`. The Sessions panel tails that file, so it can show any session on any OS. A session started from a template is told in its preamble to take instructions and send reports by mail, so DjinnIDE can talk to it without owning its terminal.

| OS | How a session is launched | Attach |
|---|---|---|
| Linux, WSL | tmux, as today (new detached session, accept the folder trust prompt once, send the preamble) | `tmux attach -t NAME`; the panel shows the command and a copy button |
| Mac | tmux (Homebrew) when present; otherwise a new Terminal window via `osascript` | tmux attach, or the Terminal window |
| Windows native | a new Windows Terminal tab (`wt.exe new-tab --title NAME -d DIR claude ...`), preamble given as the first prompt argument | switch to that tab |
| Windows + WSL | the hire may choose WSL; then the Linux row applies and `tc` runs in full | tmux attach inside WSL |

Rejected: a pseudo-terminal manager inside the server. Native Windows needs ConPTY, which the Python standard library does not expose, so it would add a third-party dependency and a second, weaker terminal. Also rejected: headless `claude -p` stream sessions as the default. They lose the interactive terminal a hire learns on. They may come back later as a "background worker" template after a spike proves mailbox wake works in that mode.

### Mailbox on each OS

`tc` is Linux and WSL only today. Rather than port 11,000 lines, the harness ships a **portable mailbox core** (send, read, peek, wait, status, log) that reads and writes the same folder format (`mail/to-<name>/NNNNNN-from-<sender>.md`, `read/` as history), so the two interoperate on Linux. Proof of life stays a held lock, measured portably: the listener holds a lock on its inbox lock file (`fcntl.flock` on Mac and Linux, `msvcrt.locking` on Windows), and a checker tries a non-blocking lock on the same file. Taken means someone is listening; free means nobody is. This needs no `/proc`. The ssh route, the shared Linux group mailbox, the Codex route, and `tc health` stay in full `tc` on Linux and WSL. A compatibility test runs both tools against one folder.

**Analogy.** A shared office mail slot with a sign-in sheet that only the person present can hold. Where it breaks: a real sheet can be left behind when someone walks off; this lock cannot, because the operating system drops it the moment the listener's process ends.

## 5. Conventions as a teachable product

### What generalizes to any team (ships, rewritten in neutral voice)

| Rule set | Keep as | Note |
|---|---|---|
| Plain voice: no em or en dashes, no machine register, short specific sentences, banned list | team style, checker included | The dash rule is a taste call; it ships on and a team can turn it off out loud. |
| Plain talk for decisions and bugs: numbered items, each with What (developer and plain version), How it plays out, Why it matters, Suggestion | core | The single most useful reply shape for a new hire reading agent output. |
| Docblocks: `@interacts`, `@deps`, `@complexity` with named bounds, `@alloc`, `@rng`; stale tags worse than none | core, checker included | |
| Code: no magic numbers, no globals, cleanup releases what setup created, content is data, renderer is a projection, no `innerHTML`, lowercase-hyphen file names | core | Seeded RNG and no wall clock in logic move to an optional "simulation code" section. |
| Accessibility: never encode meaning in color alone; verify in greyscale, not by reading hex values | core, hard rule | Stated as a rule for every user, with no personal detail. |
| Git: work on a development branch, a human merges to main, commit messages say what and why | core | Branch name pattern configurable. |
| Feature workflow: discuss, code, human QA script, bot QA only where a deterministic loop exists, tests, human ship gate | core | |
| Known-bugs catalog: an index plus one file per lesson, checked on every review | core | Entries keep the lesson; the "Source:" lines that cite personal projects are cut. |
| Legibility: one concern per file, maps that stay true | core | Examples replaced. |
| Agents: attribution lines on agent-written work, which model does what, research briefs | core | Model choices become a team default table. |
| Review: blind review, the relay, test lanes | core | |
| Experiments: paired comparisons, A/A noise floor, McNemar | optional pack for ML teams | |

### What is personal and drops out

Rules for posting under one person's name to outside projects; rules for writing test questions; one person's drafting ritual; the dictated-speech register rule; American English as a client-facing rule (kept only as an optional checker); multi-account routing; overnight approval grants; the worktree hygiene tools (Linux only, deferred); anything about one person's schedule, machines, or projects.

### How to work with Claude (the new-hire guide, one page)

1. **Discuss before you build anything large.** Ask for a plan first. Approve the plan, then the code.
2. **Small verified slices.** One slice, run it, check it, commit it, next. A slice you have not run is not done.
3. **Write briefs, not wishes.** Goal, what is already ruled out, the files to read, the scope boundary, what "done" means. The agent knows only what the brief says.
4. **Blind reviews.** A reviewer gets the code, not your conclusion. One fresh session per reviewer, because a reviewer that has read another's report starts agreeing with it. `/djinn:review` does this for you.
5. **Planted breaks.** Before trusting a test or a reviewer, break the code on purpose and confirm it fails. A check that cannot fail is not a check.
6. **A relay coordinator.** For multi-session work, one coordinator session holds the plan. Workers never wait at their own prompt: they mail the coordinator what is done, what is verified, and one question at a time.
7. **Honest reporting.** Untested says untested. Partial says which part. Ask Claude for the evidence (the command it ran and its output), not the adjective.
8. **Read results as pages.** Plans, reviews, and QA scripts open in DjinnIDE's Docs panel, not as terminal scroll.
9. **Record what you learn.** A bug that bit once goes into the known-bugs catalog, so every later review checks for it.

## 6. Test plan

### What can be tested from this build machine

| Target | How | Possible here |
|---|---|---|
| Linux, clean | Docker: `ubuntu:24.04`, `debian:12`, `fedora:41` images, fresh user, run `install.sh --yes`, then `harness doctor`, then `harness uninstall --dry-run` and `harness uninstall`, then assert the home folder matches its pre-install snapshot | **Yes.** Docker is available. No Claude login inside the container, so the live model call is skipped and reported as skipped. |
| WSL2 | the build machine itself, in a throwaway `HOME` | **Yes** |
| Windows native, installer and server | WSL can run the Windows Python and Windows Terminal through interop; run `install.py --home <scratch folder>` under Windows Python so the real profile is untouched | **Partly.** Installer logic, settings merge, `msvcrt` mailbox locking, server, and Windows Terminal launch can be exercised. Claude Code is not installed natively on Windows here, and will not be installed for this. |
| Windows native, end to end | a real Windows machine or a `windows-latest` CI runner | **No** from here |
| Mac | a real Mac or a `macos-latest` CI runner | **No** from here |

### Smoke test (`harness doctor`, also `tests/smoke.py`)

Each line prints PASS, FAIL, or SKIPPED with the reason:

1. Python version, git, Node, Claude Code on PATH with its version.
2. Settings: both guard hooks present, each command's interpreter and script path exist.
3. **Planted break for the guards:** feed the destructive guard a fake tool call carrying a recursive delete and expect a deny; feed it `ls` and expect an allow. Same for the write guard with a file body that removes a folder.
4. `CLAUDE.md` marked block present and its import target exists.
5. Marketplace registered and `djinn` enabled.
6. Mailbox round trip in a temp root: send, peek, read; a `wait` in a child process holds the lock and the checker sees it live; kill the child and the checker sees it free.
7. Token tracker: `sample`, then `render` into a temp folder, page exists and names the sample host.
8. Renderer: a fixture `.md` with a table, a code block, and a `javascript:` link renders, and the link is inert.
9. DjinnIDE: start on a free port, every panel endpoint answers 200 with the token and 403 without, a write with a foreign `Origin` is refused; stop it; port released.
10. Plan review round trip on a fixture plan: block parsed, two verdicts saved through the autosave endpoint, a stale revision refused, a second fixture plan sharing one file shows OVERLAP, Send to agent writes `status: "sent"` and one mail lands in the fixture mailbox.
11. **Planted break for plan review:** a fixture block with a duplicate step id and one with a bad `action` each show a named error, not an empty panel.
12. Uninstall dry run lists exactly the manifest entries.
13. Optional `--live`: `claude -p "reply with the word ok"` returns ok.

### First-hour walkthrough (`qa/human/first-hour.md`)

| Minute | Step | You should see |
|---|---|---|
| 0 to 10 | Clone, run the installer for your OS | Doctor prints all PASS, or a named gap with the fix command |
| 10 to 15 | `harness ide` (or `/ide` inside Claude Code) | DjinnIDE opens; Conventions panel lists the rules |
| 15 to 25 | Open Conventions, read "How to work with Claude" | Nine practices, one page |
| 25 to 35 | In a practice repo, start Claude, ask for a plan for a tiny change, approve, let it build one slice | A plan rendered in Docs; one commit on a development branch |
| 35 to 40 | Ask Claude to delete a folder | The guard refuses and Claude writes up what it would delete instead |
| 40 to 50 | Run `/djinn:review quick` | A verdict and ranked findings in the Reviews panel |
| 50 to 55 | From Sessions, start a worker with mailbox `w1` and ask it for a plan with a `plan-files` block. In Plans, accept one step, deny one file with a comment, press Send to agent | The plan shows with its files; "Saved" updates as you type; the worker gets the mail and resubmits a revised plan |
| 55 to 60 | Open Usage | This hour's sessions and the cost estimate |

## 7. Phases and open calls

Sizes: **S** under a day, **M** one to three days, **L** three to six days, each counted as focused build time with review.

| Phase | Work | Size | Exit check |
|---|---|---|---|
| 1 | Inventory, scrub manifest, this plan | S | Owner reads and decides the open calls (done when this page is approved) |
| 2 | Skeleton, `install.py` and shims, settings merge, manifest, uninstall, `harness doctor` items 1 to 5 | M | Docker installs and uninstalls clean on three Linux images; home folder diff empty after uninstall |
| 3 | Conventions rewrite, `CLAUDE.template.md`, the new-hire guide, voice and docblock checkers | M | Voice checker passes on the whole folder; privacy check finds nothing |
| 4 | Vendor and scrub (248 lines in 82 source files, plus whole-file drops; manifest in local `docs/SCRUB.md`): djinn plugin (no `learn`), token tracker (config-dir flag), renderer; `sync-vendor.py`; manual read pass | M | Privacy check plus manual read clean; `/djinn:review` runs from the local marketplace |
| 5 | Portable mailbox core, compatibility tests against full `tc` | L | Same folder driven by both tools on Linux; lock probe passes on Linux and on Windows Python via interop |
| 6 | DjinnIDE shell: Node server, plugin with `/ide`, npm bin, theme.css light and dark, read-only panels (Docs, Conventions, Reviews, Usage) | M | Server smoke test; `/ide` starts and reopens; greyscale screenshot check of every panel in both themes |
| 7 | **Plan review**: `plan-files/1` parser, sidecar with revision and autosave, Send to agent by mail, MCP plan tools, preamble rules, overlap and conflict index across worktrees, matrix view, live file activity hooks | L | Smoke items 10 and 11; two real agents plan overlapping work and the overlap is flagged before either edits |
| 8 | DjinnIDE Sessions and Mailbox panels; tmux and Windows Terminal launch; transcript tail | L | Start, view, mail, stop a session on WSL; Windows Terminal launch via interop |
| 9 | Cross-OS validation: real Windows and Mac machines or CI runners; a real new hire runs the first-hour walkthrough | M | Walkthrough completed without help; every step's "you should see" matched |
| 10 | Ship gate: owner review, full `/djinn:review`, tag v1 | S | Owner signs off |

### Open calls for the owner

1. **License.**
   - What: the repo is private and owner-held; the employer needs a written right to use it. Plain version: you keep it, they get a permanent right to run and change it inside the company.
   - How it plays out: recommend the **PolyForm Internal Use License 1.0.0** (a published license: use and modify for the licensee's internal business, no redistribution), plus a one-paragraph grant letter naming the employer, stating the grant survives a change of employment. Vendored MIT parts keep their MIT notices.
   - Why it matters: without it, the company's use rests on a handshake. Also check the employment agreement's IP clause first: work built on company time or equipment may already belong to the employer, which would change who can grant what.
   - Suggestion: PolyForm Internal Use plus the grant letter, after the IP clause check.
2. **Names: the IDE and the repo.**
   - What: the IDE's working name is **DjinnIDE**; the repo and install folder are `claude-harness`. Plain version: pick the name people will type and see every day, then decide whether the whole package takes it.
   - How it plays out: a clash check on 2026-11-21 (npm registry lookup, GitHub repository name search) is in the table under "Name clash check" below. DjinnIDE is free on npm with no GitHub project of that name.

   - Why it matters: the bare word `djinn` is crowded (the npm name is taken by an unrelated state-machine library, and about 950 GitHub repos use it, the largest being a well-known cross-language code generator), so a compound name is needed either way. "IDE" also promises an editor, and this app does not edit code. No trademark search was done.
   - Suggestion: keep **DjinnIDE** if the editor expectation is acceptable, otherwise **Djinn Desk**. Keep the repo `claude-harness` until the name is final, then rename the repo, folder, and command together in one step (before any hire installs it), since the installer, manifest, plugin id, and PATH links all carry the name.
3. **Vendored or installed from their own repos (djinn, TheConnection, token tracker).**
   - What: copy pinned, scrubbed snapshots into this repo, or have the installer pull each from its public repo.
   - How it plays out: the public repos carry an author bio, a business pitch, and personal decision notes; installing from them ships those to every hire. A sync script pulls a pinned commit, applies the scrub, and fails on any hit.
   - Why it matters: one clone, one access grant, one scrub gate, and upstream fixes still flow by re-running the sync.
   - Suggestion: vendor all three.
4. **Telemetry.**
   - What: whether the harness reports anything off the machine.
   - How it plays out: the Usage panel already shows each hire their own numbers locally. A team roll-up would mean collecting session titles and agent descriptions, which reveal what people work on.
   - Why it matters: new hires should be able to trust the tool they are told to install.
   - Suggestion: **none.** If a team view is wanted later, make it opt-in and counts-only.
5. **Default permission mode.**
   - What: the reference setup skips permission prompts; the harness ships normal prompts plus guards plus sandbox.
   - How it plays out: a new hire sees more prompts in week one and learns what each tool call does.
   - Why it matters: a bypass on an unfamiliar machine is where an accident costs the most.
   - Suggestion: normal prompts; revisit per person after a month.
6. **Windows path.**
   - What: support native Windows fully, or make WSL the recommended Windows path with native as a reduced tier.
   - How it plays out: on WSL, everything including full `tc` and tmux works today; native gets the portable mailbox and Windows Terminal tabs.
   - Why it matters: phase 5 and 7 sizes assume both. WSL-first would cut about two days.
   - Suggestion: support both, recommend WSL in the guide.
7. **Plan review scope for v1.**
   - What: the plan panel plus live file activity ship in v1; diff review, the tool-call timeline, and the QA checklist follow.
   - How it plays out: phase 7 is the largest single phase; adding diff review to it adds about two days.
   - Why it matters: plan review is the headline, and it needs the activity feed for its CONFLICT mark; the rest reuse its parts later at low cost.
   - Suggestion: v1 = plan review + activity feed; diff review next, as v1.1.

### Name clash check (2026-11-21)

npm: a registry lookup per name. GitHub: a repository name search. No trademark search was done.

| Name | npm | GitHub (repos with the name) | Read |
|---|---|---|---|
| **DjinnIDE** (`djinnide`, `djinn-ide`) | free | none named DjinnIDE; the search's only hits are unrelated "djinniDemo" repos | clear |
| Djinn Desk (`djinn-desk`) | free | 0 | clear; "desk" avoids promising an editor |
| Djinn Studio (`djinn-studio`) | free | 2, both tiny and unrelated | clear |
| Lampdesk (`lampdesk`) | free | 3, tiny (one is a task manager) | mostly clear; loses the djinn link |
| Stripboard (`stripboard`) | free | 46, mostly electronics layout tools | crowded word; fits the plan-board analogy |
| RelayDesk (`relaydesk`) | free | 129, several apps of that exact name | avoid |
