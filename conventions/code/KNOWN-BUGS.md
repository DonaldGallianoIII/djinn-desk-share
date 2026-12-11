# Known bugs to avoid

A catalog of defects that have already cost someone a session. Every project
keeps one, every review checks new code against it, and every plan names the
entries a task is likely to trip.

## The mechanism

**Index plus detail.** This file is the index. The entries live in
`known-bugs/<language>/<bug-type>.md`, one file per bug type per language.
The layout is sorted language first, then bug type. Each entry is written in
six parts:

- **What:** the pattern, in one or two sentences.
- **Why it's bad:** the failure a user actually sees.
- **Prevention:** the rule that stops it.
- **Detection:** what to grep for, so a reviewer can check mechanically.
- **Source:** where it was caught (review round, finding id, commit). In a
  project's own index, cite the project's own audit. In this shared set the
  source lines are dropped and the lesson stays.
- **Tier when hit:** HIGH, MEDIUM or LOW, with a few words of why.

**Tier floor.** Every entry carries a `Tier when hit:` line. The tier is a
word on the review relay's severity ladder (HIGH, MEDIUM, LOW; see
`../workflow/REVIEW.md`), set from what the pattern actually did when it was
caught, not from how bad it might get, with a few words of why. It is a floor.
A reviewer that matches an entry files the finding at that tier or higher.
Synthesis may move a match below it only by citing why this instance is milder
than the one the entry records. Floors to use when setting it:

- Crashed or froze the machine, lost or corrupted data, exposed a secret, or
  re-bought paid work: HIGH if it happened unbounded, MEDIUM otherwise.
- Breached a conventions hard rule (the color rule): at least MEDIUM.
- A check that cannot fail while guarding a claim the project relies on:
  MEDIUM.
- Anything else: from the entry's own Why.

An entry missing the line is read as LOW by the checker, which says so, and
the next person to touch the file adds it.

**No cap.** There is no limit on entries, ever. An entry is never merged or
dropped to hit a count. Two entries are merged only when they describe the
same mechanism.

**Languages.** Pick the most specific language that fits, by the feature
that causes the bug:

- `any-language`: the mechanism exists in any language. State and
  persistence, arithmetic, legality predicates, paid calls, generators,
  validators, hand mutations, driving a third-party page, most test and check
  entries, the color encoding rule. When in doubt, this one.
- `javascript`: JavaScript and TypeScript runtime behavior in the browser or
  Node. GC and allocation, Map keys, observers and listeners, rAF render
  loops, getComputedStyle and layout reads, WebGL and three.js GPU
  resources, canvas, node assert deep equality, a Node dev server, CORS on a
  loopback server.
- `typescript`: the type system only. Duplicate type definitions, `as any`,
  `noUnusedParameters`.

A new language folder is added only when an entry needs it. No empty
folders. A bug type may appear under several languages.

**Where it lives.** In the repo, at `docs/known-bugs/INDEX.md` with details
in `docs/known-bugs/*.md`. Never solely in Claude's memory directory: that
does not travel between machines, and nobody but Claude reads it.

**Who reads it.** The first-pass reviewer in the review relay reads the
index and every detail file, then checks each changed file against each
pattern before the heavier reviewers start (`../workflow/REVIEW.md`). A
consolidator adds an entry after a relay when a HIGH or MEDIUM finding is
new and would apply to future code beyond this one instance. An entry that is
triggered again is marked recurring.

**In plans.** A plan's "must reject" list draws on the index. The phase
review checks the diff against it.

**Keep it honest.** An entry nobody has hit in a year is not deleted.
Engine-specific entries (a particular library's observable API, a particular
buffer name) stay in the project's own index. What follows here is the
generalizable set.

---

## any-language

### [Accessibility](known-bugs/any-language/accessibility.md)
- The non-color encoding runs out.

### [Arithmetic](known-bugs/any-language/arithmetic.md)
- A fencepost derived from a float division, tested at one scale.

### [Async and lifecycle](known-bugs/any-language/async-and-lifecycle.md)
- Guard flag not reset on exception.
- Dispose during pending async.
- Undo stack mutated before the async apply.

### [Driving a third-party page](known-bugs/any-language/driving-a-third-party-page.md)
- Fixed sleeps instead of signals.
- A signal that is true the whole time.
- A bare button as the signal.
- Trusting the click as the save.
- Selecting by id on a framework-rendered form.
- Reading a reactive form synchronously after setting it.
- Focus armed on a stray keystroke.
- Caps counted per page load.
- Buffer cleared on a failed send.
- Synthetic events recorded as human input.
- The generic auto-fill that "fixed" everything.

### [Hot paths](known-bugs/any-language/hot-paths.md)
- Splice inside a loop.
- Unbatched uploads in an interpolation loop.

### [Local servers and tools](known-bugs/any-language/local-servers-and-tools.md)
- Paid call before the intent is saved.

### [State and persistence](known-bugs/any-language/state-and-persistence.md)
- Restore or init appends without clearing.
- Silent data truncation on restore.
- Transient runtime data in a persisted buffer.
- UI not synced after bulk state restore.
- Async restore without an input guard.
- Legality predicate duplicated between mask and apply.
- Validator skips what the resolver defaults.
- Regeneration drops hand-kept keys.

### [Tests and checks](known-bugs/any-language/tests-and-checks.md)
- Hand mutation left in the source.
- A check that passes by not checking.

## javascript

### [Async and lifecycle](known-bugs/javascript/async-and-lifecycle.md)
- Async reentrant void call.
- Unmanaged observers, listeners, and timers.
- No render pause on blur, or when nothing can change.

### [Driving a third-party page](known-bugs/javascript/driving-a-third-party-page.md)
- Wildcard CORS on a loopback server.

### [GPU and canvas](known-bugs/javascript/gpu-and-canvas.md)
- GPU resources are never garbage collected.
- preserveDrawingBuffer on a WebGL canvas.
- Command buffer accumulation.
- A bare canvas in a CSS grid.
- Large export canvases retained.

### [Hot paths](known-bugs/javascript/hot-paths.md)
- Allocation per frame.
- String-keyed Map in a hot path.
- getComputedStyle or a forced layout read in a hot path.

### [Local servers and tools](known-bugs/javascript/local-servers-and-tools.md)
- Loopback dev server serves the whole root.

### [Tests and checks](known-bugs/javascript/tests-and-checks.md)
- Deep equality over a large value.

## typescript

### [Types](known-bugs/typescript/types.md)
- Accepted parameter silently ignored.
- Duplicate type definitions.
- `as any` where the type is known.
