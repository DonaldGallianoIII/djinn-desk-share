# Experiments: paired comparisons

An optional pack for teams that train or tune models, policies, or
simulations. Skip it if you never compare two variants on shared seeds.

How to report any comparison of two variants run on shared seeds: a model
checkpoint against the previous one, a prompt change, a reward tweak, a code
fix in a simulator.

## Report the flips, not just the net

Classify every paired run:

| Bucket | Meaning |
|---|---|
| Rescued | lost (or failed) with the original, won (or passed) with the change |
| Harmed | won with the original, lost with the change |
| Unchanged | same result either way |
| Draw moved | a draw on one side and a win or loss on the other (count each direction) |

Report all four counts, the net (`100 x (rescued - harmed) / n` points, plus
half credit for draw moves), and a McNemar test p-value on rescued vs harmed.

The net is the plain win-rate change: it adds nothing new. The split is the
point. "+4 points" from 6% rescued and 2% harmed is a clean fix; "+4" from 30%
rescued and 26% harmed means the change reshuffles a third of the cases.

## Measure the noise floor first (A/A)

A shared seed keeps two timelines in step only until the change shifts one
random draw; after that they diverge. So some flips are chaos, not the change.
Before trusting the split, run the original against itself with the RNG
nudged once (same everything else) and report its flip rate. Only flips above
that floor count as caused by the change. Never call a bucket "harmed" in
prose without the floor next to it.

## Seeds and inclusion

- Freeze the inclusion rule before looking at results (for example "every
  eligible case from step 20 on"), so no dramatic case is cherry-picked.
- Shared seeds to compare; fresh seeds (a held-out block) to confirm the
  conclusion survives new randomness.
- Log every run and every candidate scored on the way. The final answer alone
  is never enough.
