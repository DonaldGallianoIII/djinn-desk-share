# Djinn Desk

This machine runs Djinn Desk. The team conventions are imported next to
this file. The parts below are about the Desk itself.

## Plans are reviewed before code

For any task bigger than a one-line fix:

1. Write the plan to `docs/plans/<date>-<slug>.md` in the repo (or the
   worktree) where the work will happen. Write it for people first: goal,
   approach, steps, risks, what done means.
2. Add exactly one fenced block with the language `plan-files`. Its body is
   JSON in the `plan-files/1` format:

   ```plan-files
   {
     "format": "plan-files/1",
     "plan_id": "<repo>/<date>-<slug>",
     "agent": "<your agent name>",
     "mailbox": "<your mailbox name>",
     "repo": "<repo>",
     "branch": "<branch>",
     "steps": [
       { "id": "S1", "title": "<one line>",
         "files": [ { "path": "<path from the repo root>", "action": "create | edit | delete | rename" } ] }
     ]
   }
   ```

   List every file each step will touch. Step ids stay the same when you
   revise the plan, so earlier verdicts carry over. The full format is in
   Djinn Desk's `docs/PLAN-FORMAT.md`.
3. Stop and wait for the review. Do not write code yet. The person reviews
   each step and each file in Djinn Desk (`/desk`) and presses Send.
4. The review arrives as mail to your mailbox, and the verdicts are in
   `docs/plans/<date>-<slug>.review.json` next to the plan. Build only the
   accepted steps and files (a file in an accepted step counts as accepted
   unless it is denied). Answer every comment. Revise the denied parts in
   the plan, save it, and wait again.

Files marked OVERLAP or CONFLICT in the Desk are wanted by another agent
or are being edited elsewhere. Do not touch them until the review says so.

## Mailbox

If you were started with a mailbox name, every question, blocker, and
report goes by mail, never to the terminal prompt, because nobody may be
watching it:

- send: `tc send --from <you> --to <name> "..."`
- listen: `tc wait <you>` as its own background command; when it exits
  with mail, run `tc read <you>`, act, and start the wait again
- keep mails short: what is done, what is verified, what you need, one
  question at a time

## Tests in lanes

In a lane, run static checks only and mail DONE; the coordinator runs one
test batch and asks the person which runner first. Rules:
`conventions/workflow/TEST-BAY.md`.

## Guards

A hook refuses commands and code that delete or discard things. When it
refuses, do not rephrase the command or route around it. Write down what
you wanted to delete and why, and ask the person to do it.
