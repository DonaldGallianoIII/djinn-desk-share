"""The deletion patterns both delete guards match against.

Model:  Claude Fable 5.1
Status: unreviewed
Date:   2026-09-19

Kept in its own module so guard-destructive.py (shell commands and inline
code) and guard-deleting-code.py (files being written) cannot drift apart:
both import CODE_PATTERNS from here and neither keeps a copy.
tests/test_guard_destructive.py checks both guards hold this very list.
The filename uses underscores because Python's import system needs it.

It also holds the prefix every shell pattern starts with (program()), so a
delete program counts only where it starts a shell command, never as a word
inside a grep pattern or a commit message. SCRIPT_PATTERNS uses the same
prefix for shell deletes inside a file being written (a .sh file, a Makefile
recipe, a package.json script); guard-deleting-code.py applies it.

@interacts  imported by guard-destructive.py and guard-deleting-code.py.
@deps       none.
@complexity constant: list literals and string joins at import.
@alloc      the lists and prefix strings, module lifetime.
"""

# The start of a shell segment (^ or a line start, ; & | ( a backtick or $( ),
# then optional VAR=value words. The same text as guard-git-history.py's
# SEGMENT; tests/test_guard_destructive.py checks the two stay equal.
SEGMENT = r'(?:^|[;&|(`]|\$\()\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*'

# Words after which the next word is the command that runs. Shell keywords
# that open a command; wrappers, with their options skipped (a dash option, a
# dash option with its value such as `sudo -u root`, a VAR=value for env, a
# number for timeout or nice -n); and `sh -c` / `bash -lc`, whose quoted
# string is itself a command.
KEYWORDS = r'(?:then|do|else|elif|if|while|until|!|\{)\s+'
WRAPPER_NAMES = r'(?:sudo|doas|env|command|exec|nice|nohup|time|timeout|xargs|setsid|stdbuf|ionice)'
# The value after -u never starts with a dash, so each word parses one way
# and a run of options cannot make the regex backtrack exponentially.
WRAPPER_ARG = r'(?:-[ugCUI]\s+[^-\s]\S*|-\S+|[A-Za-z_][A-Za-z0-9_]*=\S*|\d[\w.]*)\s+'
WRAPPER = WRAPPER_NAMES + r'\s+(?:' + WRAPPER_ARG + r')*'
SHELL_C = r'(?:ba|z|k|da)?sh\s+(?:-\w+\s+)*?-\w*c\s+'
LEAD = SEGMENT + r'(?:' + KEYWORDS + r'|' + WRAPPER + r'|' + SHELL_C + r')*'

# How the program word itself may be spelled: an opening quote, a backslash
# (which skips an alias) or a path (/bin/x, ./bin/x) in front of the name.
PROGRAM_PATH = r'["\']?(?:\\|[^\s;&|()<>\'"`\\]*/)?'


def program(names, lead=LEAD):
    """Regex for one of the |-separated program names starting a shell command.

    @complexity O(1) to build. Matching is O(n * w) at worst, n characters
                of command and w words in one segment: each loop in the prefix
                consumes whole words, so retries are bounded by the words.
    @alloc      one string per call, made at import.
    """
    return lead + PROGRAM_PATH + r'(?:' + names + r')["\']?'


CODE_PATTERNS = [
    ('shutil.rmtree', r'\bshutil\.rmtree\b'),
    ('os.remove / os.unlink / os.rmdir / os.removedirs', r'\bos\.(remove|unlink|rmdir|removedirs)\b'),
    ('Path.unlink / Path.rmdir', r'\.(unlink|rmdir)\(\s*(missing_ok\s*=\s*\w+\s*)?\)'),
    ('send2trash', r'\bsend2trash\b'),
    ('fs.rm / fs.unlink / fs.rmdir (node)', r'\bfs(\.promises)?\.(rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b'),
    ('rimraf (node)', r'\brimraf\b'),
    ('Remove-Item (PowerShell)', r'\bRemove-Item\b'),
    ('std::fs::remove (rust)', r'\bfs::remove_(file|dir|dir_all)\b'),
    ('DROP / TRUNCATE in code', r'(?i)\b(drop\s+(database|table|schema)|truncate\s+table)\b'),
    ('subprocess running rm', r'subprocess\.\w+\(\s*\[?\s*[\'"]rm[\'"]'),
]

# Where a shell command starts inside a file being written: a line start or a
# shell separator (as in SEGMENT), or an opening quote, because a package.json
# script and a string handed to os.system or execSync are commands too. A
# Makefile recipe line may lead with @, - or +, a YAML list item with -.
SCRIPT_SEGMENT = r'(?:^|[;&|(`"\']|\$\()\s*(?:[@+-]\s*)*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*'
SCRIPT_LEAD = SCRIPT_SEGMENT + r'(?:' + KEYWORDS + r'|' + WRAPPER + r'|' + SHELL_C + r')*'

# Shell deletes in a file body. Matched with re.MULTILINE so ^ is each line.
# guard-destructive.py does not use this list: for a typed command its own
# shell rows apply, and a quote there is an argument, not a command start.
SCRIPT_PATTERNS = [
    ('shell rm / rmdir / unlink / shred in a script', program('rm|rmdir|unlink|shred', SCRIPT_LEAD) + r'(?:\s|$)'),
]
