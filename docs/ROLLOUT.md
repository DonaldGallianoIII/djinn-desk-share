# Rolling Djinn Desk out to a team

Model:  Claude Opus 5.5, 2026-11-22
Status: written for the first team handoff. Linux and WSL tested (see "What is proven"). Mac and native Windows untested.

## What each person gets

One install per person, on their own machine, under their own Claude login. It adds to Claude Code:

| Piece | What it does for them |
|---|---|
| Team conventions | Claude follows the same rules for everyone: plain writing, no color-only signals, small verified steps, honest "untested" reports. Loaded through `~/.claude/CLAUDE.md`. |
| Guard hooks | Claude cannot run delete commands or write code that deletes files without a person doing it. |
| Djinn Desk (`/desk`) | A local page in the browser: review agent plans step by step, see which agent is editing which file, read the mailbox, docs, token usage and the conventions. |
| Work log (Work tab) | Every session and every task an agent marks leaves a start, a stop, active and wall time, tokens, estimated cost, and what it read. Exports CSV. |
| Human review (Review tab) | Mark a file, a folder or a whole backlog as human reviewed. Kept in the repo (`.djinn/reviews.jsonl`) and tied to file content, so an edit flips a file back to CHANGED SINCE REVIEW on its own. |
| Team report (`djinn-desk report`) | One small file per person per run: hours, tokens, tasks, review coverage, reads. `--publish` puts it in the team folder. |
| Mailbox (`tc`) | Sessions report to a coordinator session by mail instead of waiting at a prompt nobody watches. |
| djinn (`/djinn:review`) | Multi-agent code review before a merge. |

Nothing leaves the machine on its own. The Desk listens on 127.0.0.1 only. The usage page reads that machine's own transcripts. The one thing that travels is the team report, and only when the person runs `djinn-desk report --publish`.

## What leads get

A **Team** tab on any Desk whose `team_folder` points at the shared folder. It adds up every published report, biggest numbers first:

1. **Headline totals:** active hours, estimated cost, output tokens, tasks done, people.
2. **By person**, most active hours first: active and wall hours, cost, tasks done of tasks, output tokens, weeks, machines.
3. **By person and week**, newest week first. Weeks start Monday (UTC); a task counts in the week it started.
4. **Human review coverage by repo:** percent reviewed, with counts for reviewed, changed since review and not reviewed, from the newest report that covers the repo.
5. **Reads by task kind:** how much agents read for each kind of task, and the files read in the most tasks. Useful for spotting the files every task has to rediscover (a sign the docs or `CLAUDE.md` should say it up front).
6. **Two CSV downloads:** hours by person and week, and review coverage by repo, for a spreadsheet or a slide.

Every number is written as text beside its bar; nothing is read from color alone.

What a report holds: counts, durations, times, token counts, estimated cost, model names, repo and branch names, task, plan and step ids, agent names, and the repo-relative paths of files agents read (a path outside the repo is written `<outside the repo>`, since it can name the account). It never holds prompt text, Claude's replies, code, file contents, task notes or folder paths. The format is versioned (`report/1`, field list in `desk/server/report.mjs`), so a lead's own scripts can rely on it.

Honest limits: identity is the git user name, on trust. Active time is time between calls with gaps over 15 minutes left out, a fair measure of "worked on", not of a person at a desk. Cost is public list price, an estimate; a team on a flat plan pays something else.

## Set up the team folder

1. **Pick one folder everyone can write.** A shared network drive, a synced folder (OneDrive, Google Drive, Dropbox), or a folder on a file server. Reports are small: one row per task with the paths its agent read, usually well under a megabyte a week.
2. **Give it to each install.** The installer asks: `Team folder for reports, a shared drive everyone can write (blank for none)`. For an unattended install: `./install.sh --yes --team-folder /path/to/folder`. To change it later, run the installer again, or edit `"team_folder"` in `~/.djinn-desk/config.json` (the Desk reads it on each visit; no restart).
3. **Check it.** `djinn-desk doctor` shows `team folder writable` as PASS, or FAIL with the reason.
4. **Publish weekly.** Each person runs `djinn-desk report --publish` (default: the last 7 days). Overlapping reports are fine: the Team tab counts each task once, from the newest report that holds it. Each report comes from that person's own machine, so each person (or a session on their machine) runs it.
5. **Leads open Team.** Any Desk with the same `team_folder` shows the same numbers.

A file in the team folder that is not a report is listed on the Team tab as SKIPPED with the reason, never counted.

## Install (about 10 minutes per person)

Needs: Claude Code logged in, git, Node 18.17+, Python 3.10+.

```
unzip djinn-desk-<version>.zip && cd djinn-desk
./install.sh                                              # Mac, Linux, WSL
powershell -ExecutionPolicy Bypass -File install.ps1      # Windows
```

It lists every change before making it and backs up `settings.json` and `CLAUDE.md` first. Then:

- `djinn-desk doctor` proves each piece works (changes nothing).
- `djinn-desk uninstall` undoes exactly what the install recorded.
- `qa/human/first-hour.md` is the walkthrough for a new person.

## Suggested rollout order

1. **One pilot machine first**, ideally the most common setup in the building (if that is Windows, use WSL; native Windows is untested). Walk `qa/human/first-hour.md` start to finish and note anything that differs.
2. **Two or three people for a week.** Watch for the guard hooks blocking legitimate work (see below).
3. **Everyone else.** Same zip, same steps. Updating later: unzip the new version over the existing folder (same path) and run the installer again, then `djinn-desk doctor`. The guard hooks and the plugin marketplace name that folder's path, so keep it in place. If you did unzip into a new folder, run the installer from the new one (it rewrites the old folder's guard hook entries to the new path) and delete the old folder only after `djinn-desk doctor` shows no FAIL.

## Decisions for the team lead

1. **Code-deletion guard.** The installer wires `guard-deleting-code.py`, which stops Claude writing code that deletes files or folders. On a team whose apps legitimately delete records or temp files, this can block real work. Keep it for the pilot and decide after a week.
2. **Mac and native Windows.** Untested. WSL on Windows is tested and is the recommended path.
3. **Where the package lives.** Today it is a zip. A private Git repo makes updates a `git pull` plus re-running the installer.
4. **License.** `LICENSE` is pending the owner's choice; it says what may be done with the package until then.
5. **Who may see the team folder.** Reports name people and their hours. Decide who can read the folder before the first publish, and say so to the team.

## What is proven

On 2026-11-22 (release 9bd59ba, with the work log, human review and team reports), the release zip installed on a clean Ubuntu 24.04 container (Node 22, Claude Code from npm) as a new user: the installer ran with `--yes`, and `djinn-desk doctor` reported 23 pass, 0 fail, 2 skipped (a real Claude request, and no team folder set). Installed again with `--team-folder ~/shared-reports`, the doctor reported 24 pass, 0 fail, 1 skipped, and `djinn-desk report --publish` wrote the JSON and CSV there. The repo's own tests (97 Node across 7 files, plus the Python mailbox tests) pass on the unpacked release copy, and a privacy scan of it finds no personal names, paths or accounts.

Not proven: a person walking `first-hour.md` or `team-audit.md`, a real shared network drive as the team folder, Mac, native Windows, many people sharing one machine.
