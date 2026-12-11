# Driving a third-party page

Rules for any tool that acts on a site it does not own: a bot in an embedded
web view, a browser extension, a Selenium or Playwright script. These rules
came out of building and reviewing tools of that kind; the failures behind
them are in `known-bugs/any-language/driving-a-third-party-page.md`.

## Wait on signals, with a ceiling

Every wait polls a readiness signal the page owns, every `pollMs`, and moves
on the moment it fires plus a short settle. The fixed sleep it replaced is
kept as that spot's ceiling, so a wrong signal costs time and never safety.
Every wait has a label. The run log ends with how long the run took, how
much the signals saved against the ceilings, and which labels never fired,
so a signal that is wrong for the live site shows up as the same label on
every run.

A signal is specific to the state being waited for, not to the page. It
anchors on the page's own words (a result header naming the search term, a
modal's own sentence, a confirmation's own sentence), never on a bare button
that other screens also carry. Text is the signal. Color never is. A signal
that waits for success also accepts a validation message as terminal, so a
refused save does not wait out the ceiling.

Test the wait with a fake page whose answers are scripted: fires on the
third poll means two polls plus settle; never fires means exactly the
ceiling and a logged label; a throwing poll is retried; stop propagates.

## Nothing trusts a click

The only proof of a save is re-querying and finding the record. The signal
set after a write is: success toast, failure toast, or no toast means
investigate. A write sequence ends with a reload and a read-back. Before
adding a record, check whether it already exists and report that as an
outcome word.

## Match by the label the page shows

Field ids on framework-rendered forms change between renders. Anchor every
match on visible label text, normalized (whitespace collapsed, required
marker dropped, lowercased). Refusals are checked the same way: the labels a
tool must never fill and the button patterns it must never click are
compared against what the page shows, never against what the payload called
them, and both refusals are tested. An exception to a refusal carries the
date and the reason.

After setting a value on a reactive form, wait a measured settle before
reading it back, compare normalized values, and re-read every field once
more after the whole payload, because validation and autosave land later
than the first read.

All DOM knowledge comes from captures of real sessions and lives in a dated
map with "proven" markers. Selectors, signals, and schema are written from
captures, never guessed.

## The human gate, first and in code

If a tool may act but a human must promote, that rule is the first section
of the project's CLAUDE.md, dated, in the owner's words, with its revision
history. It is then a config constant, a code check, and a test. A tool that
pilots a record on approval still never touches the field that promotes it.

## Policy as a data list

Standing answers a bot gives are a list of `{question pattern, exact option
text}` pairs. Exact match, so "Eligible" cannot hit "Not Eligible". The rule
is "the bot's only corrections are this list; no generic auto-fill". Modes
that were built and removed are recorded so nobody re-adds them.

## Unattended runs

A circuit breaker halts the run after N consecutive errors; the not-found
limit is far higher because those are normal in ones and twos. The run
record is saved at start and after every unit of work, so a crash leaves
evidence and a relaunch marks orphaned runs. Keep the machine awake for the
run. Test the breaker with a harness that scripts each unit's fate.

## Reports are chatty on purpose

A step that fails reports what it found instead of what it wanted: the
buttons in scope, the options in the menu, the candidates that matched,
capped by config. Those reports are the raw material the next payload or
selector is written from. Information computed is reported, not thrown away.

## Every number in config says why

Each tunable carries the reason, and where the reason was a measurement or a
review finding, the date and the number. The measured limit and the hard
limit are different constants (`LANES_PROVEN 5` beside `LANES_MAX 10`, with
the run that proved five).

## Where the model stops and the tool starts

Everything the model cannot see (which records exist, what a list holds,
where the tab is) moves out of its hands and into the tool's. The model
reads messy source into fields and prose; the tool navigates, creates, and
picks from lists it can read. The model's output is one tagged block with
JSON inside, parsed and validated by one shared module so one format has one
meaning everywhere, and refused with a reason a person can act on.
