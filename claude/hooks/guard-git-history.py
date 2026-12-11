#!/usr/bin/env python3
"""Refuse the few git, database and docker commands that git cannot undo.

Model:  Claude Opus 5.5
Status: unreviewed
Date:   2026-10-06

A PreToolUse hook on the Bash tool. Opt-in: Djinn Desk's installer wires it
only with --git-guard. The rule behind it: everything
an agent does must be recoverable from git, and the guard must be tightly
scoped so it does not get in the way of normal work. So it matches only a
command that STARTS a shell segment (after ^, ;, &&, ||, |, (, $( or a
backtick, with optional VAR=value prefixes and `git -C <dir>`), never text
inside a grep pattern, a commit message or a heredoc. It blocks: a force,
mirror or delete push (a plain push is allowed);
reset --hard, --merge or --keep; rebase; commit --amend; clean; checkout that
discards (-- or .); restore of the worktree; stash drop or clear; branch -d
or -D; tag -d; update-ref -d; reflog expire or delete; gc; prune;
filter-branch and filter-repo; worktree remove or prune; dropdb; docker.
It does not touch rm, file writes or SQL: the orchestrator's breach check
covers those.

Every refusal is appended to ~/.claude/destructive-attempts.log.

@interacts  reads the hook payload on stdin; appends to the log; prints the
            deny decision on stdout.
@deps       json, os, re, sys, datetime (standard library only).
@complexity O(p * n): p patterns (19), n the command's length.
@alloc      the payload and one log line per refusal.
"""

import json
import os
import re
import sys
from datetime import datetime, timezone

CONFIG = {
    'log_path': os.path.expanduser('~/.claude/destructive-attempts.log'),
    'guard_name': 'guard-git-history',
}

# The start of a shell segment, then optional VAR=value words, then the tool.
SEGMENT = r'(?:^|[;&|(`]|\$\()\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*'
GIT = SEGMENT + r'git\s+(?:-C\s+\S+\s+|-c\s+\S+\s+)*'

PATTERNS = [
    ('git push --force', GIT + r'push\b[^;&|]*(--force|\s-f\b|--mirror|--delete|\s:\S)'),
    ('git reset --hard/--merge/--keep', GIT + r'reset\b[^;&|]*--(hard|merge|keep)\b'),
    ('git rebase', GIT + r'rebase\b'),
    ('git commit --amend', GIT + r'commit\b[^;&|]*--amend\b'),
    ('git clean', GIT + r'clean\b'),
    ('git checkout discard', GIT + r'checkout\b[^;&|]*\s(--|\.)(\s|$)'),
    ('git restore of the worktree', GIT + r'restore\b(?![^;&|]*--staged\b)|' + GIT + r'restore\b[^;&|]*(--worktree|\s-W\b)'),
    ('git stash drop/clear', GIT + r'stash\s+(drop|clear)\b'),
    ('git branch -d/-D', GIT + r'branch\b[^;&|]*\s(-d|-D|--delete)\b'),
    ('git tag -d', GIT + r'tag\b[^;&|]*\s(-d|--delete)\b'),
    ('git update-ref -d', GIT + r'update-ref\b[^;&|]*\s-d\b'),
    ('git reflog expire/delete', GIT + r'reflog\s+(expire|delete)\b'),
    ('git gc', GIT + r'gc\b'),
    ('git prune', GIT + r'prune\b'),
    ('git filter-branch/filter-repo', GIT + r'filter-(branch|repo)\b'),
    ('git worktree remove/prune', GIT + r'worktree\s+(remove|prune)\b'),
    ('dropdb', SEGMENT + r'dropdb\b'),
    ('docker', SEGMENT + r'(sudo\s+)?docker\b'),
]

MESSAGE = (
    "Refused by guard-git-history: this command cannot be undone from git "
    "(the rule: everything must be recoverable from git). Do not "
    "retry it, rephrase it, or route it another way. Stop, leave the tree as "
    "it is, and report the exact command and why you wanted it, so the "
    "coordinator can pause and a person can decide."
)


def matched_labels(command):
    """Return the label of every pattern the command matches."""
    return [label for label, pattern in PATTERNS if re.search(pattern, command, re.MULTILINE)]


def log_refusal(payload, command, labels):
    """Append one line about the refusal. Never raises."""
    try:
        line = json.dumps({
            't': datetime.now(timezone.utc).isoformat(timespec='seconds'),
            'guard': CONFIG['guard_name'],
            'session': payload.get('session_id'),
            'cwd': payload.get('cwd') or os.getcwd(),
            'matched': labels,
            'command': command,
        })
        with open(CONFIG['log_path'], 'a', encoding='utf-8') as handle:
            handle.write(line + '\n')
    except OSError:
        pass


def main():
    """Read the payload; print a deny decision when a pattern matches."""
    try:
        payload = json.load(sys.stdin)
    except (ValueError, OSError):
        return 0
    command = (payload.get('tool_input') or {}).get('command') or ''
    labels = matched_labels(command)
    if not labels:
        return 0
    log_refusal(payload, command, labels)
    print(json.dumps({
        'hookSpecificOutput': {
            'hookEventName': 'PreToolUse',
            'permissionDecision': 'deny',
            'permissionDecisionReason': MESSAGE + ' Matched: ' + ', '.join(labels) + '.',
        }
    }))
    return 0


if __name__ == '__main__':
    sys.exit(main())
