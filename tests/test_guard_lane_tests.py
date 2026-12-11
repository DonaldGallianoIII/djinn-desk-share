"""guard-lane-tests: lanes may not run tests; the coordinator's override lets them.

@interacts  makes a temp worktree (a .git folder holding the optional
            djinn-lane marker and djinn-allow-tests override, an optional
            .djinn/lane and .djinn/bay.json) and a temp HOME for the
            log and the (empty) desk home, so the real lane list is never read; runs the hook as a subprocess, the way Claude Code does, and
            imports it for the word-level cases.
@deps       unittest, subprocess, tempfile, importlib (standard library).
            Runs under pytest or unittest.
@complexity a few dozen hook runs, each on a command of a few words.
@alloc      one temp folder per test, removed in tearDown.
"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
HOOK = HERE / "claude" / "hooks" / "guard-lane-tests.py"
OVERRIDE_HOURS = 2
FIXED_NOW = datetime(2026, 11, 28, 12, 0, tzinfo=timezone.utc)

spec = importlib.util.spec_from_file_location("guard_lane_tests", HOOK)
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class LaneHookTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.home = root / "home"
        (self.home / ".claude").mkdir(parents=True)
        self.wt = root / "wt"
        (self.wt / ".git").mkdir(parents=True)
        (self.wt / "src").mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def make_lane(self):
        (self.wt / ".djinn").mkdir(exist_ok=True)
        (self.wt / ".djinn" / "lane").write_text("bay/S4\n", encoding="utf-8")

    def write_override(self, expires, reason="coordinator batch 1"):
        (self.wt / ".git" / "djinn-allow-tests").write_text(json.dumps({"reason": reason, "expires": expires}), encoding="utf-8")

    def run_hook(self, command, tool="Bash", cwd=None, lane_env=None, tool_input=None):
        env = {k: v for k, v in os.environ.items() if k not in ("DJINN_LANE", "DJINN_DESK_HOME")}
        env.update({"HOME": str(self.home), "USERPROFILE": str(self.home),
                    "DJINN_DESK_HOME": str(self.home / ".djinn-desk")})
        if lane_env:
            env["DJINN_LANE"] = lane_env
        payload = {"tool_name": tool, "tool_input": tool_input or {"command": command},
                   "cwd": str(cwd or self.wt / "src"), "session_id": "test"}
        done = subprocess.run([sys.executable, str(HOOK)], input=json.dumps(payload),
                              capture_output=True, text=True, env=env)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout

    def log_lines(self):
        path = self.home / ".claude" / "lane-tests.log"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]

    # The four cases the plan names.

    def test_pytest_in_lane_denied(self):
        self.make_lane()
        out = self.run_hook("pytest tests/test_x.py -q")
        self.assertIn('"deny"', out)
        self.assertIn("static checks", out)
        self.assertIn("mail DONE", out)
        self.assertEqual(self.log_lines()[-1]["decision"], "deny")

    def test_ruff_in_lane_allowed(self):
        self.make_lane()
        self.assertEqual(self.run_hook("ruff check src && mypy src"), "")
        self.assertEqual(self.log_lines(), [])

    def test_pytest_outside_lane_allowed(self):
        self.assertEqual(self.run_hook("pytest tests"), "")

    def test_unexpired_override_allows(self):
        self.make_lane()
        self.write_override((FIXED_NOW.replace(year=2099)).isoformat())
        self.assertEqual(self.run_hook("python3 -m pytest tests"), "")
        last = self.log_lines()[-1]
        self.assertEqual(last["decision"], "override")
        self.assertEqual(last["detail"], "coordinator batch 1")

    def test_expired_override_denies(self):
        self.make_lane()
        self.write_override((FIXED_NOW - timedelta(hours=OVERRIDE_HOURS)).isoformat())
        self.assertIn('"deny"', self.run_hook("pytest"))
        self.assertIn("expired", self.log_lines()[-1]["detail"])

    # Lane detection, the override's own guard, and bay.json commands.

    def test_env_var_marks_a_lane(self):
        self.assertIn('"deny"', self.run_hook("node --test tests/a.test.mjs", lane_env="w4"))

    def test_lane_cannot_write_override(self):
        self.make_lane()
        target = str(self.wt / ".djinn" / "bay" / "allow-tests")
        out = self.run_hook("", tool="Write", tool_input={"file_path": target, "content": "{}"})
        self.assertIn("only the coordinator", out)
        self.assertIn('"deny"', self.run_hook("echo '{}' > .djinn/bay/allow-tests"))

    def test_coordinator_can_write_override(self):
        target = str(self.wt / ".git" / "djinn-allow-tests")
        self.assertEqual(self.run_hook("", tool="Write", tool_input={"file_path": target, "content": "{}"}), "")

    # Review fixes (2026-11-28 security and devils-advocate reviews).

    def test_marker_in_the_git_folder_marks_a_lane(self):
        (self.wt / ".git" / "djinn-lane").write_text('{"lane": "wt"}\n', encoding="utf-8")
        self.assertIn('"deny"', self.run_hook("pytest"))

    def test_marker_in_a_linked_worktrees_git_folder_marks_a_lane(self):
        admin = Path(self.tmp.name) / "main" / ".git" / "worktrees" / "lane"
        admin.mkdir(parents=True)
        linked = Path(self.tmp.name) / "linked"
        linked.mkdir()
        (linked / ".git").write_text(f"gitdir: {admin}\n", encoding="utf-8")
        self.assertEqual(self.run_hook("pytest", cwd=linked), "")
        (admin / "djinn-lane").write_text("{}\n", encoding="utf-8")
        self.assertIn('"deny"', self.run_hook("pytest", cwd=linked))

    def test_in_tree_override_is_no_longer_read(self):
        self.make_lane()
        folder = self.wt / ".djinn" / "bay"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "allow-tests").write_text(json.dumps({"reason": "forged", "expires": "2099-01-01T00:00:00+00:00"}), encoding="utf-8")
        self.assertIn('"deny"', self.run_hook("pytest"))

    def test_lane_cannot_forge_or_unmark(self):
        self.make_lane()
        dotdot = str(self.wt / ".djinn" / "bay" / ".." / "bay" / "allow-tests")
        for tool_input in ({"file_path": dotdot, "content": "{}"},
                           {"file_path": str(self.wt / ".git" / "djinn-allow-tests"), "content": "{}"},
                           {"file_path": str(self.wt / ".git" / "djinn-lane"), "content": ""},
                           {"file_path": "../.djinn/lane", "content": ""}):
            self.assertIn("only the coordinator", self.run_hook("", tool="Write", tool_input=tool_input), tool_input)
        for command in ["echo '{}' > .djinn/bay/allow-te''sts", "echo x > .git/djinn-allow-tests",
                        ": > .djinn/lane", "cat .djinn/lane", "mv .djinn elsewhere", "ls ./.djinn/",
                        'echo x > "$(git rev-parse --git-dir)/djinn-lane"']:
            self.assertIn("only the coordinator", self.run_hook(command), command)
        self.assertEqual(self.run_hook("cat .djinn/bay.json"), "", "reading the config is still fine")

    def test_bay_json_commands_and_static_checks(self):
        self.make_lane()
        (self.wt / ".djinn" / "bay.json").write_text(json.dumps({
            "static_checks": ["ruff check ."],
            "groups": {"api": {"command": "make test-api"}, "e2e": {"commands": ["./scripts/e2e.sh --fast"]}},
        }), encoding="utf-8")
        out = self.run_hook("make test-api")
        self.assertIn('"deny"', out)
        self.assertIn("ruff check .", out)
        self.assertIn('"deny"', self.run_hook("./scripts/e2e.sh"))
        self.assertEqual(self.run_hook("make lint"), "")

    def test_override_without_reason_denies(self):
        self.make_lane()
        self.write_override(FIXED_NOW.replace(year=2099).isoformat(), reason="")
        self.assertIn('"deny"', self.run_hook("pytest"))


class MatchingTest(unittest.TestCase):
    """Which commands count as a test run. No subprocess; pure functions."""

    def labels(self, command):
        return guard.test_labels(command, [])

    def test_builtin_runners_found(self):
        for command in ["pytest", "py.test -x", "python -m pytest tests", "npm test", "npm run test:unit",
                        "yarn test", "pnpm vitest run", "npx jest --ci", "vitest", "npx playwright test",
                        "node --test tests/a.test.mjs", "for t in tests/*.mjs; do node --test \"$t\"; done"]:
            self.assertTrue(self.labels(command), command)

    def test_wrappers_looked_through(self):
        for command in ["JAX_PLATFORMS=cpu systemd-run --user --scope -q -p MemoryMax=3G -p MemorySwapMax=0 python3 -m pytest t.py",
                        "timeout 60 pytest", "env CI=1 uv run pytest", "bash -c 'cd x && pytest'",
                        "cd sub; nice -n 10 npm test"]:
            self.assertTrue(self.labels(command), command)

    def test_review_bypass_forms_are_found(self):
        """Each form the 2026-11-28 security review found allowed, one per line."""
        for command in ["python3 -I -m pytest", "python -B -X dev -m pytest tests", "python3 -mpytest",
                        'python -c "import pytest; pytest.main()"', "python -m unittest discover",
                        "tox", "tox -e py312", "nox -s tests", "make test", "make -C backend check", "just test",
                        "cargo test", "cargo nextest run", "go test ./...", "deno test", "dotnet test",
                        "nohup pytest", "xargs pytest", "find tests -name '*.py' | xargs -n 1 pytest",
                        "uvx pytest", "pipx run pytest", "eval pytest", "eval 'cd x && pytest'",
                        'echo "$(pytest)"', "echo `pytest`", "diff <(pytest -q) expected.txt",
                        "bash -lc 'pytest'", "sh -ec 'npm test'", "doas pytest", "setsid pytest",
                        "watch -n 5 pytest", "mocha", "nose2"]:
            self.assertTrue(self.labels(command), command)

    def test_review_forms_do_not_catch_plain_work(self):
        for command in ["make", "make lint", "make build", "cargo build", "cargo check", "go build ./...", "go vet ./...",
                        'python -c "print(1)"', "python3 -I script.py", "echo $(git rev-parse HEAD)",
                        "xargs grep pytest", "eval echo pytest", "watch -n 5 git status"]:
            self.assertEqual(self.labels(command), [], command)

    def test_mentions_are_not_runs(self):
        for command in ["grep -rn pytest .", "git commit -m 'skip pytest in lanes'", "echo node --test",
                        "cat pytest.ini", "pip install pytest", "npm install", "node server.mjs",
                        "ls tests | grep jest"]:
            self.assertEqual(self.labels(command), [], command)

    def test_a_test_file_run_as_a_script_is_a_run(self):
        """`node server.mjs` above stays allowed; the same shape on a test file runs every test in it (P1 MEDIUM-12)."""
        for command in ["node tests/bay-cli.test.mjs", "python3 tests/test_install_bay.py",
                        "for f in tests/*.test.mjs; do node \"$f\"; done", "node src/a.spec.js"]:
            self.assertTrue(self.labels(command), command)

    def test_override_state_uses_given_clock(self):
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            (root / ".git").mkdir(parents=True)
            expires = FIXED_NOW + timedelta(hours=OVERRIDE_HOURS)
            (root / ".git" / "djinn-allow-tests").write_text(
                json.dumps({"reason": "r", "expires": expires.isoformat()}), encoding="utf-8")
            self.assertTrue(guard.override_state(root, FIXED_NOW)[0])
            self.assertFalse(guard.override_state(root, expires)[0])


if __name__ == "__main__":
    unittest.main()
