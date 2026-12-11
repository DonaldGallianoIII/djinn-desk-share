#!/usr/bin/env python3
"""Block destructive shell commands before any Claude agent runs them.

Model:  Claude Fable 5.1
Status: unreviewed
Date:   2026-09-19

A PreToolUse hook on the Bash tool. It reads the tool call from stdin, and when
the command would delete or discard something (files, git history, docker
volumes, database objects), or carries inline code that does (a `python -c`
with `shutil.rmtree`, a `node -e` with `fs.rm`), it denies the call and hands
the model a protocol: stop, write up what the command touches, the blast
radius, and the safeguards, and let a human run it. It applies to the main
session and to every subagent, because hooks run on their tool calls too.

The companion `guard-deleting-code.py` covers the Write and Edit tools, so a
script the agent authors cannot carry the deletion instead: it checks the
file body against the same code patterns and against a shell rm row
(SCRIPT_PATTERNS), which covers a .sh file, a Makefile recipe and a
package.json script. Running such a script (`make clean`, `npm run clean`)
matches nothing here; the stop happens when the script is written.

Every blocked attempt is appended to ~/.claude/destructive-attempts.log.

@interacts  Claude Code's hook runner (stdin JSON in, stdout JSON out);
            imports CODE_PATTERNS and the shell command prefix (program,
            PROGRAM_PATH) from guard_destructive_patterns.py in the same
            folder.
@deps       Python standard library, plus guard_destructive_patterns.py.
@complexity O(p * n * w) at worst for p patterns over a command of n
            characters with w words in its longest segment (the prefix
            skips wrapper words). p is 38 (28 shell, 10 code); n and w are one
            shell command, a line to a few dozen words. The SQL client row
            tries its prefix at each of the n start points, so it is
            O(n^2 * w) at worst, still a few thousand steps on one command.
@alloc      one pattern list per invocation, one log line appended.
"""
import json
import os
import re
import sys
from datetime import datetime, timezone

# Deletion calls in code, matched anywhere in the command (an inline
# `python -c`, `node -e`, a heredoc script). One list, shared with the Write
# and Edit guard, so the two cannot drift apart.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from guard_destructive_patterns import CODE_PATTERNS, PROGRAM_PATH, program  # noqa: E402

CONFIG = {
    'log_path': os.path.expanduser('~/.claude/destructive-attempts.log'),
    'tool_name': 'Bash',
}

# Shell commands. Each program counts only where it starts a shell command
# (program() in guard_destructive_patterns.py): after ^ or a line start, ; & |
# ( a backtick or $( , VAR=value words, a wrapper such as sudo, env or xargs,
# or a keyword such as then or do. The name may carry a path, a backslash or
# quotes in front. So a word inside a grep pattern or a commit message passes,
# and `git -C <dir>` / `git -c k=v` options before the verb are skipped.
END = r'(?:\s|$)'
GIT = program('git') + r'\s+(?:(?:-C|-c)\s+\S+\s+|--[\w-]+(?:=\S+)?\s+)*'
# SQL clients that take a statement on the command line, a pipe or a heredoc.
SQL_CLIENTS = (r'psql|pgcli|mysql|mariadb|mycli|sqlite3?|litecli|duckdb|sqlcmd|usql'
               r'|clickhouse(?:-client)?|cockroach|snowsql|bq')
