# Async and lifecycle (javascript)

**Async reentrant void call.** An `async` method called from a synchronous
site with the Promise discarded. A second trigger before the first resolves
races over shared state, and one write silently overwrites the other.
Prevention: a re-entry boolean at entry, cleared in `finally`; the callee
guards itself because the caller cannot await. Lint:
`@typescript-eslint/no-floating-promises`. Detection: every `async` method on
a class holding shared mutable state, then every call site: awaited, caught,
or guarded.
Tier when hit: HIGH. One write silently overwrote the other, which is data
loss.

**Unmanaged observers, listeners, and timers.** A callback registered on a
long-lived object without its reference stored cannot be removed. Under hot
reload each reload adds another; without it, disposed objects stay pinned.
Symptom: FPS falls over a session, CPU and GPU look idle, a page reload
fixes it. Prevention: store every reference, remove in dispose. Detection:
every `.add(` on an observable, every `addEventListener` on `window`,
`document`, or a canvas, every `setInterval` and self-rescheduling
`setTimeout`, each paired with a removal. The case that set this rule leaked
nine observers per reload.
Tier when hit: MEDIUM. FPS fell over a session; a page reload bounded it.

**No render pause on blur, or when nothing can change.** An idle tab keeps
rendering, burns GPU, and compounds any per-frame leak. A visible tab that
is paused, or held at the end of a playback, still drawing full frames 60
times a second is the same bug. Prevention: pause the loop on window blur,
and gate the render on a playing or dirty flag. Note that browsers also
throttle `requestAnimationFrame` on blur; that is not a bug to chase.
Detection: a `requestAnimationFrame` loop whose render call is not gated by
a playing or dirty flag.
Tier when hit: LOW. Wasted frames, no failure.
