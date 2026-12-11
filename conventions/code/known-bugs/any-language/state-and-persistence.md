# State and persistence (any-language)

**Restore or init appends without clearing.** A restore that pushes into an
array relies on the caller having cleared it. One call path does, another
does not, and duplicates appear only on that path (a second load, a hot
reload, a scene switch). Prevention: restore is idempotent by self-clearing
at entry. Detection: restore, init, and load methods containing `.push(`
with no clear in the same method.
Tier when hit: HIGH. Duplicates corrupted the state on every extra load.

**Silent data truncation on restore.** Restore skips an item it cannot
process and also drops it from the data array; the next save writes the
smaller array and the data is gone. Prevention: preserve every input item in
the backing data whether or not its visual could be built; log the misses;
keep an unresolved list that round-trips. Detection: `continue` or early
return in a restore loop that also skips the data push.
Tier when hit: HIGH. Data loss with no bound: each save writes the smaller
array for good. The data-loss floor raises it.

**Transient runtime data in a persisted buffer.** A runtime-only flag stored
in a buffer that save, load, hot reload, and undo all bulk-copy. The flag
survives every boundary while the state that gives it meaning does not, and
nothing can remove it. Prevention: runtime flags live in a separate buffer
that is never persisted, or are scrubbed on both save and load. Detection:
when adding a field to a persisted buffer, list every place that buffer is
serialized.
Tier when hit: MEDIUM. A stale flag was saved into the data and nothing
could remove it; one field, so bounded.

**UI not synced after bulk state restore.** Controls built with defaults at
construction show stale values after a load, hot reload, or undo while the
state underneath is right. Prevention: any control reading state at
construction exposes a sync method and callers invoke it after bulk writes.
Tier when hit: LOW. The display was stale while the state underneath was
right.

**Async restore without an input guard.** Input handlers keep running while
an async restore is in flight; the user acts on half-restored state.
Prevention: a restoring flag set before the async work and checked by every
input handler; cleared in `finally`.
Tier when hit: MEDIUM. The user could edit half-restored state, one restore
at a time.

**Legality predicate duplicated between mask and apply.** "Is this action
allowed" written once for the mask and again in the apply code drifts, and a
mask-bypassing caller executes an illegal action. Prevention: one choke
point both consult; a property test in both directions over the whole action
space (mask-illegal means apply is a no-op, mask-legal means the documented
effect happened); never an all-false row (a softmax over all negative
infinity is NaN), keep one inert legal action. Three instances were found by
luck in one audit. See also "Validator skips what the resolver defaults".
Tier when hit: MEDIUM. Illegal actions executed under realistic use, three
times.

**Validator skips what the resolver defaults.** The validator returns early
when a discriminator key is absent; the resolver fills that key from other
fields and keeps the dependent fields the default contradicts; an editor
setter that forces one field leaves the dependents. Content the schema
accepted draws something impossible. Prevention: validate the resolved
value, not the raw block; a setter that forces a field clears its
dependents; fuzz the cross product of the resolver's inputs. Detection:
`=== undefined) return` in a validator, beside a resolver `?? 'default'`
that reads fields the validator never reads. See also the legality entry.
Tier when hit: MEDIUM. Content the schema accepted drew something
impossible.

**Regeneration drops hand-kept keys.** A generator writes its output as
`{ ...source, id }` while the output also carries keys added by hand, and
it writes on every run, even when nothing was regenerated. A resume wipes
the hand work, and a schema where those keys are optional still passes.
Prevention: merge into the existing file or refuse with the list of keys
that would be lost; skip the write when no stage ran; test that a
committed output survives the finish step. Detection: `writeFile` of a
spread literal whose target is not read first; a finish call outside the
"a stage ran" branch.
Tier when hit: HIGH. Data loss: every run wiped the hand-kept keys, with no
bound on how often.
