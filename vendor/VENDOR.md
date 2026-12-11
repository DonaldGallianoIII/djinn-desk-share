# Vendored components

Each folder is a pinned, scrubbed copy. Upstream changes come in by copying the new pinned
commit and re-running the scrub, then `python3 tools/privacy-check.py` must print 0 hits.

| Folder | Upstream | Pinned commit | Taken | Changes made here |
|---|---|---|---|---|
| `vendor/tc/` | TheConnection | `e5197f92d93c` | `tc`, `README.md`, `JOIN.md`, `LICENSE` (MIT) | coordinator persona in 8 comments renamed "the coordinator"; clone URL generalized. Linux and WSL only. |
| `vendor/usage/` | token tracker | `ee41cd8ae924` | `token_report.py`, `LICENSE` (MIT) | default projects folder honors `CLAUDE_CONFIG_DIR`; the price table moved to `rates.json` (2026-11-22) so the Desk's work log reads the same rates; a reply counted once by message id, not once per record; a rate row can say `unknown` (Haiku 5.5), and such calls are named on the page instead of priced at $0; workflow agents under `subagents/workflows/` are scanned too, and the 5.2 / 5.5 model rows added (2026-11-28) |
| `vendor/render/` | conventions tools | `b424466d29ad` | `render-doc.py` as `render_doc.py` | header rewritten neutral; usage path |
| `marketplace-plugins/djinn/` | djinn review relay | `7d36fc9f9b76` (v2.9.0) | `plugins/djinn/` only | `learn` command, 7 `learn-*` agents, CONTRACTS section 13 and README learn sections removed; personal attributions generalized; repository field. The review command still names the removed learn agents in two guard lines; they are inert. No LICENSE upstream: pending the owner's decision. |
| `claude/hooks/` | user hooks | as of 2026-11-21 | the two delete guards and their pattern list; `guard-night-git.py` as `guard-git-history.py` | git guard header and messages generalized; opt-in |
| `conventions/` | conventions repo | `b424466d29ad` | rewritten, see `conventions/README.md` | generalized for any team; personal files dropped |
