#!/usr/bin/env python3
"""Refuse test runs inside a lane. Lanes write code; the coordinator runs tests.

Model:  Claude Opus 5.5
Status: unreviewed
Date:   2026-11-28

A PreToolUse hook (Test Bay, step S4 of docs/plans/2026-11-28-test-bay.md).
Many lanes each starting a 3 GB pytest is what takes the machine down, so in a
lane a Bash command that runs tests is denied. The denial tells the agent what
to do instead: run the static checks, then mail DONE. The coordinator runs one
batch later with `djinn-desk bay`.

A session is in a lane when the env var DJINN_LANE is set (any non-empty
value; the strongest marker, since a lane's own shell cannot unset it for the
hook), or when cwd is at or under a path in the coordinator's lane list
(`<desk home>/state/djinn-lanes.json`, desk home being DJINN_DESK_HOME or
~/.djinn-desk; outside every worktree, so a lane cannot unmark itself by
rewriting its own `.git` pointer or by sitting under a nested `.git`), or when
the worktree's own git folder holds `djinn-lane` (written by `djinn-desk bay
mark-lane <worktree>`; outside the working tree, so it is never committed and
no working tree command removes it), or when the worktree root holds the
older in-tree marker `.djinn/lane`. Any one of them makes it a lane. A
missing or malformed lane list counts as an empty one.

A test command is one of the built-in runners (pytest, py.test, python -m
pytest or unittest, python -c naming pytest or unittest, npm/yarn/pnpm/bun
test (and npm's t, tst, it, cit), npm run test, node --test, jest, vitest,
playwright, mocha, tox, nox, nose2, make/just test or check, cargo test or
nextest, go test, deno test, dotnet test, mvn test or verify, gradle test or
check). A build tool's test verb counts anywhere among its words (make lint
test, mvn clean test, cargo +nightly test, gradle :app:test), and a package
manager's after a workspace or filter (pnpm --filter web test, yarn workspace
web test). A test file run as a plain script counts too, since it runs every
test in it: `node <file>` for *.test.*, *.spec.* or a script under a tests,
test or __tests__ folder, and `python <file>` for test_*.py or *_test.py,
including the file a `for f in ...` loop hands to `node "$f"`. Or it is one of
the repo's own test commands from `.djinn/bay.json` (`groups.<name>.command`
or `.commands`, a `groups` list of the same, or a top-level `test_commands`
list). Matching works on
shell words, so the name inside a grep pattern, a quoted commit message or an
echo does not count. Wrappers are looked through: VAR=value, env (and
`env -S 'cmd'`), sudo, doas, nice, ionice, nohup, setsid, unbuffer, stdbuf,
timeout, time, watch, xargs, systemd-run, xvfb-run, eval, uvx, npx, bunx,
uv/poetry/pipenv/pdm/hatch/pipx/conda run and pnpm exec (every option skipped;
an option the table does not know may take a value, so both the word after it
and the one after that are read as the command), coverage run (-m module or
script), `find ... -exec cmd`, interpreter flags before -m (python3 -I -m
pytest, python3 -m coverage run -m pytest), `bash -c` (and -lc, -ec, `-c --`),
and command substitution: the inside of `$(...)`, `<(...)` and backticks is
checked as a command of its own, and one used as the program is read through a
lookup (`$(which python3) -m pytest`, `"$(command -v pytest)"`). A python fed
a heredoc (`python3 - <<'EOF'`, `cat <<EOF | python3`) counts when the body
names pytest, unittest or nose2, the same check as `python -c`.

Override: the coordinator writes `djinn-allow-tests` in the worktree's own git
folder (`git -C <worktree> rev-parse --git-dir`), a JSON object
`{"reason": "...", "expires": "<ISO 8601 with offset>"}`. While it is
unexpired and has a reason, test commands pass. The older in-tree file
`.djinn/bay/allow-tests` is no longer read: a lane could write it. In a lane,
a Bash command naming a lane marker, the lane list or an override (after
shell quotes are joined, so `allow-te''sts` counts), naming the `.djinn`
folder or the `.djinn-desk` and `.djinn-desk/state` folders, or a Write or
Edit whose resolved path is one of them, is denied. This is a command-text
matcher: a lane determined to hide a name in a variable gets past it. DJINN_LANE plus a memory cap on the lane is the real boundary.

Every block and every override use is appended to CONFIG["log_path"].

@interacts  reads the hook payload on stdin; reads the lane list
            `<desk home>/state/djinn-lanes.json` (written by the coordinator
            through desk/bay/lanes.mjs); reads `.djinn/lane` and
            `.djinn/bay.json` under the worktree root, and `.git` (a folder,
            or a file naming one), `djinn-lane` and `djinn-allow-tests` in the
            worktree's git folder; appends one line per block or override to
            the log; prints the deny decision on stdout. Reads the clock once,
            in main.
@deps       json, os, re, shlex, sys, datetime, pathlib (standard library).
@complexity O(d + L * d + n * w * (b + c)): d folders walked up to the
            worktree root (the path depth, under 50), L paths in the lane list
            (one per live lane, tens; the file is skipped past
            CONFIG["lane_list_max_bytes"]), n command substitutions, heredocs
            and -c strings nested in the command (a handful), w shell words in
            each (hundreds at most; a `tool run` wrapper with u options the
            table does not know reads u + 1 candidate commands, u under 5 in
            practice; a segment naming a `for` loop variable is read once per
            word the loop lists, a handful), b built-in runners (about 30), c
            configured commands (tens).
@alloc      the payload, the word list, the small config, lane list and
            override files, one log line per block or override. Nothing is
            retained between calls.
"""

