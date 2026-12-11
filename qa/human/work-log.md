# Work log walkthrough

Model:  Claude Opus 5.5, 2026-11-22
Status: not yet walked by a person. The build session verified steps 1 and 2 with one headless Claude session on Linux (temp DESK_HOME, dev plugin), steps 3 to 5 with tests/worklog.test.mjs, and steps 6 to 8 with qa/bot/work-screens.mjs (Chromium, demo log). Mac, native Windows and repos on a Windows drive under WSL (/mnt/c) are untested.

Do each step in order. Each one says what you should see. If you see something else, stop and write down the step number, what you did, and what you saw.

## Before you start

The Desk plugin must be the version with the work log hooks (run `djinn-desk doctor` after pulling). The log lives at `~/.djinn-desk/state/worklog.jsonl` (or under `DJINN_DESK_HOME` if you set it).

## 1. A session logs itself

Open Claude Code in any repo, ask it one short question, then quit with `/exit`.

You should see three new lines at the end of `worklog.jsonl`: `session_start` (with your git user name, the repo, the branch), `session_stop`, `session_end`. None of them holds the text you typed or Claude's answer.

## 2. A killed session still has an end

Open Claude Code again, ask one question, then close the terminal window instead of typing `/exit`.

You should see `session_start` and `session_stop` lines but no `session_end`. That is expected: the Work tab treats the session as open until it has been unseen for 12 hours, then shows it as NO STOP.

## 3. Mark a task

In a Claude Code session in a repo, ask Claude to run:

```
djinn-desk work start demo/try-the-log
```

You should see `work start demo/try-the-log (session xxxxxxxx) logged`, with no warning.

## 4. A second start warns and closes nothing

Ask Claude to run `djinn-desk work start demo/second`.

You should see a warning naming `demo/try-the-log` as still open. Both tasks stay open.

## 5. Finish them

Ask Claude to run `djinn-desk work done demo/second` and `djinn-desk work done demo/try-the-log --note "walkthrough"`.

You should see two `logged` lines. `djinn-desk work done demo/never-started` should print a warning and log nothing.

## 6. The Work tab

Open the Desk (`/desk`) and click **Work** in the left rail.

You should see a row for each task, and one row per session for the time outside its tasks. Each row has a state badge with a word and a shape: DONE with a filled circle, OPEN with a hollow circle on a dashed badge, NO STOP with a stop sign on a double border, PARKED with two bars. `demo/try-the-log` shows "shared with another task", because `demo/second` was started while it was open.

## 7. Filters and CSV

Pick your name under **Person**, then click **Download CSV**. Open the file in a spreadsheet.

The spreadsheet should hold exactly the rows on the page (same count, same tasks), plus token columns. The summary line above the table should match the sum of the rows.

## 8. Grayscale

Turn on your system's grayscale filter (Windows: Settings, Accessibility, Color filters; Mac: Accessibility, Display, Color filters).

Every state should still be readable from its word and shape alone.

## 9. Reads (S11)

In a session with a task started, ask Claude to read two files, read one of them again in full, and search the repo once (Grep or Glob). Mark the task done, then reload the Work tab.

The task's **Reads** cell should say "4 read(s), 2 file(s)". Open it: "1 repeat(s)", an approximate token count of text, and the two files with how often each was read. Reading a long file page by page (with an offset) does not count as a repeat. Opening a screenshot or a PDF counts as a read, listed apart as "image or PDF read(s), not in that count".

Under the table, **Reads by task kind** shows one line per kind (the plan id, or the task id before its last ":" or "/"), with averages and the files read in the most tasks of that kind. No file contents and no search patterns appear anywhere on the page or in the CSV: paths only.
