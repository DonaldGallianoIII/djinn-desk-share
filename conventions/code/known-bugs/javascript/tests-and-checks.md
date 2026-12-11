# Tests and checks (javascript)

**Deep equality over a large value.** `assert.deepEqual` on a trace, a
ledger, a Buffer or an array of thousands is cheap while it passes; on a
failure node prints both sides in full and line-diffs them, and the diff's
memory grows with lines times differences. Two 70 KB PNG buffers once ran
node to 30 GB and took the whole machine down, every other session on it
included, twice. Prevention:
`assert.ok(isDeepStrictEqual(a, b), 'short message')` and report the first
divergence; `Buffer.equals` for bytes; cap each test child's heap and
concurrency (`node --max-old-space-size=4096 --test`) so a runaway kills
one file. A small helper such as `assertSameJson(a, b)` that reports the
first differing path and caps its message length covers most cases.
Detection: `deepEqual(` or `deepStrictEqual(` in tests whose operand names
a trace, ledger, events, Buffer, PNG or file read; a test script with no
`max-old-space-size`.
Tier when hit: HIGH. It took the machine down twice, and the diff's memory
has no bound.
