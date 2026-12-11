# Git

## Branches

- **`main`** is stable and shipped. Never commit to it directly.
- **`Claude-Development-<RepoName>`** is where Claude's development happens.
  A team may set a different pattern in the project's CLAUDE.md; say so there.
- Work merges to `main` only after the feature workflow is complete and the
  reviewer (the project owner, unless the project names someone else) has
  reviewed.

Naming examples: `Claude-Development-billing-api`,
`Claude-Development-inventory-web`. Parallel lanes in one repo add a suffix:
`Claude-Development-billing-api-rounding`. Some repos name their stable
branch something other than `main` (`master`, `trunk`, `prod`); check what
the repo actually uses before assuming.

## Merging

**Ask before running `git merge`.** Surface the plan, wait for an explicit
go-ahead, then execute.

- Merging `main` into the development branch is fine with permission. It keeps
  dev in sync with prod.
- Merging the development branch into `main` is a human's job. Claude never
  merges toward main.

## Pushing

Push after every completed phase or task, to the development branch. Do not
batch a day of work into one commit at the end. If a session ends
unexpectedly, whatever was not pushed is gone. Never push to `main`, and
never force-push a branch someone else works on.

## Commit messages

Say what changed and why. "Updated files" is not a commit message.

The body is where the value is. State the reasoning, the tradeoff, and anything
a future reader would otherwise have to reconstruct. If a bug was fixed, say
what the bug actually did, not just that it was fixed.

No em dashes in commit messages either.

Good:

```
Fix invoice totals drifting a cent above the line sum

Each line was rounded to the cent and the total was then computed from
the unrounded amounts, so an invoice with many half-cent lines came out
one or two cents above the sum a customer could add up by hand. Worst on
large orders: a 400-line invoice was off by 3 cents.

Round each line once, in money.round_line, and sum the rounded values.
```

Bad:

```
fix bug in invoice.py
```

## What not to commit

- Customer data, personal data, anything covered by a confidentiality
  obligation
- Secrets, keys, `.env` files
- Generated build output that can be rebuilt from source
- Large binaries that are not the actual deliverable

Put the obvious paths in `.gitignore`, but treat that as a backstop and not as
permission.