import json
import os
import re
import shlex
import sys
from datetime import datetime, timezone
from pathlib import Path

CONFIG = {
    'guard_name': 'guard-lane-tests',
    'log_path': os.path.expanduser('~/.claude/lane-tests.log'),
    'lane_env': 'DJINN_LANE',
    'lane_marker': ('.djinn', 'lane'),
    'lane_marker_git': 'djinn-lane',
    'bay_config': ('.djinn', 'bay.json'),
    'override_git': 'djinn-allow-tests',
    # The coordinator's lane list, outside every worktree: <desk home>/state/djinn-lanes.json.
    'desk_home_env': 'DJINN_DESK_HOME',
    'desk_home_folder': '.djinn-desk',
    'lane_list': ('state', 'djinn-lanes.json'),
    'lane_list_key': 'lanes',
    'lane_list_max_bytes': 1_000_000,
    # Bash words a lane may not name: the desk home and its state folder, which hold the lane list.
    'desk_state_paths': (('.djinn-desk',), ('.djinn-desk', 'state')),
    'djinn_folder': '.djinn',
    # Names a lane's Bash command may not carry (quotes joined), and file names a lane may not write.
    # 'djinn-lane' also covers the lane list's name, djinn-lanes.json.
    'protected_names': ('allow-tests', 'djinn-lane', '.djinn/lane'),
    'protected_files': ('djinn-lane', 'djinn-allow-tests', 'allow-tests', 'djinn-lanes.json'),
    'gitdir_prefix': 'gitdir:',
    'write_tools': ('Write', 'Edit', 'MultiEdit', 'NotebookEdit'),
    'path_keys': ('file_path', 'notebook_path', 'path'),
}

# Shell operators that end one command and start the next.
SEPARATORS = {';', '&&', '||', '|', '&', '|&', '(', ')', ';;'}
# Words that open a shell construct and are followed by a command.
KEYWORDS = {'do', 'then', 'else', 'elif', '!', '{', '}', 'exec', 'command', 'builtin'}
SHELLS = {'bash', 'sh', 'zsh', 'dash', 'ksh'}
PYTHONS = re.compile(r'^python(\d+(\.\d+)?)?(\.exe)?$')
# Python interpreter options that take a value (python3 -X dev -W error -m pytest).
PYTHON_VALUED = {'-X', '-W', '--check-hash-based-pycs'}
# A python -c string that starts a test runner.
PYTHON_C_TEST = re.compile(r'\b(pytest|unittest|nose2)\b')
ASSIGNMENT = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*=')

# Wrapper: how many words it takes before the real command. 'opts' means skip
# words that start with '-'; the set after it names options that take a value.
WRAPPERS = {
    'env': ('opts', {'-u', '--unset', '-C', '--chdir', '-S'}),
    'sudo': ('opts', {'-u', '-g', '-C', '-D', '-h', '-p', '-U'}),
    'nice': ('opts', {'-n', '--adjustment'}),
    'ionice': ('opts', {'-c', '-n', '-p', '-t'}),
    'stdbuf': ('opts', set()),
    'xvfb-run': ('opts', {'-n', '--server-num', '-s', '--server-args', '-f', '-e', '-p'}),
    'systemd-run': ('opts', {'-p', '--property', '-u', '--unit', '-E', '--setenv',
                             '--slice', '--description', '-M', '--machine', '-H', '--host',
                             '--working-directory', '-d', '--uid', '--gid', '--nice'}),
    'npx': ('opts', {'-p', '--package', '-c', '--call'}),
    'bunx': ('opts', set()),
    'time': ('opts', {'-f', '--format', '-o', '--output'}),
    'doas': ('opts', {'-u', '-C'}),
    'nohup': ('opts', set()),
    'setsid': ('opts', set()),
    'unbuffer': ('opts', set()),
    'watch': ('opts', {'-n', '--interval', '-d', '--differences'}),
    'xargs': ('opts', {'-I', '-i', '-n', '-P', '-L', '-l', '-d', '-E', '-e', '-s', '-a', '--max-args',
                       '--max-procs', '--delimiter', '--arg-file'}),
    'uvx': ('opts', {'--from', '--with', '-p', '--python'}),
}
# 'tool run' style wrappers: the command follows the second word.
RUN_WRAPPERS = {'uv': 'run', 'poetry': 'run', 'pipenv': 'run', 'pdm': 'run', 'hatch': 'run',
                'pnpm': 'exec', 'conda': 'run', 'pipx': 'run'}
# Options of a 'tool run' wrapper that take a value (uv run --extra test pytest, conda run -n env pytest).
RUN_WRAPPER_VALUED = {
    '-n', '--name', '-p', '--prefix', '--with', '-w', '--extra', '--group', '--only-group', '--no-group',
    '--no-extra', '--python', '--project', '--package', '--directory', '--env-file', '--with-requirements',
    '--with-editable', '--index', '--default-index', '--index-url', '--extra-index-url', '--find-links',
    '-f', '--config-file', '--cache-dir', '--python-preference', '--refresh-package',
    '--reinstall-package', '--upgrade-package', '-P', '--exclude-newer', '--prerelease', '--resolution',
    '--link-mode', '--color', '--keyring-provider', '--index-strategy', '--allow-insecure-host', '-e',
    '--env', '--environment', '--spec',
}
# Flags of a 'tool run' wrapper known to take no value, so the word after them is the command.
RUN_WRAPPER_FLAGS = {
    '-q', '--quiet', '-v', '--verbose', '--no-project', '--frozen', '--locked', '--offline', '--isolated',
    '--no-sync', '--all-extras', '--no-dev', '--dev', '--active', '--no-cache', '--exact', '--inexact',
    '--refresh', '--reinstall', '-U', '--upgrade', '--native-tls', '--no-progress', '--compile-bytecode',
    '--no-env-file', '--no-config', '--all-packages', '--all-groups', '--no-default-groups', '--only-dev',
    '--script', '-m', '--module', '--no-capture-output', '--live-stream',
}
# coverage run: options that take a value before the script or -m module.
COVERAGE_VALUED = {'--rcfile', '--source', '--include', '--omit', '--context', '--concurrency',
                   '--data-file', '--debug'}
