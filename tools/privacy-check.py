#!/usr/bin/env python3
"""Scan this repo for private content before anything is committed or shared.

The patterns are private by nature, so they never live in the repo. They are
read from a local file (CONFIG["patterns_file"], or --patterns PATH): one
`category<TAB>regex` per line, `#` comments allowed. With no patterns file
the check fails loudly, because a check that cannot fail is not a check.

Lines that are permitted author lines (a LICENSE copyright line, a JSON
"author" or "owner" field) are reported as ALLOWED and do not fail the run.
Output never quotes the matched text: file, line, category only.

Usage:  python3 tools/privacy-check.py [ROOT] [--patterns PATH] [--show]

@interacts  reads every file under ROOT except CONFIG["skip_dirs"]; reads the
            patterns file. Writes nothing. Exit 0 clean, 1 hits, 2 no patterns.
@deps       Python 3.8+ standard library (re, sys, pathlib, os).
@complexity O(F * L * P): F files (hundreds), L lines each, P patterns (about 12).
@alloc      one file's text at a time.
"""
import os
import re
import sys
from pathlib import Path

CONFIG = {
    "patterns_file": Path(os.environ.get("DJINN_DESK_PRIVATE_PATTERNS",
                                         Path.home() / ".config" / "djinn-desk" / "private-patterns.txt")),
    "skip_dirs": {".git", "node_modules", "__pycache__", ".pytest_cache"},
    "skip_suffixes": {".png", ".jpg", ".woff", ".woff2", ".pyc", ".ico"},
    "allowed_author": re.compile(r'^\s*(Copyright \(c\)|"author"\s*:|"owner"\s*:|author:)'),
}


def load_patterns(path):
    """List of (category, compiled regex) from the local patterns file."""
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        cat, _, pat = line.partition("\t")
        out.append((cat.strip(), re.compile(pat)))
    return out


def scan(root, patterns):
    """Yield (relpath, line_no, category, text, allowed) for every hit."""
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in CONFIG["skip_dirs"]]
        for name in filenames:
            p = Path(dirpath) / name
            if p.suffix in CONFIG["skip_suffixes"]:
                continue
            try:
                text = p.read_text(encoding="utf-8")
            except (UnicodeDecodeError, OSError):
                continue
            rel = p.relative_to(root).as_posix()
            for i, line in enumerate([rel] + text.splitlines()):
                for cat, rx in patterns:
                    if rx.search(line):
                        yield rel, i, cat, line, bool(CONFIG["allowed_author"].search(line)) and i > 0


def main(argv):
    root = Path(next((a for a in argv if not a.startswith("--") and argv[argv.index(a) - 1] != "--patterns"), "."))
    pfile = Path(argv[argv.index("--patterns") + 1]) if "--patterns" in argv else CONFIG["patterns_file"]
    if not pfile.is_file():
        print(f"FAIL: no patterns file at {pfile}. The check cannot run without it.", file=sys.stderr)
        return 2
    hits = allowed = 0
    for rel, line_no, cat, text, ok in scan(root.resolve(), load_patterns(pfile)):
        where = f"{rel}:{line_no}" if line_no else f"{rel} (file name)"
        label = "ALLOWED" if ok else "HIT"
        allowed += ok
        hits += not ok
        print(f"{label}  {where}  {cat}" + (f"  | {text.strip()[:100]}" if "--show" in argv else ""))
    print(f"privacy-check: {hits} hit(s), {allowed} allowed author line(s)")
    return 1 if hits else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
