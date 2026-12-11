# Voice

Baseline rules for anything written: prose, UI copy, docs, code comments,
commit messages, and chat replies.

**Register is per project. These rules are not.** A playful consumer app and a
compliance report sound nothing alike, and each can keep its own voice doc for
that. What follows holds in both.

---

## The hard rules

### No em dashes. No en dashes.

Not anywhere. Use a period, a colon, a comma, or parentheses.

The em dash is one of the clearest tells that a machine wrote something.
Readers who notice it stop trusting the rest of the page, and that costs most
on material published under a person's or the company's name.

Ranges get written out: "20 to 40 seconds", not "20-40 seconds".

This rule is a team taste call. It ships on. A team that wants it off says so
in its CLAUDE.md and removes the two characters from `voice-rules.yaml`.

### No machine register

The full banned list is `../tools/voice-rules.yaml`. The pattern behind it:

| Instead of | Write |
|---|---|
| "It's important to note that X" | X |
| "Let's dive into" / "Let's explore" | Just start |
| "Not only X, but also Y" | Two sentences |
| "X isn't just Y, it's Z" | Say what X is |
| "In today's fast-paced world" | Nothing. Delete it. |
| "delve", "unlock", "elevate", "seamless" | The plain verb |
| "plays a crucial role in" | What it actually does |
| "In conclusion" | They can see it is the end |

The common thread is throat-clearing and inflation. Both waste the reader and
neither survives being read aloud.

### The tells, and why frequency is the tell

None of the banned phrases is wrong in isolation. The tell is the frequency.
A person does not reach for the same ten connectives across every subject
they write about, and a model does. One repo once held eight uses of "load
bearing", every one of them written by an agent, in code comments and plans.

The families, each with a reason it reads as machine:

- **Trailers.** "Here is why that matters", "this is important because",
  "and here's why". Announcing a point instead of making it. A good writer
  says the thing and lets the reader decide it mattered. A model writes the
  trailer first.
- **Intensifiers standing in for evidence.** "Genuinely", "honestly" as a
  discourse marker. Everything else you wrote was honest too. Give the
  evidence.
- **Definition filler.** "At its core", "multifaceted", "nuanced", "pivotal",
  "ever-evolving". Define it, or name the sides.
- **Hedging frames.** "Many perspectives", "it depends on your situation"
  with no branches. Take the position or name who disagrees.
- **Reassurance scaffolding.** "The good news is". State the fact.
- **Borrowed metaphors.** Nothing "has teeth". Say what actually happens: it
  is logged, it is enforced, it fails the build.
- **Self-blame.** Never "that is on me", "my apologies", "I take full
  responsibility", "I dropped the ball". State what happened. "I am behind"
  is the ownership; appending a blame clause says it twice and the second
  time is the tell. "I am sorry" once, only where there is a real cost to a
  real person.

### Spoken register in written work

Dictated notes and chat messages carry slang and profanity that do not belong
in docs, UI copy, or anything a customer reads. The job is to **keep the
meaning and change the register**: "the old export sucks" means the old
export is slow or wrong, so say which. Do not flatten a sentence into nothing
because a phrase in it was informal. The checker's `banned_slang` list
enforces the common cases.

### Punchy

Short sentences carry the weight. Vary the length so it does not drone, but when
a sentence matters, cut it to the bone.

### Specificity is the point

"The first 200 rows" beats "early in the file". "Fails on invoices with a
negative line item" beats "has edge-case issues". "Export takes 40 s for
12,000 rows" beats "the export is slow". "We have no paying customers yet"
beats "we are early".

Precise beats safe. Vague writing is writing that has not decided what it
means.

### Say the uncomfortable part plainly

"This is the one that gets missed." "That was untested." "The fix did not
work." Hedged writing is forgettable writing, and hedged reporting is worse
than that.

---

## Analogies

A good analogy points at a physical mechanism the reader already knows. An
example of the shape:

> A database index is like the index at the back of a book. To find every
> page that mentions "refund", you look up the word and get page numbers,
> instead of reading the whole book. Adding pages means updating the index
> too, which is why writes get slower as you add indexes.

Four sentences, and it does more than a paragraph about B-trees.

**Rules for analogies:**

1. **Reach for one when a concept has a physical mechanism.** Not for
   everything. A forced analogy is worse than a plain definition.
2. **Name where it breaks.** A book index is a sorted list you scan by eye;
   a database index is a tree the engine walks in a few steps, and it can
   cover several columns at once. Saying where the picture stops being true
   is what separates teaching from hand-waving.
