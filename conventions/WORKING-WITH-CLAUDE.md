# How to work with Claude

Nine practices. Each one has a short example from an ordinary project, a
billing service with invoices, totals, and a CSV export.

## 1. Discuss before you build anything large

Ask for a plan first. Approve the plan, then the code.

**Example.** You want invoice totals to round to the cent. Instead of "fix the
rounding", ask: "Propose how you would fix invoice rounding. Which files, what
tests, what could break." Claude answers that totals are rounded in three
places. You agree it should be one helper. Only then does it write code, and
the plan is saved under `docs/plans/` where you can accept or deny each step.

## 2. Small verified slices

One slice, run it, check it, commit it, next. A slice you have not run is not
done.

**Example.** The rounding fix has three parts: the helper, the call sites, the
CSV export. Slice one is the helper and its tests, run green, committed. Slice
two moves the call sites onto it and runs the full suite. The export comes
last. If slice two breaks something, you know which twenty lines did it.

## 3. Write briefs, not wishes

Goal, what is already ruled out, the files to read, the scope boundary, what
"done" means. The agent knows only what the brief says.

**Example.** A wish: "Look into the slow export." A brief: "The CSV export of
the March invoices takes 40 seconds for 12,000 rows. The database query is
fast (0.3 s, already measured). Read `src/export.py` and `src/money.py`. Find
where the time goes. Do not change the file format. Done means a measured
time and the line responsible."

## 4. Blind reviews

A reviewer gets the code, not your conclusion. One fresh session per reviewer,
because a reviewer that has read another's report starts agreeing with it.
`/djinn:review` does this for you.

**Example.** You believe the bug is in the tax step. If you tell the reviewer
that, it will find something in the tax step. Instead, hand it the diff and
the failing invoice, and nothing else. It may point at the discount step, and
it may be right.

## 5. Planted breaks

Before trusting a test or a reviewer, break the code on purpose and confirm it
fails. A check that cannot fail is not a check.

**Example.** Claude reports that `test_rounding` covers the half-cent case.
Change the helper to round down instead of half up, run the test, and watch it
fail. If it still passes, the test was not checking what it claimed. Put the
helper back and confirm the file matches the original (`git diff` shows
nothing).

## 6. A relay coordinator

For multi-session work, one coordinator session holds the plan. Workers never
wait at their own prompt: they mail the coordinator what is done, what is
verified, and one question at a time.

**Example.** Two workers run at once: one on the rounding helper, one on the
export. The export worker needs to know whether totals are already rounded
when they reach it. It mails that one question to the coordinator and keeps
working on the parts that do not depend on the answer, instead of sitting at
a prompt nobody is watching.

## 7. Honest reporting

Untested says untested. Partial says which part. Ask Claude for the evidence
(the command it ran and its output), not the adjective.

**Example.** "The export is fixed" tells you nothing. "Ran
`pytest tests/test_export.py`: 14 passed. Timed the March export: 40 s before,
3.1 s after. Did not test the PDF export, which shares the helper" tells you
what is proven and what is still open.

## 8. Read results as pages

Plans, reviews, and QA scripts open in DjinnIDE's Docs panel, not as terminal
scroll.

**Example.** A review comes back with eleven findings across six files. In the
terminal it is a wall of text that scrolls away. In the Docs panel it is a
ranked list with headings, file links, and the verdict at the top, and you can
keep it open while you read the code.

## 9. Record what you learn

A bug that bit once goes into the known-bugs catalog, so every later review
checks for it.

**Example.** A restore function appended invoices to a list without clearing
it first, so a second load showed every invoice twice. After the fix, add an
entry to `docs/known-bugs/` ("Restore or init appends without clearing") with
what to grep for. The next review that touches a restore function checks for
it automatically. See `code/KNOWN-BUGS.md`.
