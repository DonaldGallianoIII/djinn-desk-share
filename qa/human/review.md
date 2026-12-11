# Human review walkthrough

Model:  Claude Opus 5.5, 2026-11-22
Status: not yet walked by a person. The build session verified steps 2 to 6 with qa/bot/review-screens.mjs (Chromium, a fixture repo) and steps 7 and 8 with tests/reviews.test.mjs, on Linux. Mac and native Windows untested.

Do each step in order. Each one says what you should see. If you see something else, stop and write down the step number, what you did, and what you saw.

## 1. Open the Review tab

Open the Desk (`/desk`) in a repo with a few committed Markdown files, and click **Review**.

You should see the worktree's counts with a bar and a legend in words (human reviewed, changed since review, not reviewed), then the folders and files at the root. Every file starts as NOT REVIEWED (hollow circle, dashed badge). Files whose header has a `Status:` line show "agent says:" with that line.

## 2. Mark one file

Click **Mark reviewed** on one file.

The file turns HUMAN REVIEWED (check mark), with your git user name and today's date. A file `.djinn/reviews.jsonl` now exists in the repo.

## 3. Mark a folder

Click **Mark folder** on a folder.

A dialog names the number of files and the commit. Accept it. Every file under the folder turns HUMAN REVIEWED.

## 4. Mark a backlog

Type a note in the box ("What was read, and when"), for example "read during the November walks". The button **Mark everything at this commit as reviewed** is disabled until you do. Click it and accept the dialog.

Every committed file turns HUMAN REVIEWED, with your note.

## 5. An edit turns a file back

Change one reviewed file in an editor and save it. Reload the page.

That file reads CHANGED SINCE REVIEW (circular arrow, double border). Everything else holds.

## 6. Undo

Click **Undo** on a reviewed file.

It reads NOT REVIEWED, or CHANGED SINCE REVIEW if an older version of it was reviewed too. The ledger gained a line; no line was removed.

## 7. The command line

In the repo, run `djinn-desk review-status`. You should see the counts and the percent reviewed, and the changed file listed. Run `djinn-desk reviewed <one file>`: it says "marked 1 file(s) reviewed".

## 8. Share it

Commit `.djinn/` (the ledger and its `.gitattributes`). A teammate who pulls sees the same states on their Desk.

## 9. Grayscale

Turn on your system's grayscale filter. Every state should still read from its word and shape, and the bar segments from their hatching and the legend.
