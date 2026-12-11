# Checkers

Copy these into a project rather than running them from here, so each repo can
tune its own rule list.

| File | Fails on |
|---|---|
| `check_voice.py` | em dashes, en dashes, curly quotes, machine register, spoken slang |
| `voice-rules.yaml` | the rule list `check_voice.py` reads. Travels with it. |
| `check_docblocks.mjs` | missing module block, missing tags, undocumented exports |
| `check_american.py` | optional: British spellings, by a curated word list that never fires on correct text |

## Installing into a project

From the project root, with `CONV` set to this conventions folder
(`~/.claude-harness/conventions` after a standard install):

```bash
mkdir -p tools
cp "$CONV/tools/check_voice.py"       tools/
cp "$CONV/tools/voice-rules.yaml"     tools/
cp "$CONV/tools/check_docblocks.mjs"  tools/
cp "$CONV/tools/check_american.py"    tools/   # optional
```

`check_voice.py` needs PyYAML:

```bash
python3 -m venv .venv && .venv/bin/pip install PyYAML
```

On Windows the interpreter is `.venv\Scripts\python`.

Then wire the gate:

```jsonc
// package.json
"scripts": {
  "voice":     ".venv/bin/python tools/check_voice.py",
  "american":  ".venv/bin/python tools/check_american.py",
  "docblocks": "node tools/check_docblocks.mjs",
  "check":     "npm run voice && npm run docblocks && npm run test && npm run build"
}
```

Add `npm run american` to `check` if the team uses it. Run `npm run check`
before every commit.

## Tuning per project

**check_voice.py**: edit `voice-rules.yaml`. `banned_characters`,
`banned_phrases`, and `banned_slang` fail the build; `warn_phrases` only
report. `allowed_exceptions` protects domain vocabulary that collides with a
banned word, for example "central bank" against a ban on "central role".
`phrase_check_exempt` lists files that quote the banned phrases in order to
document them, so a style guide can pass its own check. Edit `SCAN_GLOBS` at
the top of `check_voice.py` to change which files a bare run checks.

**check_docblocks.mjs**: edit the `CONFIG` block at the top. `ScanDirs` is what
gets checked, `HotPathPrefixes` is which files need per-function `@complexity`,
`SkipFiles` is for entry modules that export nothing, `Extensions` is which
file endings count. `--help` prints the current settings.

**check_american.py**: edit `SCAN_DIRS` and `SKIP_DIRS`, or pass paths. Add a
word to `SWAPS` only as a whole word, never a stem.

## Known limits

`check_docblocks.mjs` is a regex scanner, not a parser. It finds
`export function name(` and `export const name = (args) =>`. It does not see
functions exported later through an export list, and it cannot tell whether a
tag's text is accurate, only that the tag exists. It checks JavaScript only;
Python modules follow the same tag rules by review.

`check_voice.py` matches on word boundaries, so "elevate" does not fire on
"elevated". It cannot catch machine register that avoids the listed phrases.
The list is a floor, not a ceiling.
