# A snappy Desk: cold start, warm reloads, the same marks

Model:  Claude Opus 5.5, 2026-11-29
Status: not yet walked by a person. Plan docs/plans/2026-11-29-desk-state-snappy.md, steps S1 to S7.

Ten minutes. Do each step in order. Each one says what you should see. If you see something else, write down the step number, what you did, and what you saw.

## 1. Cold start (first paint)

1. `node desk/bin/djinn-desk.mjs stop`, then `node desk/bin/djinn-desk.mjs open`.
2. **See:** the Plans panel draws in under a second. The status bar may say "Checking uncommitted files; CONFLICT marks follow".
3. **See:** within about 15 seconds that line goes away by itself, and CONFLICT marks (◆, double border) show where files are uncommitted in another worktree.

## 2. Timings in the status bar

1. Reload the page.
2. **See:** the status bar ends with a line like "State 40 ms (server 6 ms), parse 15 ms, draw 120 ms". Write the four numbers down here:

| Run | State | Server | Parse | Draw |
|---|---|---|---|---|
| Cold (after step 1) | | | | |
| Warm reload | | | | |

3. If draw is over 1 s, say so: that decides stage D of the plan (a slim list with plan text on demand).

## 3. Warm reloads answer 304

1. Open the browser's developer tools, Network tab, and reload twice.
2. **See:** the second `/api/state` shows status 304 and a few hundred bytes, not 1.5 MB.

## 4. The marks did not change

1. Open the plan with the most marks. Count its ▲ EX-OVERLAP and ◆ EX-CONFLICT rows.
2. Compare with the same plan before the change (an older screenshot, or a server started from commit 6dae895).
3. **See:** the same rows and the same counts. A plan copied into many lanes shows "also in N other worktrees" once, never an overlap with itself.

## 5. Live edits are still instant

1. Have an agent edit a file that an open plan names.
2. **See:** EDITING NOW appears within a few seconds. Its uncommitted-file mark can lag up to about 25 seconds (the owner accepted that, 2026-11-29).

## 6. Stop watching, then watch again (do this on a throwaway repo only)

1. Plans panel, open "Watched repos", press Stop watching next to a small test repo.
2. **See:** a confirm that says nothing on disk is deleted. Say yes. Within about 15 seconds its plans leave the list.
3. `node desk/bin/djinn-desk.mjs open --repo <that repo>`.
4. **See:** it is back in "Watched repos", and its plans return after the next scan.

## 7. Light, dark, greyscale

1. Switch the theme with the Theme button, then view the page in greyscale (the OS color filter).
2. **See:** the timing line, the "Checking uncommitted files" line and the Stop watching buttons read in words. Nothing depends on color.
