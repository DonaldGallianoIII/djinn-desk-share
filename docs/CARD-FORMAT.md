# Decision cards: the `desk-card/1` and `desk-answer/1` formats

A decision card is how an agent asks the owner a question it cannot answer itself. The agent mails a card; the Desk
shows it on the Cards tab; the owner picks an option or writes their own; **Save and send** mails the answer back.

Both formats ride inside ordinary mail as one fenced block. No change to tc or deskmail.

The validator is `desk/static/card-model.js` (`parseCard`). `djinn-desk card check FILE` runs it.

## What the owner sees

One box per question:

1. The question as a title, numbered Q1, Q2 in card order, with the topic and the mail's date under it, and an `○ OPEN` or `● ANSWERED` pill on the right.
2. A labeled grid: **What**, **Example**, **Why it matters**, **My suggestion**.
3. Your options as full-width rows. The suggested one carries the word `suggested`. The Desk adds the last row itself: "Something else: I write it in the box below".
4. A box: "Your own answer, or a note on the option you picked."
5. A status line: "Not answered yet." until there is an answer.

Every change saves at once. Save and send, under the card's last question, mails the answers. A question left
unanswered goes back as `later`: ask it again.

## Sending a card

Write the card as JSON in a file, then:

```
djinn-desk card send card.json --from <your-mailbox>
```

`card send` validates the card (on any error it prints every error with its line, exits 1, and sends nothing),
builds the mail, and sends it to the Desk's mailbox, `desk`. `djinn-desk card check card.json` only validates.
A session without djinn-desk on its path pipes the rendered mail into tc:

```
djinn-desk card render card.json | tc send --from <your-mailbox> --to desk
```

## The card

```desk-card
{
  "format": "desk-card/1",
  "card_id": "w1/2026-12-10-map-size",
  "title": "Two calls before the sim goes in",
  "intro": "Both block wiring the sim into the page.",
  "blocks_agent": true,
  "repo": "example-game",
  "questions": [
    {
      "id": "1",
      "question": "How big is the map?",
      "topic": "Sim wiring",
      "what": "The sim builds 128 by 128 tiles. The page draws 64 by 64.",
      "example": "A gate at tile 100,100 exists in the sim and is off the page's map.",
      "why_it_matters": "Changing the size after saves exist means converting every save.",
      "suggestion": "128 by 128, with the page reading the size from the sim so the two cannot drift.",
      "options": [
        { "key": "A", "label": "128 by 128", "what": "The page reads the size from the sim." },
        { "key": "B", "label": "64 by 64", "what": "Shrink the sim's map and move the gates." }
      ],
      "suggested": "A"
    },
    {
      "id": "2",
      "question": "Which speeds go on the speed buttons?",
      "what": "The sim offers 1x, 5x and 20x. The page was built with four speed buttons.",
      "example": "At 20x a game day passes in about 4 seconds.",
      "why_it_matters": "The money pacing is tuned to the speeds; four buttons means retuning it.",
      "suggestion": "Use the sim's three speeds and have the page read the list from the sim.",
      "options": [
        { "key": "A", "label": "1x, 5x, 20x" },
        { "key": "B", "label": "1x, 3x, 10x, 20x" }
      ],
      "suggested": "A",
      "own_answer": { "hint": "Other speeds? List them." }
    }
  ]
}
```

### Card fields

| Field | Required | Rule |
|---|---|---|
| `format` | yes | exactly `desk-card/1` |
| `card_id` | yes | up to 120 characters: letters, digits, `.` `_` `-` `/`. Stable across revisions. Convention: `<mailbox>/<date>-<slug>` |
| `revision` | no | whole number, 1 or more, default 1. A higher revision of the same `card_id` from the same sender replaces an open card |
| `reply_to` | no | the mailbox the answer goes to (deskmail's name rule: letters, digits, `.` `_` `-`, not dots only). Default: the mail's sender |
| `title` | yes | one line, up to 120 characters |
| `intro` | no | up to 1,000 characters |
| `blocks_agent` | no | `true` when the sender has stopped until it hears back. Sorts the card first and shows BLOCKS AGENT |
| `repo`, `branch`, `plan_id` | no | one line each, up to 200 characters |
| `questions` | yes | 1 to 40 |

### Question fields

| Field | Required | Rule |
|---|---|---|
| `id` | yes | up to 16 characters, unique in the card. The answer names questions by it |
| `question` | yes | one line, up to 200 characters |
| `topic` | no | one line, up to 60 characters. Shown with the mail's date |
| `what` | yes | what the question is about, up to 800 characters |
| `example` | yes | one concrete case, up to 800 characters |
| `why_it_matters` | yes | what goes wrong if it is answered wrong, up to 2,000 characters |
| `suggestion` | yes | your pick and why, in words, up to 800 characters |
| `options` | yes | 2 to 5. Do not add "Something else"; the Desk adds it |
| `options[].key` | yes | one capital letter, unique in the question |
| `options[].label` | yes | one line, up to 80 characters |
| `options[].what` | no | what happens if picked: one line, up to 300 characters |
| `suggested` | yes | one of the question's option keys |
| `own_answer` | no | `{ "hint": text }`, up to 200 characters: the box's placeholder |

Long text fields (`intro`, `what`, `example`, `why_it_matters`, `suggestion`) may be one string or a list of lines.
Text is plain: line breaks are kept, nothing is rendered as Markdown or HTML. An unknown field is an error, so a typo
(`sugested`) is caught when you send, not dropped. Every error names its line.

## The answer

Save and send mails the card's `reply_to` (else its sender) from the `desk` mailbox. Readable lines first, then one
`desk-answer` block:

```
ANSWER to card w1/2026-12-10-map-size, revision 1: Two calls before the sim goes in
1 of 2 answered. 1 changed from the suggestion. 1 not answered, sent as later: ask again.

Q1. How big is the map?
    Something else (CHANGED, you suggested A):
      96 by 96, and keep the gates where they are.
Q2. Which speeds go on the speed buttons?
    Not answered: ask again later.
```

```desk-answer
{
  "format": "desk-answer/1",
  "card_id": "w1/2026-12-10-map-size",
  "revision": 1,
  "answered_at": "2026-12-10T10:40:00.000Z",
  "answers": [
    { "id": "1", "choice": "own", "suggested": "A", "note": "96 by 96, and keep the gates where they are." },
    { "id": "2", "choice": "later", "suggested": "A", "note": "" }
  ]
}
```

| Field | Rule |
|---|---|
| `answers[].choice` | an option key; `own` (the answer is in `note`); `later` (not answered: ask again); or `dismissed` (see below) |
| `answers[].note` | the text in the box, up to 4,000 characters; may come with any choice. Empty string when none |
| `answers[].suggested` | the card's suggestion, repeated so the agent can see what changed without keeping the card |

Every question in the card gets one answer, in card order.

The Desk notes how each answer went out: from the Desk page, or by a script calling its API (shown under All). It is a
record of honest callers, not a check: a script can claim to be the page.

### Dismissed

The owner can close a card without answering it (**Dismiss** under the card). The agent then gets a mail that starts
`DISMISSED card <card_id>` and whose `desk-answer` block has `"choice": "dismissed"` for every question, with an empty
note. It means: do not ask these again unless something changes. An agent blocked on one picks the safest path or
stops and says so.

## When a card is broken

A card the Desk cannot read shows as `! ERROR` with every problem and its line, and the sender gets one mail with
the errors (unless someone already read the card mail). Fix the card and send it again.

A card mailed again with the same `card_id` and `revision` after it was answered is shown the same way: raise
`revision` to ask again.
