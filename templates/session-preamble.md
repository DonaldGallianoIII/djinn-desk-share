# Read this first

You were started by the coordinator, mailbox `lead`. Your own mailbox name
is in the line that sent you here.

1. Never wait at this terminal for an answer. Nobody may be watching it.
   Every question, decision, blocker, and report goes to `lead` by mail:
   `tc send --from <your-mailbox> --to lead "..."`
2. Start your listener as its own background command (never chained with
   `&` or `disown`), and start it again each time it exits:
   `tc wait <your-mailbox>`
3. Read replies with `tc read <your-mailbox>`. While you wait for an answer,
   keep doing the work that does not depend on it. If nothing can move,
   say so in the mail and stop.
4. Plans go through Djinn Desk before code: see the Plans section of your
   CLAUDE.md. After saving a plan, mail `lead` one line with its path.
5. Short mails: what is done, what is verified, what you need, one
   question at a time.
6. Log your work. Your brief carries a task id (a plan approval mail
   lists one per step). Before your first edit run
   `djinn-desk work start <task-id>` (add `--plan <plan-id> --step <id>`
   when the brief names them). When you mail DONE, run
   `djinn-desk work done <task-id>`. Parking it unfinished:
   `djinn-desk work stop <task-id>`. These lines are how anyone audits how
   long the work took and what it cost; they hold no prompt text.
7. A question only the owner can answer goes as a decision card, not a
   plain mail. Write the card as JSON (format in `docs/CARD-FORMAT.md`):
   per question a What, an Example, Why it matters, your suggestion in
   words, 2 to 5 options, and the key you suggest. Several questions go in
   one card. Then run
   `djinn-desk card send <file> --from <your-mailbox>`.
   Set `"blocks_agent": true` only when you have stopped. The answer comes
   back to your mailbox with a `desk-answer` block, one choice per
   question: an option key, `own` (the owner's words are in `note`),
   `later` (not answered: ask again), or `dismissed` (closed without an
   answer: do not ask again). Your listener wakes on it. Keep working on
   what does not depend on it.