# find runs the command after each of these, up to ';' or '+'.
FIND_EXEC = {'-exec', '-execdir', '-ok', '-okdir'}
# env -S 'cmd args' splits one string into the command (env --split-string).
ENV_SPLIT = {'-S', '--split-string'}
# A command substitution that only looks a program up: its output is that program's path.
PROGRAM_LOOKUP = re.compile(r'^\s*(?:which|command\s+-[vV]|type\s+-[aPp]+|whence(?:\s+-p)?|where)\s+([\w./+-]+)\s*$')
# The word a command substitution becomes when it is not a program lookup. Names no runner.
SUBSTITUTED = '__substituted__'
# A heredoc opener: <<EOF, <<-EOF, <<'EOF', <<"EOF" (not the here-string <<<).
HEREDOC = re.compile(r"(?<!<)<<(?!<)(-?)\s*(['\"]?)([^\s'\"<>;&|()]+)\2")
# Built-in test runners, by program name (unittest arrives as `python -m unittest`).
RUNNER_PROGRAMS = {'pytest', 'py.test', 'jest', 'vitest', 'playwright', 'mocha', 'tox', 'nox', 'nose2',
                   'unittest'}
# A test file run as a plain script runs every test in it (node:test needs no --test; a unittest file
# ends in unittest.main()). Node: *.test.* or *.spec.*, or any script under one of TEST_FOLDERS.
# Python: test_*.py or *_test.py.
NODE_TEST_FILE = re.compile(r'\.(test|spec)\.[cm]?[jt]sx?$')
NODE_SCRIPT = re.compile(r'\.[cm]?[jt]sx?$')
TEST_FOLDERS = {'tests', 'test', '__tests__'}
PY_TEST_FILE = re.compile(r'^(test_.*|.*_test)\.py$')
# node options that take a value before the script, and options that mean no script runs.
NODE_VALUED = {'-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '-C',
               '--conditions', '--input-type', '--inspect-port', '--title', '--watch-path'}
NODE_NO_SCRIPT = {'-e', '--eval', '-p', '--print', '-c', '--check', '-v', '--version', '-h', '--help',
                  '-i', '--interactive'}
# A loop variable used as a whole word: $f or ${f} (shell quotes are already removed).
VAR_REF = re.compile(r'^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$')
PACKAGE_MANAGERS = {'npm', 'yarn', 'pnpm', 'bun'}
TEST_SCRIPT = re.compile(r'^test(:[\w:.-]+)?$')
# Package manager verbs that run the test script: npm's aliases t and tst, and install-test (it) or
# install-ci-test (cit, sit, clean-install-test), which install and then test.
PM_TEST_VERBS = {'test', 't', 'tst', 'it', 'install-test', 'cit', 'sit', 'install-ci-test',
                 'clean-install-test'}
