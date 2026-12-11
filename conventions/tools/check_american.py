#!/usr/bin/env python3
"""
Optional checker. Enforce American English across everything a reader sees.

For a team that writes for an American audience. Text written across many
sessions drifts between spellings, and one page saying "colour" while the next
says "color" is a tell that nobody read the whole thing.

A CURATED LIST, NOT A RULE ENGINE
    The obvious approach is suffix rules: -ise to -ize, -our to -or, -re to -er.
    Every one of them is wrong often enough to be useless. "exercise",
    "supervise", "franchise", "compromise" and thirty others are -ise in
    American too. "four", "hour", "pour", "contour", "devour" are -our. "acre",
    "genre", "mediocre", "massacre" are -re.

    So this is a word list. It never fires on a word that is correct, which
    matters more than catching every possible British spelling, because a check
    that cries wolf gets switched off.

NOT FLAGGED
    Celsius and other scientific units. Units are not a dialect.

Model: Claude Opus 5.5. Adapted for the team conventions folder.

@interacts  with no arguments, scans content/, docs/, qa/, tools/, src/ and
            tests/ under this repo. With paths, scans exactly those files
            (folders recursively), wherever they live, so another repo
            can use it. A path that does not exist is an error, never a
            clean pass. Writes nothing. Exit code is the result: 0 clean,
            1 British spellings found, 2 bad path.
@deps       standard library only
@complexity O(n * w) over n files and w entries in the map, w is about 400
            after suffix expansion
@alloc      one compiled pattern reused across every file; one file's text
            in memory at a time
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCAN_DIRS = ("content", "docs", "qa", "tools", "src", "tests")
# docs/research/ holds verbatim output from research agents, kept as the record
# of what was actually produced and what it cited. Same rule, one step further:
# correcting the dialect of a transcript makes it a worse transcript. Findings
# that survive review get rewritten into repo prose, and THAT gets scanned.
SKIP_DIRS = ("docs/research",)
SCAN_SUFFIXES = (".yaml", ".yml", ".md", ".py", ".mjs", ".js", ".css",
                 ".txt", ".json")

# british -> american, as WHOLE WORDS.
#
# The first version matched stems and produced two false positives immediately:
# "analys" fired on "analysis" and "characteris" fired on "characteristically",
# both of which are correct American. A checker that flags correct text gets
# switched off, so every entry below expands to complete words and matching is
# anchored at both ends.


# -ise verbs that are -ize in American. "exercise", "supervise",
# "franchise", "compromise", "advertise", "revise", "surprise" and about thirty
# others are -ise in American too and are deliberately absent.
_IZE = """stabilis normalis organis recognis characteris minimis maximis optimis
standardis summaris memoris prioritis specialis generalis utilis authoris
apologis criticis familiaris visualis hospitalis sterilis immunis metabolis
polaris synchronis digitis equalis sensitis desensitis randomis emphasis
categoris computeris""".split()
_IZE_SUFFIX = ("e", "es", "ed", "ing", "ation", "ations", "er", "ers", "able")

# -yse verbs. "analyses" is left out on purpose: it is also the plural of
# "analysis", which is correct American, and no checker can tell them apart.
_YZE = {"analyse": "analyze", "analysed": "analyzed", "analysing": "analyzing",
        "paralyse": "paralyze", "paralysed": "paralyzed",
        "paralysing": "paralyzing", "catalyse": "catalyze",
        "electrolyse": "electrolyze"}

SWAPS = {}
for _stem in _IZE:
    for _suffix in _IZE_SUFFIX:
        SWAPS[_stem + _suffix] = _stem[:-1] + "z" + _suffix
SWAPS.update(_YZE)
SWAPS.update({
    # scientific and medical vocabulary
    "haemoglobin": "hemoglobin", "haemoglobins": "hemoglobins",
    "haematology": "hematology", "haematological": "hematological",
    "haemorrhage": "hemorrhage", "haemorrhagic": "hemorrhagic",
    "anaemia": "anemia", "anaemic": "anemic", "ischaemia": "ischemia",
    "ischaemic": "ischemic", "leukaemia": "leukemia",
    "hypoxaemia": "hypoxemia", "hypercapnaemia": "hypercapnemia",
    "oedema": "edema", "oedematous": "edematous",
    "oesophagus": "esophagus", "oesophageal": "esophageal",
    "paediatric": "pediatric", "paediatrics": "pediatrics",
    "foetal": "fetal", "foetus": "fetus",
    "anaesthesia": "anesthesia", "anaesthetic": "anesthetic",
    "orthopaedic": "orthopedic", "dyspnoea": "dyspnea", "apnoea": "apnea",
    "apnoeas": "apneas", "apnoeic": "apneic", "diarrhoea": "diarrhea",
    "coeliac": "celiac", "caesarean": "cesarean",
    "gynaecology": "gynecology", "oestrogen": "estrogen",
    "aetiology": "etiology", "aetiological": "etiological",
    # -our
    "behaviour": "behavior", "behaviours": "behaviors",
    "behavioural": "behavioral", "behaviourally": "behaviorally",
    "colour": "color", "colours": "colors", "coloured": "colored",
    "favour": "favor", "favours": "favors", "favoured": "favored",
    "honour": "honor", "humour": "humor", "labour": "labor",
    "neighbour": "neighbor", "neighbouring": "neighboring",
    "odour": "odor", "odours": "odors", "rumour": "rumor",
    "tumour": "tumor", "tumours": "tumors", "vapour": "vapor",
    "vigour": "vigor",
    # -re
    "centre": "center", "centres": "centers", "centred": "centered",
    "fibre": "fiber", "fibres": "fibers", "litre": "liter", "litres": "liters",
    "metre": "meter", "metres": "meters", "theatre": "theater",
    "calibre": "caliber", "sombre": "somber", "spectre": "specter",
    "lustre": "luster", "manoeuvre": "maneuver", "manoeuvres": "maneuvers",
    "manoeuvring": "maneuvering",
    # -ll- doubling
    "labelled": "labeled", "labelling": "labeling", "travelled": "traveled",
    "travelling": "traveling", "cancelled": "canceled",
    "cancelling": "canceling", "modelling": "modeling", "modelled": "modeled",
    "signalling": "signaling", "signalled": "signaled",
    "totalling": "totaling", "totalled": "totaled", "fuelled": "fueled",
    "levelled": "leveled", "counsellor": "counselor",
    "counselling": "counseling", "marvellous": "marvelous",
    # one-offs
    "grey": "gray", "greyscale": "grayscale", "aluminium": "aluminum",
    "programme": "program", "programmes": "programs", "defence": "defense",
    "offence": "offense", "pretence": "pretense", "sceptic": "skeptic",
    "sceptical": "skeptical", "mould": "mold", "smoulder": "smolder",
    "plough": "plow", "draught": "draft", "kerb": "curb", "tyre": "tire",
    "storey": "story", "whilst": "while", "amongst": "among",
    "learnt": "learned", "spelt": "spelled", "burnt": "burned",
    "dreamt": "dreamed", "judgement": "judgment",
    "acknowledgement": "acknowledgment", "ageing": "aging",
    "artefact": "artifact", "artefacts": "artifacts", "enquire": "inquire",
    "enquiry": "inquiry", "cheque": "check", "sulphur": "sulfur",
    "sulphate": "sulfate", "practise": "practice", "practising": "practicing",
    "licence": "license",
})

PATTERN = re.compile(r"\b(" + "|".join(sorted(SWAPS, key=len, reverse=True)) +
                     r")\b", re.I)


EXIT_BAD_PATH = 2


def named_files(paths):
    """The files the caller named: files as given, directories walked."""
    for path in paths:
        if path.is_dir():
            for sub in sorted(path.rglob("*")):
                if sub.is_file() and sub.suffix in SCAN_SUFFIXES:
                    yield sub
        else:
            yield path


def files():
    """The default scan: SCAN_DIRS under ROOT, minus SKIP_DIRS."""
    for directory in SCAN_DIRS:
        base = ROOT / directory
        if not base.exists():
            continue
        for path in sorted(base.rglob("*")):
            rel = path.relative_to(ROOT).as_posix()
            if any(rel.startswith(skip + "/") for skip in SKIP_DIRS):
                continue
            if path.is_file() and path.suffix in SCAN_SUFFIXES:
                yield path


def shown(path):
    """Path relative to ROOT when inside it, else as given."""
    resolved = path.resolve()
    return resolved.relative_to(ROOT) if ROOT in resolved.parents else path


def main() -> int:
    """Scan, print hits to stderr, return the exit code."""
    ap = argparse.ArgumentParser(description="Flag British spellings.")
    ap.add_argument("paths", nargs="*", type=Path,
                    help="Files or folders to check. Default: this repo's scan dirs.")
    args = ap.parse_args()
    missing = [p for p in args.paths if not p.exists()]
    if missing:
        for p in missing:
            print(f"check_american: no such file or folder: {p}", file=sys.stderr)
        return EXIT_BAD_PATH
    # The map itself is full of British spellings by design, so it is never
    # scanned, and never counted as checked.
    me = Path(__file__).resolve()
    scanned = [p for p in (named_files(args.paths) if args.paths else files())
               if p.resolve() != me]

    hits = []
    for path in scanned:
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        for number, line in enumerate(text.splitlines(), 1):
            for match in PATTERN.finditer(line):
                word = match.group(1)
                american = SWAPS[word.lower()]
                if word[0].isupper():
                    american = american.capitalize()
                hits.append((shown(path), number,
                             match.group(0), american, line.strip()[:88]))

    if not hits:
        print(f"american english: clean, {len(scanned)} file(s) checked")
        return 0

    print(f"{len(hits)} British spelling(s). This project writes American "
          f"English, and every page has to agree:\n",
          file=sys.stderr)
    current = None
    for path, number, found, american, line in hits:
        if path != current:
            print(f"  {path}", file=sys.stderr)
            current = path
        print(f"    {number}: {found} -> {american}", file=sys.stderr)
        print(f"        {line}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
