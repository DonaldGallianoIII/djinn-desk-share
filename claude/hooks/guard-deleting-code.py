#!/usr/bin/env python3
"""Stop an agent from writing code that deletes or moves files without a sign-off.

Model:  Claude Fable 5.1
Status: unreviewed
Date:   2026-09-19

A PreToolUse hook on the Write and Edit tools. The Bash guard catches a delete
typed as a command; this one catches the other shape of the same accident, a
script the agent writes and then runs. When the content being written carries
a deletion call it denies the write and hands the model the protocol: describe
what the code would delete, list the paths from a dry run that never follows
symlinks, state the blast radius and the safeguards, and get a human's
sign-off before the code exists.

The pattern list lives in guard_destructive_patterns.py. This guard and
guard-destructive.py both import it from there, so the two never disagree
about what counts. This guard also applies SCRIPT_PATTERNS from the same
module: a shell rm at a line start, after a shell separator or after an
opening quote, so a .sh file, a Makefile recipe or a package.json script
cannot carry the delete either.

Every blocked attempt is appended to ~/.claude/destructive-attempts.log.

@interacts  Claude Code's hook runner; imports CODE_PATTERNS and
            SCRIPT_PATTERNS from guard_destructive_patterns.py in the same
            folder.
@deps       Python standard library, plus guard_destructive_patterns.py.
@complexity O(p * n * w) at worst for p patterns (10 code, 1 script) over
            content of n characters, w words in its longest shell segment.
@alloc      the label list per call, one log line appended.
"""
import json
import os
import re
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from guard_destructive_patterns import CODE_PATTERNS, SCRIPT_PATTERNS  # noqa: E402

CONFIG = {
    'log_path': os.path.expanduser('~/.claude/destructive-attempts.log'),
    'tool_names': ('Write', 'Edit', 'NotebookEdit'),
    'content_keys': ('content', 'new_string', 'new_source'),
    # A hook may need to describe deletion in prose (a rules file, a memory
    # note). Markdown is prose, not code, so it passes. .txt passes for the
    # same reason: review runs write notes as .txt (audits/*/fence.txt,
    # wave1-findings.txt) that quote the deletion code a finding is about.
    # The cost, written down: `python3 notes.txt` runs a .txt as code, exactly
    # as `python3 notes.md` does. This guard is for the accident of an agent
    # writing a cleanup script, and an accidental script is named .sh, .py or
    # .js, not .txt; deliberately hiding code in prose is what the protocol
    # forbids, and no suffix rule can stop it.
    'prose_suffixes': ('.md', '.txt'),
}

PROTOCOL = (
    "STOP. You are about to write code that deletes or moves files, and that "
    "needs a human's sign-off before it exists, whether it is a scratch script "
    "or product code. Do not rephrase the call, hide it behind a helper, or move "
    "it to another tool. Write this up for the human and wait:\n"
    "1. The code, verbatim, and the file it would live in.\n"
    "2. Every path or object it would delete or move, one per line, from a "
    "dry-run listing that never recurses through symlinks or junctions.\n"
    "3. The blast radius: what depends on those paths, whether git tracks them, "
    "whether that history is pushed, whether the result is recoverable and how.\n"
    "4. The safeguards the code takes: dry-run mode first, printing the full "
    "list before acting, refusing symlinks, a bound on how much it may remove.\n"
    "5. Then the human says in so many words to write that code, or writes it."
)


def content_of(payload):
    """Return the text being written, from whichever key the tool used."""
    tool_input = payload.get('tool_input') or {}
    return '\n'.join(str(tool_input.get(key, '')) for key in CONFIG['content_keys'])


def matched_labels(path, text):
    """Labels of every code or script pattern the text matches; none for prose paths."""
    if path.endswith(CONFIG['prose_suffixes']):
        return []
    hits = [label for label, pattern in CODE_PATTERNS if re.search(pattern, text)]
    hits += [label for label, pattern in SCRIPT_PATTERNS if re.search(pattern, text, re.MULTILINE)]
    return hits


def log_attempt(payload, path, labels):
    """Append one line about the blocked attempt. Never raises."""
    try:
        line = json.dumps({
            't': datetime.now(timezone.utc).isoformat(timespec='seconds'),
            'session': payload.get('session_id'),
            'tool': payload.get('tool_name'),
            'path': path,
            'matched': labels,
        })
        with open(CONFIG['log_path'], 'a', encoding='utf-8') as handle:
            handle.write(line + '\n')
    except OSError:
        pass


def main():
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return 0
    if payload.get('tool_name') not in CONFIG['tool_names']:
        return 0
    path = str((payload.get('tool_input') or {}).get('file_path', ''))
    labels = matched_labels(path, content_of(payload))
    if not labels:
        return 0
    log_attempt(payload, path, labels)
    reason = (
        f"Blocked by the deleting-code guard (matched: {', '.join(labels)}) "
        f"while writing {path}.\n\n{PROTOCOL}"
    )
    print(json.dumps({
        'hookSpecificOutput': {
            'hookEventName': 'PreToolUse',
            'permissionDecision': 'deny',
            'permissionDecisionReason': reason,
        },
        'systemMessage': f"Deleting code blocked ({', '.join(labels)}) in {os.path.basename(path)}. Needs a human sign-off.",
    }))
    return 0


if __name__ == '__main__':
    sys.exit(main())
