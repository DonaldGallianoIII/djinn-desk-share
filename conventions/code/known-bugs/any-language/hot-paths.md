# Hot paths (any-language)

**Splice inside a loop.** `array.splice(i, 1)` in a loop over the array is
O(n squared). Instant at fifty items, seconds at five thousand, invisible to
profiling until scale. Prevention: single-pass read and write index filter,
or `filter` off the hot path. Detection: `.splice(` where the index is the
loop variable.
Tier when hit: MEDIUM. Seconds of stall at five thousand items.

**Unbatched uploads in an interpolation loop.** Per-step GPU or DOM writes
inside a loop that could batch and upload once.
Tier when hit: LOW. Avoidable cost per step; no failure was recorded.
