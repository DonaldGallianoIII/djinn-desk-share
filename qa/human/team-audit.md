# Team audit walkthrough: a task, a backlog, a report, the Team page

Model:  Claude Opus 5.5, 2026-11-22
Status: not yet walked by a person. The build session checked steps 2 and 3 with tests/worklog.test.mjs and qa/bot/work-screens.mjs, step 4 with tests/reviews.test.mjs and qa/bot/review-screens.mjs, steps 5 to 7 with tests/report.test.mjs, and steps 8 to 10 with tests/team.test.mjs and qa/bot/team-screens.mjs (Chromium, demo data). A shared network drive as the team folder is untested; so are Mac and native Windows.

Two people make this walk best: you, and one teammate who publishes a report into the same folder. Alone works too; step 9 then shows one person.

Do each step in order. Each one says what you should see. If you see something else, stop and write down the step number, what you did, and what you saw.

## Before you start

- Djinn Desk installed (`djinn-desk doctor` ends with 0 fail).
- A shared folder both of you can write: a shared drive, or for a solo try any empty folder.
- A repo you can commit to. A scratch clone is fine.

## 1. Set the team folder

Run the installer again and answer the new question with your shared folder:

```
./install.sh
Team folder for reports, a shared drive everyone can write (blank for none): /path/to/shared/djinn-reports
```

Then run `djinn-desk doctor`.

You should see `PASS    team folder writable: /path/to/shared/djinn-reports`. With a folder you cannot write, you see FAIL with the reason instead.

## 2. Run a task

In Claude Code, in your repo, ask Claude to run `djinn-desk work start walk/team-audit`, then to read two files of your choice and make one small edit, then to run `djinn-desk work done walk/team-audit`.

You should see `work start walk/team-audit (session xxxxxxxx) logged` and later `work done walk/team-audit ... logged`, with no warning.

## 3. See it on the Work tab

Run `/desk`, open **Work**.

You should see a row `walk/team-audit` with the word DONE and a filled circle, your name, the repo, an active time, a Reads cell saying how many reads and files, tokens and an estimated cost.

## 4. Mark a backlog reviewed

Open **Review**, pick the repo, type a note such as `read during the team audit walk`, and click **Mark everything at this commit as reviewed**. Confirm the count it asks about.

You should see every file as HUMAN REVIEWED with a check mark. Commit `.djinn/reviews.jsonl` so the team sees it.

## 5. Make your report

```
djinn-desk report
```

You should see one summary line (tasks, hours, output tokens, estimated cost, how many repos of review coverage) and two `wrote` lines: a `.json` and a `.csv` under `~/.djinn-desk/reports`.

## 6. Check what the report holds

Open the `.csv` in a spreadsheet and the `.json` in any text viewer.

You should see counts, times, task ids, repo and branch names, model names and file paths. You should not see anything you typed to Claude, anything Claude wrote back, any file's contents, or any path outside the repo (those show as `<outside the repo>`), and no session ids. If you do, stop: that is a privacy bug.

## 7. Publish it

```
djinn-desk report --publish
```

You should see `wrote /path/to/shared/djinn-reports/<your-name>-<machine>-<date>.json` and the `.csv` beside it. Running it again the same day replaces those two files rather than adding new ones.

Ask your teammate to run `djinn-desk report --publish` too.

## 8. Open the Team page

In the Desk, open **Team**.

You should see five headline numbers (active hours, estimated cost, output tokens, tasks done, people), then **By person, most active hours first**, with a bar and the number written beside each bar. The person with the most active hours is at the top.

## 9. Read it the way a lead would

Check that:

- **By person and week** lists the newest week first, and your `walk/team-audit` hours are in this week.
- **Human review coverage by repo** shows your repo with the percent reviewed, the hatched bar, and the counts in words (human reviewed, changed since review, not reviewed). It names who reported it and at which commit.
- **Reads by task kind** has a `walk` row with average reads and the files read in the most tasks.

Then switch the page to grayscale (on Windows: Settings, Accessibility, Color filters; on a Mac: Accessibility, Display, Color filters) and check that every number and state still reads without color.

## 10. Download for leadership

Click **Download hours CSV** and **Download coverage CSV**.

You should see a line under the buttons naming how many rows were saved. Open the hours file in a spreadsheet: one line per person per week. Its Active hours column adds up to the headline Active hours (within rounding).

## 11. A bad file is named, not hidden

Put any `.json` file that is not a report into the team folder (an empty `{}` saved as `junk.json` will do), then click **Reload** on the Team page.

You should see a SKIPPED card naming `junk.json` and why it was not counted. The numbers above do not change. Remove `junk.json` yourself afterward.
