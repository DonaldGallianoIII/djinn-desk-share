# Tests and checks (any-language)

**Hand mutation left in the source.** A mutation check done by editing a
line by hand (`if (failed > 0)` to `if (false)`) is only undone if the
session reaches the end; a crash leaves the mutant in place and the next
run tests broken code, or commits it. In the case that set this rule, the
surviving mutant failed a test whose deep-equal diff then took the machine
down a second time. Prevention: mutate through a runner that restores the
file in `finally` and checks it is byte-identical after; tag any hand mutant
`// MUTANT` for a gate grep; `git diff` after any crash before the next
run. Detection: `if (false)`, `if (true)`, `&& false`, `|| true` or
`MUTANT` in src, qa or tools.
Tier when hit: MEDIUM. The next run tested broken code; the crash that
followed belongs to "Deep equality over a large value".

**A check that passes by not checking.** An error guard tests a sentinel
the callee never returns (`=== undefined` where the callee returns 0), or
a test catches a missing fixture and returns; a wrong-size screenshot
reads "0 of 0 differ" and a deleted fixture is a pass. Prevention: guard
on a field the callee sets for that case; a missing fixture fails or skips
with a reason; test each guard with its own case. Detection:
`catch { return }` in tests; `=== undefined` guards on a callee's result
field.
Tier when hit: MEDIUM. A check that cannot fail while guarding a claim the
project relies on.
