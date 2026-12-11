# Doc blocks

## The format

Every exported function and every module carries one. Module-level tags are
enough for cold-path UI, editor, and tooling code. Hot-path code, meaning
anything running per tick, per frame, per render, or per interaction, carries
them per function.

```js
/**
 * Short statement of what this is and why it exists.
 *
 * @interacts  sim/collision (reads hurtboxes), sim/rng (draws 1 roll/projectile)
 * @deps       data/moves/*.json (hitbox frames); no imports outside sim/
 * @complexity O(n*m), n active projectiles, m hurtboxes; both under 8 in practice
 * @alloc      zero per tick; mutates preallocated buffers. Spawns take pool
 *             slots, despawns return them. Nothing retained.
 * @rng        ctrhash(entity_id, turn, salt, seed), salt "projectile-spread"
 */
```

## What each tag is for

**@interacts** makes the blast radius of a change visible. Which modules does
this read, which does it write, and what data crosses the line. This is the tag
that saves you when you change something and need to know what else moves.

**@deps** makes the import boundary explicit. Data files and modules. Saying
"no imports outside sim/" is as useful as listing what it does import, because
it states a rule the next edit has to keep.

**@complexity** names the variables AND their real bounds in this project.
"O(n)" alone is close to useless. "O(n) over n invoice lines, n is under 2,000 for
the largest customer" tells you it is fine. "O(n*m), both under 8 in practice" tells you the
nested loop is not the problem.

**@alloc** is the one people skip and the one that catches leaks. What is
allocated per call, how long it lives, whether it is pooled or reused, and where
every retained reference gets released. "Zero per tick" is a claim you can test.

**@rng** for anything that draws randomness. Every consumption site and its
salt. No tag means the block is RNG-free, and that absence is information too.

## Stale tags are worse than no tags

A wrong `@alloc` is actively misleading. Someone will trust it and skip the
check you needed them to do.

Any edit that changes a block's interactions, complexity, or allocation behavior
updates the doc block **in the same commit**. Not later, not in a cleanup pass.

## Enforcement

`tools/check_docblocks.mjs` fails the build when a module has no block, when a
module block is missing `@interacts` or `@deps`, or when an exported function
has no doc comment. Configure which paths count as hot path at the top of the
file; those also require `@complexity`.

Be honest about what it proves. It is a regex scanner, not a parser. It proves
a tag is **present**. It cannot prove the tag is **true**. Keeping tags accurate
is a human job and the lint does not change that.

## Worth enforcing beyond the tags

### @alloc: soak tests

For a zero-allocation hot path, a lint is not enough. Add soak tests: run tens
of thousands of ticks, sample heap usage, assert roughly zero growth. That
catches both failure modes, garbage retained forever and garbage created faster
than the collector clears it.

### @complexity: count ops, do not time it

Same rule as `@alloc`. The tag is a claim, so test the claim. This is the tag
most likely to be wrong, because nothing checks it and a plausible looking Big O
reads as a verified one.

A stopwatch is the wrong instrument. Timing measures constants, cache behavior,
and JIT warmup as much as it measures growth. `O(n*m)` with both bounded at 8
looks perfectly flat on a clock. O(n) versus O(n log n) vanishes into noise. You
would be proving the machine was not busy, not proving the shape of the curve.
Timing also means a wall clock read, which is the thing the determinism rule
exists to keep out.

Count the work instead. Put a counter on the operation the tag is about, run at
n, 2n, and 4n, then assert the ratio of counts matches the claim.

```js
// Tag says O(n*m). Double both, the counter should go 4x, not 8x.
const base   = harness.run({ n: 100, m: 100 }).opCount;  // 10_000
const grown  = harness.run({ n: 200, m: 200 }).opCount;  // 40_000
```

No clock, so it gives the same answer next month. Same standard as seeded RNG.

Then assert the bounds. "Both under 8 in practice" is the checkable half of the
tag and the half most likely to rot, because bounds drift as the project grows
while the notation stays true. If the tag names a bound, the test fails when the
counter goes past it. A bound nobody checks is a bound nobody keeps.

Where it breaks: this is complexity QA, not performance QA. A function can have
a clean growth curve and still be slow, because every one of those ops misses
cache or allocates. If you care about speed, time it separately and say that
timing is what you measured.

Scope: the hot path functions the lint already forces `@complexity` on. Cold
path gets the tag and the reader's judgment. A growth harness for the settings
screen is ceremony.