PM_RUN_VERBS = {'run', 'run-script', 'rum', 'urn'}
# Package manager verbs whose later words are package names, paths or settings, never a test verb.
# The search for a test verb stops at the first of these (npm install test-utils, yarn add jest).
PM_STOP_VERBS = {
    'install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isntall', 'add', 'remove', 'rm', 'r',
    'uninstall', 'un', 'unlink', 'ci', 'clean-install', 'ic', 'install-clean', 'exec', 'x', 'dlx', 'create',
    'init', 'publish', 'view', 'v', 'info', 'show', 'why', 'explain', 'link', 'ln', 'update', 'up', 'upgrade',
    'outdated', 'ls', 'list', 'll', 'la', 'config', 'c', 'set', 'get', 'pack', 'version', 'audit', 'help',
    'search', 's', 'find', 'owner', 'dist-tag', 'cache', 'login', 'logout', 'whoami', 'prune', 'dedupe',
    'rebuild', 'start', 'stop', 'restart', 'build', 'fund', 'doctor', 'bin', 'root', 'prefix', 'docs', 'home',
    'repo', 'bugs', 'edit', 'explore', 'completion', 'org', 'team', 'access', 'token', 'profile', 'star',
    'unstar', 'deprecate', 'unpublish', 'shrinkwrap', 'diff', 'pkg', 'query', 'sbom', 'ping', 'adduser',
    'import', 'patch', 'patch-commit', 'store', 'env', 'licenses',
}
# Build tools with a verb that runs tests. The verb may sit anywhere among the tool's words, after other
# goals or a toolchain: make lint test, mvn clean test, ./gradlew clean test, cargo +nightly test.
VERB_TOOLS = {
    'make': re.compile(r'^(test|tests|check)([:_.-][\w:.-]+)?$'),
    'just': re.compile(r'^(test|tests|check)([:_.-][\w:.-]+)?$'),
    'cargo': re.compile(r'^(test|t|nextest)$'),
    'go': re.compile(r'^test$'),
    'deno': re.compile(r'^test$'),
    'dotnet': re.compile(r'^test$'),
    'mvn': re.compile(r'^([\w.-]+:)*(test|verify)$'),
    'mvnw': re.compile(r'^([\w.-]+:)*(test|verify)$'),
    'gradle': re.compile(r'^([\w.-]*:)*(test|check)$'),
    'gradlew': re.compile(r'^([\w.-]*:)*(test|check)$'),
}
# Options of a verb tool that take a value, so the value is not read as a verb (make -C test build,
# cargo build --bin test, gradle build -x test). Each tool's own set adds to the common one.
VERB_TOOL_VALUED_COMMON = {'-C', '-f', '--directory', '--file', '-p', '--package'}
VERB_TOOL_VALUED = {
    'make': {'-I', '--include-dir', '-o', '--old-file', '-W', '--what-if', '--assume-new'},
    'just': {'--justfile', '-d', '--working-directory', '--set'},
    'cargo': {'--bin', '--example', '--test', '--bench', '--features', '-F', '--target', '--target-dir',
              '--manifest-path', '--profile', '-Z', '--config', '--color', '--exclude'},
    'go': {'-o', '-tags', '-mod', '-modfile', '-overlay', '-pkgdir'},
    'deno': {'--config', '-c', '--import-map', '--lock', '--cert', '--location'},
    'dotnet': {'-c', '--configuration', '--framework', '-o', '--output', '-r', '--runtime', '--project',
               '-v', '--verbosity', '-a', '--arch', '--os'},
    'mvn': {'-pl', '--projects', '-P', '--activate-profiles', '-s', '--settings', '-gs', '--global-settings',
            '-rf', '--resume-from', '-T', '--threads', '-l', '--log-file', '-t', '--toolchains', '-b',
            '--builder', '-D', '--define'},
    'gradle': {'-x', '--exclude-task', '--project-dir', '-b', '--build-file', '-c', '--settings-file', '-g',
               '--gradle-user-home', '-I', '--init-script', '-D', '--system-prop', '-P', '--project-prop',
               '--console', '--warning-mode', '--include-build'},
}
VERB_TOOL_VALUED['mvnw'] = VERB_TOOL_VALUED['mvn']
VERB_TOOL_VALUED['gradlew'] = VERB_TOOL_VALUED['gradle']
# Job count options whose value is optional (make -j test runs test on all cores; make -j 8 test).
VERB_TOOL_JOBS = {'-j', '--jobs'}
DIGITS = re.compile(r'^\d+$')
# Launchers too generic to name a test command by themselves (`bash x.sh`).
GENERIC_LAUNCHERS = {'bash', 'sh', 'zsh', 'node', 'npm', 'yarn', 'pnpm', 'bun', 'make', 'just',
                     'cargo', 'go', 'deno', 'ruby', 'perl', 'uv', 'poetry'}
PLAIN_WORD = re.compile(r'^[A-Za-z][\w:.-]*$')

MESSAGE = (
    "Refused by guard-lane-tests: this is a lane, and lanes do not run tests "
    "(many lanes testing at once is what crashes the machine). Do not retry it, "
    "rephrase it, or route it another way. Instead: run the static checks "
    "{checks}, fix what they find, commit, then mail DONE to the coordinator "
    "with what you changed and which tests should cover it. The coordinator "
    "runs one test batch for every lane with `djinn-desk bay`."
)
OVERRIDE_MESSAGE = (
    "Refused by guard-lane-tests: only the coordinator sets the lane marker, "
    "the lane list and the test override (djinn-lane, djinn-lanes.json, "
    "djinn-allow-tests, .djinn/lane, the .djinn folder). A lane must not name, "
    "write, move or remove them. Mail the "
    "coordinator if you think this lane needs tests run."
)


# ---------- shell words ----------

