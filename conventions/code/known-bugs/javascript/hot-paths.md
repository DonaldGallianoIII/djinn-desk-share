# Hot paths (javascript)

**Allocation per frame.** `new`, array or object literals, `new Set()`,
template literals, `.slice()`, `.map()`, `.filter()` inside render loops,
pointer handlers, or getters called from them. Symptom: low CPU and GPU
utilization with dropped frames, the garbage collector's signature.
Prevention: pre-allocate as fields, hoist literals to module constants,
clear a Set instead of creating one, cache getter results in readonly
fields. Detection: search those constructs inside anything reached from a
render observer. Recurring: one later audit found nine such sites in a
single viewer, each small.
Tier when hit: LOW. Dropped frames at worst, and each site was small.

**String-keyed Map in a hot path.** A key like `` `${x},${y}` `` allocates a
string per lookup; template literal results are not interned. Prevention:
pack coordinates into one number, `Map<number, T>`; where one part of the
key is a string id, a nested Map (integer outer, id inner). One perf audit
measured 30k to 60k strings per second during an interactive edit.
Tier when hit: LOW. Garbage pressure during editing; no failure recorded.

**getComputedStyle or a forced layout read in a hot path.** Forces a style
flush and cascade walk on every call. `offsetTop`, `offsetHeight`,
`getBoundingClientRect` or `scrollTop` read after a DOM write in the same
frame forces a layout the same way. Prevention: read once, cache as a
field, invalidate on resize or theme change; do reads before writes.
Detection: those properties inside a per-tick or per-frame writer, after an
`append`, `textContent` or `classList` write.
Tier when hit: LOW. A forced layout per tick, no failure.