# Bare SQL TRUNCATE (no TABLE word, which the code row needs): the word anywhere
# in a command that also runs a SQL client at a command start, in either order
# (`psql -c 'TRUNCATE users'`, `echo 'truncate users' | psql`). A grep for the
# word with no client in the command still passes (P2 LOW-7).
SQL_TRUNCATE = (r'(?is)(?=.*' + program(SQL_CLIENTS) + END + r')(?=.*\btruncate\b)')
SHELL_PATTERNS = [
    ('rm', program('rm') + END),
    ('rmdir', program('rmdir') + END),
    ('unlink', program('unlink') + END),
    ('shred', program('shred') + END),
    ('del / Remove-Item (Windows)', program('del|erase|rd|Remove-Item|ri') + r'\s'),
    # Matched anywhere, like the code row of the same name (npx, pnpm dlx, scripts).
    ('rimraf', r'\brimraf\b'),
    ('find -delete', program('find') + r'\s.*\s-delete\b'),
    ('find -exec rm', program('find') + r'\s.*-exec\s+' + PROGRAM_PATH + r'rm\b'),
    ('rsync --delete', program('rsync') + r'\s.*--delete'),
    ('move to /dev/null', program('mv') + r'\s.*\s/dev/null'),
    ('git clean', GIT + r'clean\b'),
    ('git reset --hard', GIT + r'reset\s+.*--hard'),
    ('git checkout -- (discard)', GIT + r'checkout\s+(--|\.)(\s|$)'),
    ('git restore (discard)', GIT + r'restore\b(?!.*--staged)|' + GIT + r'restore\b.*(--worktree|\s-W\b)'),
    ('git branch -D', GIT + r'branch\s+.*-D\b'),
    ('git push --force', GIT + r'push\b.*(--force|\s-f\b)'),
    ('git stash drop/clear', GIT + r'stash\s+(drop|clear)\b'),
    ('git worktree remove', GIT + r'worktree\s+remove\b'),
    ('docker compose down -v', program('docker') + r'\s+compose\b.*\bdown\b.*(\s-v\b|--volumes)'),
    ('docker volume rm / prune', program('docker') + r'\s+(volume\s+(rm|prune)|system\s+prune|container\s+prune|image\s+prune)\b'),
    ('docker rm', program('docker') + r'\s+rm\b'),
    ('dropdb', program('dropdb') + END),
    # SQL rides inside a quoted argument (psql -c "..."), so it is matched
    # anywhere. SQL TRUNCATE TABLE is the code row 'DROP / TRUNCATE in code';
    # the bare form is the SQL client row below.
    ('DROP DATABASE/TABLE/SCHEMA', r'(?i)\bdrop\s+(database|table|schema|extension)\b'),
    ('TRUNCATE through a SQL client', SQL_TRUNCATE),
    ('truncate (shell program)', program('truncate') + r'\s'),
    ('mkfs', program('mkfs') + r'(\.|\s)'),
    ('dd to a device', program('dd') + r'\s+.*of=/dev/'),
    # A redirect can sit anywhere in a command.
    ('write to a block device', r'>\s*/dev/(sd|nvme|hd)'),
]

PROTOCOL = (
    "STOP. This command deletes or discards something, or carries code that "
    "does, and the human runs every such thing, never an agent. Do not retry "
    "it, rephrase it, split it, write it into a script, or route it through "
    "another tool or a subagent. Instead, write this up for the human and wait:\n"
    "1. The exact command or code, verbatim.\n"
    "2. Every path, table, volume, branch, or object it touches, one per line, "
    "from a dry-run listing that never recurses through symlinks or junctions.\n"
    "3. The blast radius: what else depends on those, whether git tracks them, "
    "whether that git history is pushed anywhere, and whether the result is "
    "recoverable and how.\n"
    "4. The safeguards taken before asking: the dry-run listing, a backup or a "
    "commit, git status, the row counts for a database object.\n"
    "5. Then the human decides and runs it themselves (in Claude Code, with the "
    "`!` prefix) or tells you in so many words to run that exact command once.\n"
    "If the deletion was only a convenience (a temp file, a scratch venv), find a "
    "way that does not delete: write to the scratchpad instead, or leave it and say so."
)


def matched_labels(command):
    """Return the labels of every pattern the command matches."""
    hits = [label for label, pattern in SHELL_PATTERNS if re.search(pattern, command, re.MULTILINE)]
    hits += [label for label, pattern in CODE_PATTERNS if re.search(pattern, command)]
    return hits


def log_attempt(payload, command, labels):
    """Append one line about the blocked attempt. Never raises."""
    try:
        line = json.dumps({
            't': datetime.now(timezone.utc).isoformat(timespec='seconds'),
            'session': payload.get('session_id'),
            'tool': CONFIG['tool_name'],
            'cwd': payload.get('cwd') or os.getcwd(),
            'matched': labels,
            'command': command,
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
    if payload.get('tool_name') != CONFIG['tool_name']:
        return 0
    command = str((payload.get('tool_input') or {}).get('command', ''))
    labels = matched_labels(command)
    if not labels:
        return 0
    log_attempt(payload, command, labels)
    reason = (
        f"Blocked by the destructive-command guard (matched: {', '.join(labels)}).\n"
        f"Command: {command}\n\n{PROTOCOL}"
    )
    print(json.dumps({
        'hookSpecificOutput': {
            'hookEventName': 'PreToolUse',
            'permissionDecision': 'deny',
            'permissionDecisionReason': reason,
        },
        'systemMessage': f"Destructive command blocked ({', '.join(labels)}). The human runs deletes.",
    }))
    return 0


if __name__ == '__main__':
    sys.exit(main())