def words(command):
    """Split a command into shell words and operators. Newlines end a command."""
    text = command.replace('\r', '').replace('\n', ' ; ')
    try:
        lexer = shlex.shlex(text, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ''
        return list(lexer)
    except ValueError:
        return text.split()


def segments(command):
    """List of word lists, one per simple command."""
    out, current = [], []
    for word in words(command):
        if word in SEPARATORS or (word and set(word) <= set(';&|()')):
            if current:
                out.append(current)
            current = []
        else:
            current.append(word)
    if current:
        out.append(current)
    return out


def skip_options(argv, start, valued):
    """Index of the first word after start that is not an option of the wrapper."""
    i = start
    while i < len(argv) and (argv[i].startswith('-') or ASSIGNMENT.match(argv[i])):
        if argv[i] == '--':
            return i + 1
        if argv[i] in valued:
            i += 1
        i += 1
    return i


def shell_c_flag(word):
    """True for a shell flag word that carries -c: -c, -lc, -ec, -xc."""
    return word.startswith('-') and not word.startswith('--') and 'c' in word[1:]


def python_target(argv, i, valued=PYTHON_VALUED):
    """(argv, inner) for a python at argv[i]: -m module, -c code, or None when neither."""
    j = i + 1
    while j < len(argv) and argv[j].startswith('-'):
        word = argv[j]
        if word == '-m' and j + 1 < len(argv):
            return [argv[j + 1]] + argv[j + 2:], None
        if word.startswith('-m') and len(word) > 2:
            return [word[2:]] + argv[j + 1:], None
        if word == '-c' and j + 1 < len(argv):
            return ['python -c'], argv[j + 1]
        if word in valued:
            j += 1
        j += 1
    return None


def python_reads_stdin(argv):
    """True for a python argv that runs code from stdin: `python3 -`, or no script, -m or -c before a redirect."""
    j = 1
    while j < len(argv):
        word = argv[j]
        if word == '-':
            return True
        if word.startswith('<'):
            return True
        if not word.startswith('-'):
            return False
        if word.startswith('-m') or word.startswith('-c'):
            return False
        j += 2 if word in PYTHON_VALUED else 1
    return True


def substitutions(command):
    """The text inside each $(...), <(...), >(...) and backtick pair, outermost first."""
    out = []
    i = 0
    while i < len(command):
        if command[i] in '$<>' and command[i + 1:i + 2] == '(':
            depth, j = 1, i + 2
            while j < len(command) and depth:
                depth += {'(': 1, ')': -1}.get(command[j], 0)
                j += 1
            out.append(command[i + 2:j - 1] if depth == 0 else command[i + 2:])
            i = j
        elif command[i] == '`':
            j = command.find('`', i + 1)
            out.append(command[i + 1:] if j < 0 else command[i + 1:j])
            i = len(command) if j < 0 else j + 1
        else:
            i += 1
    return out


def flatten_substitutions(command):
    """The command with each top level $(...), <(...), >(...) and backtick pair replaced by one word.

    A lookup of a program (`$(which python3)`, `"$(command -v pytest)"`, `type -P`) becomes the
    program's name, so `$(which python3) -m pytest` reads as `python3 -m pytest`. Anything else becomes
    a placeholder word that names no runner. The insides are still checked on their own (substitutions).
    """
    out, i = [], 0
    while i < len(command):
        if command[i] in '$<>' and command[i + 1:i + 2] == '(':
            depth, j = 1, i + 2
            while j < len(command) and depth:
                depth += {'(': 1, ')': -1}.get(command[j], 0)
                j += 1
            inner = command[i + 2:j - 1] if depth == 0 else command[i + 2:]
        elif command[i] == '`':
            j = command.find('`', i + 1)
            inner = command[i + 1:] if j < 0 else command[i + 1:j]
            j = len(command) if j < 0 else j + 1
        else:
            out.append(command[i])
            i += 1
            continue
        found = PROGRAM_LOOKUP.match(inner)
        out.append(found.group(1) if found else SUBSTITUTED)
        i = j
    return ''.join(out)


def heredoc_labels(command):
    """'python heredoc' for each python fed a heredoc whose body starts a test runner.

    `python3 - <<'EOF'` ... `pytest.main()` ... `EOF`, or `cat <<EOF | python3`: the line that opens
    the heredoc holds a python reading stdin (no script, -m or -c), and the body names pytest, unittest
    or nose2 (the same check as python -c).
    """
    labels = []
    lines = command.replace('\r', '').split('\n')
    k = 0
    while k < len(lines):
        opener = lines[k]
        delimiters = [m.group(3) for m in HEREDOC.finditer(opener)]
        k += 1
        if not delimiters:
            continue
        body = []
        for delimiter in delimiters:
            while k < len(lines) and lines[k].strip() != delimiter:
                body.append(lines[k])
                k += 1
            k += 1
        python_stdin = any(argv and PYTHONS.match(os.path.basename(argv[0])) and python_reads_stdin(argv)
                           for seg in segments(opener) for argv, _ in run_candidates(seg))
        if python_stdin and PYTHON_C_TEST.search('\n'.join(body)):
            labels.append('python heredoc')
    return labels


def run_starts(argv, start, valued):
    """Where the command after a `tool run` wrapper may start, skipping the wrapper's options.

    A known valued option skips its value. An option this table does not know may or may not take a
    value, so both readings are kept: the next word as the command, and the word after it.
    """
    j = start
    while j < len(argv) and argv[j].startswith('-'):
        if argv[j] == '--':
            return [j + 1]
        j += 2 if argv[j] in valued else 1
    starts = [j]
    last = argv[j - 1] if start < j <= len(argv) else ''
    unknown = last.startswith('-') and '=' not in last and last not in valued and last not in RUN_WRAPPER_FLAGS
    if unknown and j < len(argv):
        starts += run_starts(argv, j + 1, valued)
    return starts


def env_split_string(argv, i):
    """The command string of `env -S 'cmd args'` (or --split-string, -Scmd) at argv[i], else None."""
    j = i + 1
    while j < len(argv) and argv[j].startswith('-'):
        word = argv[j]
        if word in ENV_SPLIT and j + 1 < len(argv):
            return ' '.join(argv[j + 1:])
        if word.startswith('--split-string='):
            return ' '.join([word.split('=', 1)[1]] + argv[j + 1:])
        if word.startswith('-S') and len(word) > 2:
            return ' '.join([word[2:]] + argv[j + 1:])
        if word == '--':
            return None
        j += 2 if word in WRAPPERS['env'][1] else 1
    return None


def run_candidates(argv):
    """Every reading of what a segment really runs, with wrappers and prefixes removed.

    Returns a list of (argv, inner) pairs, where inner is the string of a `bash -c`, `eval` or `env -S`
    call, if any. Most segments have one reading. A `tool run` wrapper with an option the tables do not
    know has two (see run_starts), and `find -exec` has one per -exec.
    """
    i = 0
    while i < len(argv):
        word = argv[i]
        base = os.path.basename(word)
        if ASSIGNMENT.match(word) or word in KEYWORDS:
            i += 1
        elif base == 'eval':
            return [(argv[i:], ' '.join(argv[i + 1:]))]
        elif base == 'timeout':
            i = skip_options(argv, i + 1, {'-s', '--signal', '-k', '--kill-after'}) + 1
        elif base == 'env' and env_split_string(argv, i) is not None:
            return [(argv[i:], env_split_string(argv, i))]
        elif base in WRAPPERS:
            _, valued = WRAPPERS[base]
            i = skip_options(argv, i + 1, valued)
        elif base in RUN_WRAPPERS and i + 1 < len(argv) and argv[i + 1] == RUN_WRAPPERS[base]:
            return [c for s in run_starts(argv, i + 2, RUN_WRAPPER_VALUED) for c in run_candidates(argv[s:])]
        elif base == 'coverage' and i + 1 < len(argv) and argv[i + 1] == 'run':
            synthetic = ['python'] + argv[i + 2:]
            target = python_target(synthetic, 0, PYTHON_VALUED | COVERAGE_VALUED)
            if target is not None and target[1] is None:
                argv, i = target[0], 0
                continue
            return [(['python'] + argv[skip_options(argv, i + 2, COVERAGE_VALUED):], None)]
        elif base == 'find' and any(w in FIND_EXEC for w in argv[i + 1:]):
            found = [c for k in range(i + 1, len(argv)) if argv[k] in FIND_EXEC
                     for c in run_candidates(argv[k + 1:])]
            return found or [(argv[i:], None)]
        elif base in SHELLS and any(shell_c_flag(w) for w in argv[i + 1:]):
            at = next(k for k in range(i + 1, len(argv)) if shell_c_flag(argv[k]))
            at += 1 if at + 1 < len(argv) and argv[at + 1] == '--' else 0
            return [(argv[i:], (argv[at + 1] if at + 1 < len(argv) else ''))]
        elif PYTHONS.match(base) and python_target(argv, i) is not None:
            target, code = python_target(argv, i)
            if code is not None:
                return [((target if PYTHON_C_TEST.search(code) else argv[i:]), None)]
            argv, i = target, 0
        else:
            break
    return [(argv[i:], None)]


def strip_wrappers(argv):
    """The first reading of what a segment runs (run_candidates), as (argv, inner)."""
    return run_candidates(argv)[0]


# ---------- what counts as a test run ----------

def builtin_runner(argv):
    """Label of the built-in runner this argv starts, or None."""
    if not argv:
        return None
    base = os.path.basename(argv[0])
    rest = argv[1:]
    if argv[0] == 'python -c':
        return 'python -c'
    if base in RUNNER_PROGRAMS:
        return base
    if base in VERB_TOOLS:
        label = verb_tool_label(base, rest)
        if label:
            return label
    if base == 'node' and '--test' in rest:
        return 'node --test'
    if base == 'node':
        script = node_script(rest)
        if script and node_test_file(script):
            return 'node ' + script
    if PYTHONS.match(base):
        script = python_script(argv)
        if script and PY_TEST_FILE.match(os.path.basename(script)):
            return 'python ' + script
    if base in PACKAGE_MANAGERS:
        return package_manager_label(base, rest)
    return None


def node_script(rest):
    """The script node runs from its arguments, or None (-e, -p, --check, a REPL, no script)."""
    j = 0
    while j < len(rest):
        word = rest[j]
        if word in NODE_NO_SCRIPT:
            return None
        if word == '--':
            return rest[j + 1] if j + 1 < len(rest) else None
        if not word.startswith('-'):
            return word
        j += 2 if word in NODE_VALUED else 1
    return None


def node_test_file(path):
    """True for a node test file: *.test.* or *.spec.*, or a script inside a tests, test or __tests__ folder."""
    parts = path.replace('\\', '/').split('/')
    if NODE_TEST_FILE.search(parts[-1]):
        return True
    return bool(NODE_SCRIPT.search(parts[-1])) and any(p in TEST_FOLDERS for p in parts[:-1])


def python_script(argv):
    """The script a python argv runs, or None (-m, -c, stdin, no script). argv[0] is the interpreter."""
    j = 1
    while j < len(argv):
        word = argv[j]
        if word == '-' or word.startswith('<') or word.startswith('-m') or word.startswith('-c'):
            return None
        if not word.startswith('-'):
            return word
        j += 2 if word in PYTHON_VALUED else 1
    return None


def for_bindings(segs):
    """{name: words} for each `for name in words` loop among the segments, so `node "$f"` can be read."""
    out = {}
    for seg in segs:
        if len(seg) >= 3 and seg[0] == 'for' and seg[2] == 'in':
            out.setdefault(seg[1], []).extend(seg[3:])
    return out


def expand_loop_variable(argv, bindings):
    """argv once per value of the first loop variable it names ($f or ${f}), or [argv] when it names none."""
    for k, word in enumerate(argv):
        found = VAR_REF.match(word)
        if found and found.group(1) in bindings:
            return [argv[:k] + [value] + argv[k + 1:] for value in bindings[found.group(1)]]
    return [argv]


def verb_tool_label(base, rest):
    """'<tool> <verb>' when any of the tool's positional words (before `--`) is a test verb, else None."""
    valued = VERB_TOOL_VALUED_COMMON | VERB_TOOL_VALUED.get(base, set())
    i = 0
    while i < len(rest):
        word = rest[i]
        if word == '--':
            return None
        if word in VERB_TOOL_JOBS:
            i += 2 if i + 1 < len(rest) and DIGITS.match(rest[i + 1]) else 1
        elif word.startswith('-'):
            i += 2 if word in valued else 1
        elif ASSIGNMENT.match(word):
            i += 1
        elif VERB_TOOLS[base].match(word):
            return base + ' ' + word
        else:
            i += 1
    return None


def package_manager_label(base, rest):
    """Label when npm, yarn, pnpm or bun runs the test script, else None.

    Words that are not options are read in order, so the value of a spaced option or a workspace name
    (pnpm --filter web test, npm -w web test, yarn workspace web test) is passed over. The search stops
    at a verb that takes package names (install, add, ...). After run, the script is the next word, or
    the one after it when an option without `=` came between (npm run --workspace web test).
    """
    stop = rest.index('--') if '--' in rest else len(rest)
    positional = [(k, w) for k, w in enumerate(rest[:stop]) if not w.startswith('-')]
    for n, (k, word) in enumerate(positional):
        if word in PM_TEST_VERBS or TEST_SCRIPT.match(word):
            return base + ' ' + word
        if word in PM_RUN_VERBS:
            after = positional[n + 1:]
            if after and TEST_SCRIPT.match(after[0][1]):
                return base + ' run ' + after[0][1]
            spaced = bool(after) and after[0][0] > k + 1 and '=' not in rest[after[0][0] - 1]
            if spaced and len(after) > 1 and TEST_SCRIPT.match(after[1][1]):
                return base + ' run ' + after[1][1]
            return None
        if base != 'npm' and word in RUNNER_PROGRAMS:
            return word
        if word in PM_STOP_VERBS:
            return None
    return None


def command_head(command):
    """The leading words of a configured test command that identify it."""
    argv, _ = strip_wrappers(words(command))
    if not argv:
        return []
    head = [argv[0]]
    for word in argv[1:]:
        if not PLAIN_WORD.match(word):
            break
        head.append(word)
    if len(head) == 1 and os.path.basename(head[0]) in GENERIC_LAUNCHERS and len(argv) > 1:
        head.append(argv[1])
    return head


def configured_runner(argv, heads):
    """The configured test command this argv starts, or None."""
    for head in heads:
        if head and argv[:len(head)] == head:
            return ' '.join(head)
    return None


def test_labels(command, heads):
    """Every test runner the command starts, looking through wrappers, bash -c, substitutions and heredocs."""
    labels = heredoc_labels(command)
    for inner in substitutions(command):
        labels.extend(test_labels(inner, heads))
    segs = segments(flatten_substitutions(command))
    bindings = for_bindings(segs)
    for seg in segs:
        for argv, inner in run_candidates(seg):
            if inner is not None:
                labels.extend(test_labels(inner, heads))
                continue
            for variant in expand_loop_variable(argv, bindings):
                label = builtin_runner(variant) or configured_runner(variant, heads)
                if label:
                    labels.append(label)
    return labels


# ---------- the worktree ----------

def worktree_root(cwd):
    """The nearest folder at or above cwd holding .git, or cwd itself."""
    here = Path(cwd).resolve()
    for folder in (here, *here.parents):
        if (folder / '.git').exists():
            return folder
    return here


def git_dir(root):
    """The worktree's own git folder: .git itself, or the folder a .git file names. None when neither."""
    dot = root / '.git'
    if dot.is_dir():
        return dot
    try:
        text = dot.read_text(encoding='utf-8').strip()
    except OSError:
        return None
    if not text.startswith(CONFIG['gitdir_prefix']):
        return None
    target = Path(text[len(CONFIG['gitdir_prefix']):].strip())
    return target if target.is_absolute() else (root / target).resolve()


def lane_list_file(env):
    """The coordinator's lane list: <desk home>/state/djinn-lanes.json, desk home from env or under HOME."""
    home = env.get(CONFIG['desk_home_env'])
    if not home:
        home = os.path.join(env.get('HOME') or os.path.expanduser('~'), CONFIG['desk_home_folder'])
    return Path(home).joinpath(*CONFIG['lane_list'])


def listed_lanes(env):
    """Real paths of the lanes in the lane list. Empty when the file is missing, too big or malformed.

    The list is {"lanes": ["/abs/path", ...]} (desk/bay/lanes.mjs writes it). Entries that are not
    absolute path strings, and a filesystem root (which would make every session a lane), are dropped.
    """
    path = lane_list_file(env)
    try:
        if path.stat().st_size > CONFIG['lane_list_max_bytes']:
            return []
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return []
    entries = data.get(CONFIG['lane_list_key']) if isinstance(data, dict) else None
    if not isinstance(entries, list):
        return []
    out = []
    for entry in entries:
        if not isinstance(entry, str) or not entry or '\0' in entry or not os.path.isabs(entry):
            continue
        try:
            real = os.path.realpath(entry)
        except (OSError, ValueError):
            continue
        if os.path.dirname(real) != real:
            out.append(real)
    return out


def under_listed_lane(cwd, env):
    """True when cwd (made real) is a listed lane or sits anywhere under one."""
    lanes = listed_lanes(env)
    if not lanes:
        return False
    try:
        here = os.path.realpath(cwd)
    except (OSError, ValueError):
        return False
    return any(here == lane or here.startswith(lane.rstrip(os.sep) + os.sep) for lane in lanes)


def in_lane(env, root, cwd=None):
    """True when the env var is set, cwd is under a listed lane, or the worktree carries a lane marker."""
    if env.get(CONFIG['lane_env']):
        return True
    if cwd is not None and under_listed_lane(cwd, env):
        return True
    gd = git_dir(root)
    if gd is not None and (gd / CONFIG['lane_marker_git']).exists():
        return True
    return root.joinpath(*CONFIG['lane_marker']).exists()


def read_json(path):
    """Parsed JSON at path, or None when it is missing or unreadable."""
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def as_commands(value):
    """A command string, a list of them, or {command|commands}, as a list."""
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [c for item in value for c in as_commands(item)]
    if isinstance(value, dict):
        return as_commands(value.get('command')) + as_commands(value.get('commands'))
    return []


def bay_commands(config):
    """(test commands, static check commands) named in bay.json."""
    if not isinstance(config, dict):
        return [], []
    groups = config.get('groups')
    values = groups.values() if isinstance(groups, dict) else (groups or [])
    tests = [c for group in values for c in as_commands(group)]
    tests += as_commands(config.get('test_commands'))
    static = as_commands(config.get('static_checks'))
    return tests, static


def override_state(root, now):
    """(allowed, detail) for the worktree's override file (in its git folder) at time now."""
    gd = git_dir(root)
    path = gd / CONFIG['override_git'] if gd is not None else None
    if path is None or not path.exists():
        return False, 'no override'
    data = read_json(path)
    if not isinstance(data, dict):
        return False, 'override file is not a JSON object'
    reason = str(data.get('reason') or '').strip()
    if not reason:
        return False, 'override has no reason'
    try:
        expires = datetime.fromisoformat(str(data.get('expires')))
    except ValueError:
        return False, 'override expiry is not an ISO 8601 time'
    if expires.tzinfo is None:
        return False, 'override expiry has no time zone offset'
    if expires <= now:
        return False, 'override expired at ' + expires.isoformat()
    return True, reason


def protected_path(path):
    """True for a path (already made absolute and normalized) that is a marker, an override or .djinn."""
    parts = path.parts
    if not parts:
        return False
    if parts[-1] in CONFIG['protected_files'] or parts[-1] == CONFIG['djinn_folder']:
        return True
    return parts[-len(CONFIG['lane_marker']):] == CONFIG['lane_marker']


def touches_override(payload):
    """True when the tool call writes or names a lane marker, an override, or the .djinn folder itself."""
    tool = payload.get('tool_name')
    data = payload.get('tool_input') or {}
    if tool in CONFIG['write_tools']:
        raw = str(next((data[k] for k in CONFIG['path_keys'] if data.get(k)), ''))
        if not raw:
            return False
        target = Path(raw)
        if not target.is_absolute():
            target = Path(payload.get('cwd') or os.getcwd()) / target
        return protected_path(Path(os.path.normpath(os.path.realpath(target))))
    if tool == 'Bash':
        command = data.get('command') or ''
        texts = [command, *words(command)]
        if any(name in text for text in texts for name in CONFIG['protected_names']):
            return True
        for word in words(command):
            norm = os.path.normpath(word.rstrip('/')) if word.strip('/') else ''
            if norm and Path(norm).name == CONFIG['djinn_folder']:
                return True
            if norm and any(Path(norm).parts[-len(tail):] == tail for tail in CONFIG['desk_state_paths']):
                return True
    return False


# ---------- decision ----------

def decide(payload, env, now):
    """(decision, detail, labels, static checks).

    decision is 'allow', 'deny', 'deny-override' or 'override'; detail says why
    (for an override, its reason; for a deny, the override's state).
    """
    cwd = payload.get('cwd') or os.getcwd()
    root = worktree_root(cwd)
    if not in_lane(env, root, cwd):
        return 'allow', 'not a lane', [], []
    if touches_override(payload):
        return 'deny-override', 'lane touched the override file', [], []
    if payload.get('tool_name') != 'Bash':
        return 'allow', 'not a shell command', [], []
    tests, static = bay_commands(read_json(root.joinpath(*CONFIG['bay_config'])))
    heads = [h for h in (command_head(c) for c in tests) if h]
    labels = test_labels((payload.get('tool_input') or {}).get('command') or '', heads)
    if not labels:
        return 'allow', 'no test command', [], []
    allowed, detail = override_state(root, now)
    if allowed:
        return 'override', detail, labels, static
    return 'deny', detail, labels, static


def log_line(payload, decision, detail, labels, now):
    """Append one line about a block or an override. Never raises."""
    try:
        line = json.dumps({
            't': now.isoformat(timespec='seconds'),
            'guard': CONFIG['guard_name'],
            'decision': decision,
            'session': payload.get('session_id'),
            'cwd': payload.get('cwd') or os.getcwd(),
            'matched': labels,
            'detail': detail,
            'command': (payload.get('tool_input') or {}).get('command'),
        })
        with open(CONFIG['log_path'], 'a', encoding='utf-8') as handle:
            handle.write(line + '\n')
    except OSError:
        pass


def deny(reason):
    """Print the PreToolUse deny decision."""
    print(json.dumps({
        'hookSpecificOutput': {
            'hookEventName': 'PreToolUse',
            'permissionDecision': 'deny',
            'permissionDecisionReason': reason,
        }
    }))


def main():
    """Read the payload; deny test runs in a lane unless the override allows them."""
    try:
        payload = json.load(sys.stdin)
    except (ValueError, OSError):
        return 0
    if not isinstance(payload, dict):
        return 0
    now = datetime.now(timezone.utc)
    decision, detail, labels, static = decide(payload, os.environ, now)
    if decision == 'allow':
        return 0
    log_line(payload, decision, detail, labels, now)
    if decision == 'deny-override':
        deny(OVERRIDE_MESSAGE)
    elif decision == 'deny':
        checks = ('from .djinn/bay.json (' + ', '.join(static) + ')') if static else '(lint, type checks)'
        deny(MESSAGE.format(checks=checks) + ' Matched: ' + ', '.join(labels) + '.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
