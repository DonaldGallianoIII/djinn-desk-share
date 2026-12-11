#!/usr/bin/env python3
"""
Voice checker. Fails the build when prose drifts toward machine register.

    python3 tools/check_voice.py               # check the default scan globs
    python3 tools/check_voice.py --fix-dashes  # auto-fix only the safe cases
    python3 tools/check_voice.py docs/plan.md  # check exactly these files

Rules live in tools/voice-rules.yaml so they can be edited without touching
code. Banned characters, phrases, and slang fail with exit code 1. Warnings
print but pass, so the check stays useful instead of becoming noise you learn
to ignore.

Why this exists: style rules that live only in a document get followed for two
weeks. Style rules that break the build get followed.

Model: Claude Opus 5.5. Adapted for the team conventions folder.

@interacts  reads voice-rules.yaml beside this file and every file it scans.
            Writes nothing, except with --fix-dashes, which rewrites curly
            quotes, ellipsis characters, and non-breaking spaces in place.
            Exit 0 clean (warnings allowed), 1 on any failure.
@deps       Python 3.8+, PyYAML. No other imports outside the standard library.
@complexity O(f * l * p): f files scanned (tens to a few hundred), l lines per
            file, p rules in the YAML (about 150).
@alloc      one file's lines in memory at a time; the rules dict is loaded once
            and shared across every file.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
RULES_PATH = Path(__file__).resolve().parent / "voice-rules.yaml"

# Prose lives in these. Generated output and dependencies never get checked.
# Edit per project.
SCAN_GLOBS = ["*.md", "docs/**/*.md", "content/**/*.md", "content/**/*.yaml",
              "src/**/*.js", "src/**/*.ts", "src/**/*.py", "src/**/*.css",
              "tools/*.py"]
# A vendored or snapshot folder holds text this repo does not own. Linting a
# copy reports the same finding twice and can fail the build over text that
# cannot be fixed at the source.
SKIP_PARTS = {"node_modules", "dist", "build", ".venv", ".git", "vendor"}

# The rules file quotes the very characters it bans, so it cannot check itself.
SKIP_FILES = {"voice-rules.yaml", "check_voice.py"}

GRAY = "\033[90m"
RED = "\033[31m"
YELLOW = "\033[33m"
GREEN = "\033[32m"
BOLD = "\033[1m"
OFF = "\033[0m"


def load_rules() -> dict:
    """Read the rule lists. @complexity O(size of the YAML file)."""
    return yaml.safe_load(RULES_PATH.read_text(encoding="utf-8"))


def iter_files(explicit: list[str]) -> list[Path]:
    """The files to check: exactly those named, or the scan globs under ROOT."""
    if explicit:
        return [Path(p).resolve() for p in explicit]
    seen: list[Path] = []
    for pattern in SCAN_GLOBS:
        for path in ROOT.glob(pattern):
            if any(part in SKIP_PARTS for part in path.parts):
                continue
            if path.name in SKIP_FILES:
                continue
            if path.is_file() and path not in seen:
                seen.append(path)
    return sorted(seen)


def check_file(path: Path, rules: dict) -> tuple[list, list]:
    """Return (errors, warnings) as (line_no, col, text, message) tuples."""
    errors, warnings = [], []
    try:
        lines = path.read_text(encoding="utf-8").split("\n")
    except UnicodeDecodeError:
        return errors, warnings

    exceptions = [e.lower() for e in rules.get("allowed_exceptions", [])]

    # Documentation that quotes the banned phrases in order to ban them still
    # gets its characters checked, but not its phrases or slang. Otherwise the
    # style guide can never pass its own style check.
    #
    # Entries match either a bare filename or a path suffix, so "tools/README.md"
    # exempts that one file rather than every README in the tree.
    try:
        rel = path.resolve().relative_to(ROOT).as_posix()
    except ValueError:
        rel = path.name

    def exempted(key: str) -> bool:
        """
        True when this file is on the named exemption list.

        A bare name matches that filename anywhere. A name with a slash matches
        a path suffix. A name ending in a slash matches a whole directory.
        """
        entries = rules.get(key, []) or []
        for entry in entries:
            if entry.endswith("/"):
                if rel.startswith(entry) or f"/{entry}" in f"/{rel}":
                    return True
            elif "/" in entry:
                if rel == entry or rel.endswith("/" + entry):
                    return True
            elif rel == entry or rel.endswith("/" + entry) or path.name == entry:
                return True
        return False

    skip_phrases = exempted("phrase_check_exempt")

    for n, line in enumerate(lines, 1):
        for char, reason in rules.get("banned_characters", {}).items():
            col = line.find(char)
            if col >= 0:
                errors.append((n, col + 1, line.strip()[:90], f"{char!r}: {reason}"))

        if skip_phrases:
            continue
        lowered = line.lower()

        for phrase, reason in rules.get("banned_slang", {}).items():
            for m in re.finditer(rf"\b{re.escape(phrase.lower())}\b", lowered):
                errors.append((n, m.start() + 1, line.strip()[:90],
                               f'"{phrase}": {reason} '
                               f"Keep the meaning, change the register."))

        for phrase, reason in rules.get("banned_phrases", {}).items():
            # Word-boundary matched so domain vocabulary survives: "elevate"
            # is sales language, "elevated permissions" is a real term.
            for m in re.finditer(rf"\b{re.escape(phrase.lower())}\b", lowered):
                window = lowered[max(0, m.start() - 20):m.end() + 20]
                if any(exc in window for exc in exceptions):
                    continue
                errors.append((n, m.start() + 1, line.strip()[:90],
                               f'"{phrase}": {reason}'))

        for phrase, reason in rules.get("warn_phrases", {}).items():
            for m in re.finditer(rf"\b{re.escape(phrase.lower())}\b", lowered):
                warnings.append((n, m.start() + 1, line.strip()[:90],
                                 f'"{phrase}": {reason}'))

    return errors, warnings


def fix_dashes(path: Path) -> int:
    """Only the mechanically safe substitutions. Em dashes are NOT auto-fixed
    because the right replacement depends on the sentence, and a wrong one
    reads worse than the dash did. Returns 1 if the file changed, else 0."""
    text = original = path.read_text(encoding="utf-8")
    text = text.replace("\u2018", "'").replace("\u2019", "'")
    text = text.replace("\u201c", '"').replace("\u201d", '"')
    text = text.replace("\u2026", "...").replace("\u00a0", " ")
    if text != original:
        path.write_text(text, encoding="utf-8")
        return 1
    return 0


def main() -> int:
    """Parse arguments, run the check, print a report, return the exit code."""
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("paths", nargs="*", help="Specific files to check.")
    ap.add_argument("--fix-dashes", action="store_true",
                    help="Auto-fix curly quotes, ellipses, and nbsp only.")
    ap.add_argument("--quiet", action="store_true", help="Only print failures.")
    args = ap.parse_args()

    rules = load_rules()
    files = iter_files(args.paths)

    if args.fix_dashes:
        fixed = sum(fix_dashes(p) for p in files)
        print(f"auto-fixed {fixed} file(s). Em dashes still need a human.")
        return 0

    total_err = total_warn = 0
    for path in files:
        errors, warnings = check_file(path, rules)
        total_err += len(errors)
        total_warn += len(warnings)
        if not errors and not warnings:
            continue
        rel = path.relative_to(ROOT) if ROOT in path.parents else path
        print(f"\n{BOLD}{rel}{OFF}")
        for n, col, text, msg in errors:
            print(f"  {RED}fail{OFF} {n}:{col}  {msg}")
            print(f"       {GRAY}{text}{OFF}")
        if not args.quiet:
            for n, col, text, msg in warnings:
                print(f"  {YELLOW}warn{OFF} {n}:{col}  {msg}")

    print()
    if total_err:
        print(f"{RED}{total_err} failure(s){OFF}, {total_warn} warning(s), "
              f"{len(files)} file(s) checked.")
        return 1
    print(f"{GREEN}clean{OFF}: 0 failures, {total_warn} warning(s), "
          f"{len(files)} file(s) checked.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