3. **One picture per concept, reused everywhere.** Store them in a data file so
   the doc, the slide, and the onboarding guide all use the same one. Three
   different metaphors for one idea teaches none of them.
4. **Never present an invented analogy as someone else's.** Mark entries as
   approved (reviewed, use freely) or proposed (drafted, not approved, must
   not ship). Only the doc's owner promotes one.

---

## Sourcing

Anything referenced gets a title and a live URL, at the end of the artifact.
Slides get source slides. Documents get a source list. A claim a reader cannot
trace is a claim they cannot check.

If a citation is being written from memory, say so, and mark it for
verification. A confidently wrong citation is worse than no citation.

---

## Structure

- **The last line of a section is a gift.** End on the thing worth remembering,
  not a summary of what was just said.
- **Lead with the mechanism, then the consequences.** Give the reader the one
  idea that lets them derive the rest.
- **Never explain that you are about to explain.** Start at the first real word.

---

## Plain talk: decisions, bugs, features, and how code works

The shape for any reply where a person has to decide something, or understand
a bug, a feature, or how a piece of code works. Replies that are accurate can
still leave the reader overwhelmed when status, warnings, and decisions arrive
in one block. This shape fixes that: readers answer several open decisions in
one line when each is laid out this way.

**Plain words, full depth.** Low jargon is not dumbed down. The worked
example below is plain and it is also exactly right.

Number the items so the reader can answer by number. Send as many as are worth
talking about, then stop and wait. No fixed count. Each item gets four parts:

1. **What.** Two versions, one after the other.
   - **Developer:** the real terms, stated precisely.
   - **Plain:** the same thing for someone outside the field, in words they
     already use.

   Both, because the reader often has to explain the work later to people
   without the context, and the developer version keeps them fluent with
   technical people. An item with no technical side (a business rule, a
   pricing choice) gets the plain version only. A forced developer version is
   noise.
2. **How it plays out.** One worked example, not a description. For a
   decision, real numbers. For code, one real input followed through it.
3. **Why it matters.** What breaks, or what it costs, if we get it wrong.
   Consequence, not "this is incorrect".
4. **Suggestion.** One pick, and whether anything is blocked while the reader
   decides.

An example:

> **1. Markup or margin**
>
> **What:** two ways to measure the 28%. Markup compares profit to what you
> paid. Margin compares profit to what you charged.
>
> **How it plays out:** you pay a supplier $400. Markup: the customer pays at
> least $512. Margin: at least $555.56.
>
> **Why it matters:** build markup when the business means margin, and every
> order between $512 and $555 passes a check it should fail.
>
> **Suggestion:** ask the business one question: "On a $400 supplier cost,
> is the minimum we charge $512 or $556?" Nothing is blocked meanwhile. It is
> one setting.

And the two versions of What, on a technical item:

> **Developer:** a database trigger on each audited table runs on every
> insert, update and delete, and writes the acting user, a timestamp, the
> action and the full row into `audit_log`, which is append-only.
>
> **Plain:** every time anyone adds, changes or deletes a record, the system
> writes a line in a logbook: who, when, and what the record looked like.
> Nobody can erase a line.

**Rules around the items:**

- **Status and asks are separate.** "What is done" in one block, "what I need
  from you" in another. Mixing status, warnings and decisions in one list is
  what causes the overwhelm.
- **Every internal label is explained on first use, or dropped.** Decision
  IDs, finding codes, migration numbers, branch names. Each unexplained one is
  a word the reader has to look up.
- **Analogies only when they help,** and from things most people already know
  (a logbook, a receipt, a thermostat), not from any one hobby or field. Say
  where the analogy breaks, as in the Analogies section above.
- **Short status updates skip the shape.** "Phase 7 is done, 536 tests pass"
  needs nothing more.

---

## Enforcement

`../tools/check_voice.py` fails the build on banned characters and phrases.
Rules live in `../tools/voice-rules.yaml` so they can be edited without touching
code. Copy both into a project and wire up `npm run voice`.

The checker also emits warnings, for things like "very", "utilize", and "robust",
which are usually weaker than the word actually meant. Warnings do not fail the
build, so the check stays useful rather than becoming noise. Bare forms of the
marker words ("honestly", "genuinely", "this is where", "ultimately") warn
rather than fail, because the same words have real work to do in a sentence
that is not a hinge.

One exemption list, `phrase_check_exempt`, covers files that quote machine
phrases in order to ban them (this file, the rules file, a style guide). A
directory entry ends in a slash. Characters are checked everywhere regardless.

`../tools/check_american.py` is optional. A team that writes for an American
audience can wire it in to fail on British spellings.
