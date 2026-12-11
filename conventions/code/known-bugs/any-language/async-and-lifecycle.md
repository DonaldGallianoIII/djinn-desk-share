# Async and lifecycle (any-language)

**Guard flag not reset on exception.** A guard set inside an async function
and cleared only on the happy path stays set forever if the function throws,
locking out every guarded handler. Prevention: clear in `finally`, always.
Detection: any `this._busy = true` without a matching clear in a `finally`.
Three reviewers found this one independently in the same round.
Tier when hit: MEDIUM. Every guarded handler stayed locked out until a
reload.

**Dispose during pending async.** `dispose()` runs while a method is
suspended at an `await`; on resume it operates on torn-down state.
Prevention: `_disposed` set at the top of `dispose()`, checked after every
`await`; or cancel pending work from `dispose()`. Detection: classes with
both `dispose()` and `async` methods; every `await` needs a guard after it.
Tier when hit: HIGH. Resumed work wrote into torn-down state.

**Undo stack mutated before the async apply.** The stack pops, then the
async apply bails on a guard, and the history no longer matches the state.
Prevention: gate the handler with `isBusy` before popping, or return the
entry on failure. The pop and the apply are atomic.
Tier when hit: HIGH. The undo history and the state it restores no longer
matched, which is corrupted data.
