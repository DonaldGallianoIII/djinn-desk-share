# Decision cards walkthrough

Model:  Claude Opus 5.5, 2026-12-10
Status: walked by a bot 2026-12-10 (a script following each step against a scratch Desk, plus qa/bot/cards-screens.mjs): 40 checks, all pass after two fixes the walk found (keyboard focus fell to the page when the rail redrew; a new card could go unannounced to an open page). Not yet walked by a person: see "Only a person can check" at the end. Linux (WSL) Chromium only; Mac and native Windows untested.

Do each step in order. Each one says what you should see. If you see something else, stop and write down the step number, what you did, and what you saw.

## 1. Send a card from a session

In any session, write the example card from `docs/CARD-FORMAT.md` (the JSON inside the `desk-card` block) to a file, say `card.json`, and run:

```
djinn-desk card send card.json --from w1
```

You should see `Sent card w1/2026-12-10-map-size to desk. The answer comes back to w1.`

Now break it: change `"suggested": "A"` to `"sugested": "A"` and run the same command. You should see two errors, each starting `line N:` (one says `unknown field "sugested"`, one says `missing "suggested"`), and no mail is sent.

## 2. See it in the Desk

Open the Desk (`/desk`). The first tab in the rail is **Cards**, with a count (2: the card has two questions). The browser tab title starts `(2)`.

Click **Cards**. You should see the card's title, a `■ BLOCKS AGENT` badge and "w1 asks, example-game", then one box per question. Each box has:

1. `Q1 How big is the map?` with a `○ OPEN` pill on the right (hollow circle, dashed edge).
2. `Sim wiring, <today>` under it.
3. Four labeled rows: What, Example, Why it matters, My suggestion.
4. The options as full-width rows. The suggested one has the word `suggested` in a box. The last row is "Something else: I write it in the box below".
5. A box: "Your own answer, or a note on the option you picked."
6. "Not answered yet."

At the top: **Open (2)** pressed, and **All (2)**.

In any Claude Code session that uses the Desk's status line, the bottom line now ends with `○ 1 card open (2 questions), ■ 1 blocks an agent`. Close the Desk tab: the line still says it. After step 9 that part goes away.

## 3. Answer with the suggestion and a note

In Q1, click "128 by 128". Type "keep the gates where they are" in the box.

The pill turns `● ANSWERED` (filled dot, solid edge). The status line reads "Answered: 128 by 128, with a note. Saved." The bar under the card reads "1 of 2 answered. 0 changed from the suggestion. Saved."

## 4. Pick something other than the suggestion

In Q2, click "1x, 3x, 10x, 20x".

A `⇄ CHANGED FROM SUGGESTED` flag appears under the options and the box's left edge turns double. The bar reads "2 of 2 answered. 1 changed from the suggestion."

## 5. Write your own

In Q2, click "Something else". Leave the box empty. The status reads "Write your answer in the box below." and the pill goes back to OPEN. Type "1x, 5x, 20x, plus a pause key". The pill reads ANSWERED again.

## 6. The answers are saved on the server

Reload the page and click **Cards**. Every pick and every note is still there.

## 7. Check without color

Turn on greyscale (Windows: Settings, Accessibility, Color filters, Grayscale; or Ctrl+Win+C if filters are on). Every state still reads: OPEN and ANSWERED by word and shape, `suggested` by word, CHANGED FROM SUGGESTED by word and double edge, BLOCKS AGENT by word and square. Turn greyscale off.

## 8. Keyboard only, and phone width

Without the mouse: Tab to Q1's options, use the arrow keys to move the pick, Tab to the box and type, Tab on to **Save and send**. Every focused thing has a visible outline.

Make the window narrow (under 760 px wide). The rail becomes a row of tabs, the labeled rows stack, and the buttons fill the width.

## 9. Save and send

Click **Save and send**. If a question is still open, the button says how many go back as later.

You should see "➤ SENT ... sent to w1. It is under All." The card leaves the Open list; the count drops. Click **All**: the card is there with `➤ SENT`, read only, with what you sent.

In the session: `tc read w1` (or the Mailbox tab, inbox w1) shows a mail that starts `ANSWER to card w1/2026-12-10-map-size`, lists each question with your pick (CHANGED where you changed it), and ends with a `desk-answer` block. If the Desk's config.json names a `cards_coordinator` mailbox, that inbox has one line about it; with no such key, no other mail goes out.

## 9b. Dismiss a card

Send the example card again with `"revision": 2` (the first one was answered). Click **Dismiss** under it and accept the question. The card leaves Open; under **All** it shows `✕ DISMISSED`, "Dismissed, told w1", and each question says "Dismissed: closed without an answer." `tc read w1` shows a mail that starts `DISMISSED card` with `"choice": "dismissed"` for every question, and none of your picks or notes.

## 10. A broken card in the Desk

Send a mail to `desk`, in the mail root the Desk reads, whose body is a `desk-card` block holding `"questions": []`. With tc, set `TC_ROOT` to that mail root (the `mail_root` in the Desk's config.json) and run:

```
tc send --from w9 --to desk
```

Type the block, then Ctrl+D. Within a few seconds the Cards tab lists it under "Cards that could not be shown" with `! ERROR` and the line, and inbox w9 gets one mail starting `CARD NOT SHOWN`. Waiting longer sends no second mail.

## Only a person can check

The bot walk checked every "you should see" above against the page text, the computed styles and the mailboxes. These it cannot judge:

1. **Your own browser on Windows.** The bot ran headless Chromium on Linux. Fonts, the radio dot and the focus outline may look different in Edge on Windows.
2. **The OS greyscale filter (step 7).** The bot greyed the page with a CSS filter and I read the pictures. Windows Color filters work on the whole screen; look once with them on.
3. **Whether the focus outline is easy to see (step 8).** The bot checked that every option and box draws an outline when focused, not that you can spot it at a glance.
4. **A screen reader.** (An axe-core audit, `qa/bot/cards-a11y.mjs`, finds no WCAG 2.1 A or AA problems in any card state, light and dark; it checks labels, roles and contrast, not how a reader sounds.) Each question is a labeled group and the status lines announce changes (`aria-live`); nobody has listened to it.
5. **Whether it reads like your reference page.** Layout, spacing and wording are a judgment call.
6. **A real agent's card.** The walk used the example card. The first card from a working session, and that session waking on the answer, is the real test.
