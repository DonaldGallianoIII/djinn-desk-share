# Local servers and tools (any-language)

**Paid call before the intent is saved.** A client POSTs to a paid API
and records the task id only after the response; an interrupt between the
provider accepting and the save loses the id, and the next resume pays
again. Prevention: write an intent record before the POST, save the id on
arrival, and on resume adopt an orphaned task before paying. Detection: a
`method: 'POST'` to a paid endpoint with no save or ledger write before
the fetch.
Tier when hit: MEDIUM. It re-buys paid work, once per interrupted call, so
bounded.
