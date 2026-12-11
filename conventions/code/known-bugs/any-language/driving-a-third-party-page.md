# Driving a third-party page (any-language)

**Fixed sleeps instead of signals.** A chain of `sleep(2.5)` calls is either
too slow or too fast, and never both right. Prevention: poll a readiness
signal the page owns, keep the old sleep as the ceiling, log which labels
fell back (`../../AUTOMATION.md`). One tool had twenty sleeps and spent 38 s
per record.
Tier when hit: LOW. What it cost when caught was time, 38 s a record.

**A signal that is true the whole time.** Waiting on the search box proved
nothing because the search box is on the page throughout, so a lagging date
field sent records to the wrong day. Prevention: every signal is specific to
the state being waited for.
Tier when hit: MEDIUM. Records were written to the wrong day, corrupted
records within one run.

**A bare button as the signal.** "Next" matched a table paginator; "Done"
exists on several screens. Prevention: anchor on the page's own sentence as
well as the button.
Tier when hit: MEDIUM. The bot moved on from the wrong screen in the middle
of a live write.

**Trusting the click as the save.** A save that showed no error was not
there afterward. Prevention: the only proof of a save is re-querying and
finding the record; a reload is the last step of any write.
Tier when hit: MEDIUM. A save was lost while the tool reported it done;
bounded to the records of that run.

**Selecting by id on a framework-rendered form.** Ids were per-render UUIDs
that changed inside one session. Prevention: anchor on the label the page
shows, normalized.
Tier when hit: LOW. The selectors stopped finding their fields; nothing was
written wrong.

**Reading a reactive form synchronously after setting it.** The check ran
before the framework's next tick and was wrong in both directions: a
formatter that rewrites the value later reads as success, a mask that
reformats reads as failure. Validation then landed 1.1 s after the fill when
the 150 ms read said clean. Prevention: re-read after a measured settle,
compare normalized values, then re-read every field again after the whole
payload.
Tier when hit: MEDIUM. The tool called a fill clean that the page then
refused, on a live run.

**Focus armed on a stray keystroke.** A modal that appears asynchronously and
focuses its confirm button fills the form on the next Enter the user was
typing elsewhere. Prevention: focus the dialog container or the dismiss
button, so the destructive action needs a deliberate Tab or click.
Tier when hit: MEDIUM. One stray Enter ran a destructive fill the user never
chose.

**Caps counted per page load.** A cap held in a content script resets on
reload while the stored total keeps growing. Prevention: enforce caps where
the data is stored.
Tier when hit: MEDIUM. A safety cap the tool relied on did not hold past a
reload.

**Buffer cleared on a failed send.** The send threw, the comment claimed a
retry, and the buffer was emptied anyway. Prevention: clear only on
acknowledgment; test the failure path. A related capture stored 2,919 events
for 80 unique ones.
Tier when hit: MEDIUM. Captured data was lost on a failed send, bounded to
one buffer.

**Synthetic events recorded as human input.** The tool's own dispatched
events polluted the capture that selectors are derived from. Prevention:
record `isTrusted` per event.
Tier when hit: MEDIUM. The capture that selectors come from was corrupted by
the tool's own events.

**The generic auto-fill that "fixed" everything.** A tick-everything mode and
a required-fields backstop both shipped and both came out at the user's
request. Prevention: the bot's only corrections are an explicit exact-match
policy list; anything else stops with a plain-English message naming what a
human has to finish. Recorded so nobody re-adds it.
Tier when hit: MEDIUM. It ticked fields on real records the user had not
asked for, and was taken out at the user's request.
