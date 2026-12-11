# Legibility

## The goal

A repo a stranger can find their way around cold. The stranger is a person
opening it for the first time, or an agent starting a fresh session with no
memory of the last one. Both pay for every wrong turn: the person in minutes,
the agent in tokens and in guesses that turn into bugs.

Every rule here answers one question: **can a reader who knows nothing guess
where a thing lives, open it, and trust what it says?**

## The hard constraint: no numbers

**No line limits. No file length caps. No line length rules. No token counts
or budgets. No caps on how many entries a list or a doc may hold. No "under N"
of any kind.** Not in this file, not in a review finding, not in a checker.

This was tried and it failed. A file three lines over the limit got split, and
the two halves were harder to follow than the whole had been. A number cannot
tell a file holding two jobs from a file holding one long job, so it cuts the
wrong ones and waves the right ones through.

Structure is decided by common sense architecture: what the thing is, what it
belongs with, where a reader would look for it. Every check below is done by
reading, never by counting. Anyone tempted to add a number later: this section
is why not.

## The rules

Each rule names the failure it prevents and a check a reviewer can do by
reading.

### 1. One concern per file

A file does one job. It is split when it holds unrelated concerns, and never
because it is long. A long file with one job stays whole.

**Prevents:** the reader who opens `utils.js` for a date helper and has to
read past the save logic, the retry loop and a color table to find it. And
the opposite: one idea scattered over four files because each hit a limit.

**Check:** say what the file is for in one sentence without "and". If the
sentence needs "and" between two things that never touch each other, the file
holds two concerns. If it reads as one job, the length is not a finding.

Same rule as `workflow/REVIEW.md`, "File structure".

### 2. One obvious home per kind of thing

A reader can guess where a thing lives from the folder names alone. Tests are
in one place. Content is in one place. Tools are in one place. The same kind
of thing is not in two places.

**Prevents:** a second copy of a helper written because the first was in a
folder nobody thought to look in, and then the two drifting apart. An agent
that finds one copy, edits it, and leaves the other stale.

**Check:** pick a file at random and ask where its siblings are. They should
be beside it. Then pick a kind of thing (a test, a JSON content file, a CLI
tool) and ask whether any of them live somewhere else. If they do, one of the
two homes is wrong.

### 3. Names that find their file

A grep for a file's name lands on one file. A module's name says what is in
it, in the words a reader would search for.

Two files with the same basename in different folders are a smell, unless the
folder names make the difference obvious to a reader who has never seen
either. Same role in each folder is fine. Same word for two different ideas
is not.

**Prevents:** the agent that opens the wrong one of two files and edits it
with confidence, because the name matched.

**Check, by example from a billing app:** `src/admin/app.js`,
`src/portal/app.js` and `src/reports/app.js` all do the same job, the wiring
of one page, and the folder says which page. That passes.
`src/billing/discounts.js` holds the discount rules, what each discount does
to a total; `src/ui/discounts.js` draws the discount badges on screen. One
word, two different ideas. A reader told "the discount rules are in
discounts.js" has even odds of opening the drawing code. That is a finding. A
name like `discount-rules.js` or `discount-badges.js` would have made the grep
land once.

### 4. Entry docs hold the present, not the past

A project's `CLAUDE.md` or `README.md` is read first, and an agent reads it
every session. It holds what is true now and where to look: what the project
is, how it is built, the commands, the rules, the current focus, the open
questions. History goes in its own file (`docs/history.md`, or a
`docs/sessions/` folder) and the entry doc links to it.

**Prevents:** the agent that has to read the story of how every number moved
to learn where the number is today. A diary makes the reader do the merge:
paragraph four says the nightly import takes 65 min, paragraph nine says
52 min, paragraph eleven says 37 min, and only the last one is true. A reader who
stops early carries a stale fact into the work.

**Check:** read the entry doc and ask of each paragraph, "is this true today,
or is it how we got here?" Anything of the second kind belongs in the history
file. A fact stated once and superseded later in the same doc is a finding.

The usual offender is a Status section written as a phase by phase diary,
where the current value of a fact is the last of several given for it.

### 5. Maps are true and complete

A map is anything that lists files for a reader: a layout block in
`CLAUDE.md`, an index, a folder README, a table of contents. It names only
files that exist, and it names every file a newcomer would need to find. It
is updated in the same change that adds, moves, renames or deletes a file.

**Prevents:** the agent that trusts the map, goes looking for a file that was
renamed last month, and either gives up or recreates it. And the file the map
leaves out, which nobody finds, so its job gets written a second time.

**Check:** walk the map against the folder. Every name on the map exists.
Every file a newcomer would need is on the map. In a review, any diff that
adds or moves a file and leaves the map alone is a finding.

### 6. A folder that is not obvious says what it is for

If a folder's purpose is not plain from its name and what is in it, it gets a
short `README.md` saying what lives there and what does not.

"What does not" is the half that gets skipped and the half that does the
work. A `docs/design/` README that says "outlines and rulings live here; the
contracts do not, they are in `contracts/`" stops the next contract landing in
the wrong place.

**Prevents:** a folder that turns into a drawer everything gets thrown in,
because nothing said what belonged there.

**Check:** open the folder cold. If you cannot say what belongs in it, and
what would be wrong to put there, it needs a README. A folder whose name and
contents already make that plain (`tests/`, `src/`) does not.

### 7. Facts a tool needs live where a tool can read them

Config, tunables, content, enums and lists go in data files (JSON, YAML), not
in prose. A doc may explain a value; the value itself lives in the data file,
and the doc points at it rather than copying it.

A generated file says it is generated, and names the command that makes it,
where a reader opening it will see that: a header comment, a key in the JSON,
or a line in the folder README when the format has no room for comments.

**Prevents:** the number that lives in a table in a doc and a constant in the
code, and disagrees. The hand edit to a generated file that the next build
throws away without a word.

**Check:** find a number in a doc. Is it also in code or data? Then the doc
should point, not repeat. Open a generated file. Can you tell, from the file
or its folder, that it is generated and how to rebuild it?

## What this rule book is not about

- **Taste.** Whether a design is good is a review question
  (`workflow/REVIEW.md`), not a legibility one.
- **Naming style and file name format.** camelCase, CONFIG keys, lowercase
  with hyphens: `code/STANDARDS.md`.
- **Doc block tags.** `@interacts`, `@deps` and the rest:
  `code/DOCBLOCKS.md`.
- **How prose sounds.** `voice/VOICE.md`.
- **Size.** Deliberately. See the hard constraint above.

## Common failures to look for

- A `utils` or `helpers` file whose functions share nothing but the file
- One idea cut across several files that each import the others
- The same basename meaning two different things in two folders
- A layout block listing a file that was renamed or deleted
- A new file no map mentions
- An entry doc that gives three values for one fact, only the last one true
- A folder with a vague name (`misc/`, `stuff/`, `old/`) and no README
- A tunable written in a doc table and again in the code
- A generated file with nothing saying it is generated
