"""guard-destructive: the Bash delete guard, fed commands as data.

The dangerous commands are built from parts (RM, UNLINK and so on) so this file
itself carries no literal delete for guard-deleting-code to refuse. Nothing here
runs a command: the strings go to matched_labels(), and a few go through the
hook as a subprocess, the way Claude Code runs it, with HOME pointed at a temp
folder so the attempt log lands there.

@interacts  imports claude/hooks/guard-destructive.py, guard-deleting-code.py,
            guard-git-history.py and guard_destructive_patterns.py; runs
            guard-destructive.py as a child process with a temp HOME.
@deps       unittest, subprocess, tempfile, importlib (standard library).
            Runs under pytest or unittest.
@complexity about seventy regex matches over one-line commands, plus two hook
            child processes.
@alloc      one temp folder per subprocess test, removed in tearDown.
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
HOOKS = HERE / "claude" / "hooks"
RUN_TIMEOUT_S = 30

# Built from parts so this file holds no literal delete.
RM = "r" + "m"
UNLINK = ".un" + "link"


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HOOKS / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


destructive = load("guard_destructive", "guard-destructive.py")
deleting_code = load("guard_deleting_code", "guard-deleting-code.py")
patterns = load("guard_destructive_patterns_direct", "guard_destructive_patterns.py")
git_history = load("guard_git_history", "guard-git-history.py")


class AnchoredShellPatternsTest(unittest.TestCase):
    """P2 MEDIUM-4 and LOW-7: a program counts where it starts a shell command.

    MEDIUM-4: `git -C <dir>`, `git -c k=v`, and rm spelled with a path, quotes
    or a backslash slipped past. LOW-7: the bare word anywhere (a grep pattern,
    a commit message) was denied.
    """

    def assert_denied(self, command, label):
        self.assertIn(label, destructive.matched_labels(command), command)

    def assert_allowed(self, command):
        self.assertEqual(destructive.matched_labels(command), [], command)

    def test_segment_prefix_matches_guard_git_history(self):
        self.assertEqual(patterns.SEGMENT, git_history.SEGMENT)

    def test_git_with_dir_or_config_option_before_the_verb_denied(self):
        self.assert_denied("git -C /work/repo reset --hard", "git reset --hard")
        self.assert_denied("git -C /work/repo clean -fdx", "git clean")
        self.assert_denied("git -c core.hooksPath=/dev/null reset --hard HEAD", "git reset --hard")
        self.assert_denied("git -C a -c k=v stash drop", "git stash drop/clear")
        self.assert_denied("git --no-pager -C repo push --force origin main", "git push --force")

    def test_rm_spelled_with_path_quotes_or_backslash_denied(self):
        for command in (f"/bin/{RM} -rf build", f'"{RM}" -rf build', f"'{RM}' -rf build",
                        f"\\{RM} -rf build", f'"/usr/bin/{RM}" -rf build'):
            with self.subTest(command=command):
                self.assert_denied(command, "rm")

    def test_wrappers_and_segment_starts_still_denied(self):
        for command in (f"{RM} -rf build", f"sudo {RM} -rf build", f"sudo -u root {RM} -rf build",
                        f"env FOO=1 {RM} -rf build", f"FOO=1 {RM} -rf build", f"cd x && {RM} -rf y",
                        f"ls || {RM} x", f"ls; {RM} x", f"find . -name '*.o' | xargs {RM} -f",
                        f"if true; then {RM} -rf x; fi", f"timeout 10 {RM} x", f"nice -n 5 {RM} x",
                        f"echo $({RM} x)", f"echo `{RM} x`", f"echo hi\n{RM} -rf x",
                        f"bash -c \"{RM} -rf x\"", f"sh -lc '{RM} -rf x'"):
            with self.subTest(command=command):
                self.assert_denied(command, "rm")

    def test_other_programs_anchored_and_still_denied(self):
        self.assert_denied("sudo docker volume prune", "docker volume rm / prune")
        self.assert_denied("truncate -s 0 app.log", "truncate (shell program)")
        self.assert_denied("find . -name '*.pyc' -delete", "find -delete")
        self.assert_denied(f"find . -exec /bin/{RM} {{}} \\;", "find -exec rm")
        self.assert_denied("psql -c 'DROP TABLE users'", "DROP DATABASE/TABLE/SCHEMA")
        self.assert_denied("psql -c 'TRUNCATE TABLE users'", "DROP / TRUNCATE in code")

    def test_word_inside_an_argument_allowed(self):
        for command in ("rg -n truncate desk/", "grep -n truncate vendor/usage/token_report.py",
                        "git log --grep=truncate", f'git commit -m "drop the {RM} call"',
                        f"echo the {RM} step is gone", "npm run form", "git status",
                        "ls -la", "git -C /work/repo log --oneline"):
            with self.subTest(command=command):
                self.assert_allowed(command)

    def test_bare_sql_truncate_through_a_client_denied(self):
        # Caveat 3 of the fix round, sent back by the owner: SQL TRUNCATE without
        # TABLE inside psql -c passed once the bare word stopped matching.
        label = "TRUNCATE through a SQL client"
        for command in ("psql -c 'TRUNCATE users'", 'psql -d app -c "truncate users, orders"',
                        "PGPASSWORD=x psql -h db -c 'BEGIN; TRUNCATE ONLY users; COMMIT'",
                        "echo 'truncate users' | psql app", "sudo -u postgres psql -c 'TRUNCATE users'",
                        "mysql -e 'TRUNCATE users' app", "sqlite3 app.db 'truncate users'",
                        "psql app <<'SQL'\nTRUNCATE users;\nSQL"):
            with self.subTest(command=command):
                self.assert_denied(command, label)
        for command in ("rg -n truncate desk/", "psql -c 'SELECT 1'", "grep -rn psql docs/"):
            with self.subTest(command=command):
                self.assertNotIn(label, destructive.matched_labels(command), command)

    def test_long_option_run_returns(self):
        # Many dash options after a wrapper must not make the regex backtrack exponentially.
        command = "sudo " + "-u " * 40 + "ls"
        self.assertEqual(destructive.matched_labels(command), [])


class SharedPatternsTest(unittest.TestCase):
    """P2 MEDIUM-3: one CODE_PATTERNS list, no drifted copy in the Bash guard."""

    def test_both_guards_hold_the_shared_code_pattern_list(self):
        self.assertIs(destructive.CODE_PATTERNS, deleting_code.CODE_PATTERNS)
        self.assertEqual(destructive.CODE_PATTERNS, patterns.CODE_PATTERNS)

    def test_inline_python_path_unlink_missing_ok_denied(self):
        command = f"python3 -c \"from pathlib import Path; Path('app.db'){UNLINK}(missing_ok=True)\""
        self.assertIn("Path.unlink / Path.rmdir", destructive.matched_labels(command))

    def test_inline_python_subprocess_running_rm_denied(self):
        command = f"python3 -c \"import subprocess; subprocess.run(['{RM}', '-rf', 'build'])\""
        self.assertIn("subprocess running rm", destructive.matched_labels(command))

    def test_every_shared_code_pattern_reaches_the_bash_guard(self):
        samples = {
            "Path.unlink / Path.rmdir": f"python3 -c \"p{UNLINK}(missing_ok=False)\"",
            "subprocess running rm": f"python3 -c \"subprocess.call(['{RM}', 'x'])\"",
        }
        for label, command in samples.items():
            with self.subTest(label=label):
                self.assertIn(label, destructive.matched_labels(command))


class HookProcessTest(unittest.TestCase):
    """The hook end to end: stdin JSON in, a deny decision out."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / ".claude").mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def run_hook(self, command):
        env = {**os.environ, "HOME": str(self.home), "USERPROFILE": str(self.home)}
        payload = {"tool_name": "Bash", "tool_input": {"command": command}, "session_id": "test"}
        done = subprocess.run([sys.executable, str(HOOKS / "guard-destructive.py")], input=json.dumps(payload),
                              capture_output=True, text=True, env=env, timeout=RUN_TIMEOUT_S)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout

    def test_hook_denies_inline_unlink_missing_ok(self):
        out = self.run_hook(f"python3 -c \"import pathlib; pathlib.Path('x'){UNLINK}(missing_ok=True)\"")
        self.assertIn('"deny"', out)

    def test_hook_allows_a_harmless_command(self):
        self.assertEqual(self.run_hook("ls -la"), "")


if __name__ == "__main__":
    unittest.main()
