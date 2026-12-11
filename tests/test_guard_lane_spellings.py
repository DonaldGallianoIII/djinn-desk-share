"""guard-lane-tests: spellings of a test run that used to get past the lane hook (P1 MEDIUM-10 to MEDIUM-12).

Model:  Claude Opus 5.5
Status: unreviewed, not yet run (written in a no-test-runs fix round)
Date:   2026-11-28

Each class is one finding. MUST_DENY is the must-deny corpus for it: every attack string in the finding and
in the review's REC-10 corpus (audits/2026-11-28-2149-full/agents/breaker.md, test-strategist.md). ALLOWED
holds look-alikes that are not test runs, so a fix does not over-refuse. The heads come from this repo's
own .djinn/bay.json, the way the hook builds them in a lane here.

@interacts  imports claude/hooks/guard-lane-tests.py and calls test_labels and decide; reads this repo's
            .djinn/bay.json and templates/bay.json; decide reads a temp worktree's (absent) bay.json.
@deps       unittest, importlib, json, tempfile (standard library). Runs under pytest or unittest.
@complexity about 120 pure function calls on commands of a few words; no subprocess.
@alloc      one temp folder for the static check case, removed with its context manager.
"""
import importlib.util
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
HOOK = HERE / "claude" / "hooks" / "guard-lane-tests.py"
BAY_CONFIGS = (HERE / ".djinn" / "bay.json", HERE / "templates" / "bay.json")
FIXED_NOW = datetime(2026, 11, 28, 12, 0, tzinfo=timezone.utc)

spec = importlib.util.spec_from_file_location("guard_lane_tests", HOOK)
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


def repo_heads():
    """The configured test command heads of this repo's .djinn/bay.json."""
    tests, _ = guard.bay_commands(json.loads(BAY_CONFIGS[0].read_text(encoding="utf-8")))
    return [h for h in (guard.command_head(c) for c in tests) if h]


class SpellingCase(unittest.TestCase):
    MUST_DENY = ()
    ALLOWED = ()

    def labels(self, command):
        return guard.test_labels(command, repo_heads())

    def check_corpus(self):
        for command in self.MUST_DENY:
            with self.subTest(must_deny=command):
                self.assertTrue(self.labels(command), command)
        for command in self.ALLOWED:
            with self.subTest(allowed=command):
                self.assertEqual(self.labels(command), [], command)


class VerbAnywhereTest(SpellingCase):
    """P1 MEDIUM-10: the test verb is not the first word after the tool (breaker MEDIUM-4)."""

    MUST_DENY = (
        "mvn clean test", "mvn clean verify", "./gradlew clean test", "gradle :app:test", "make lint test",
        "make all check", "cargo +nightly test", "npm t", "npm it", "pnpm --filter web test",
        "npm --prefix web test", "npm -w web test", "yarn workspace web test",
        # Close relatives of the same shapes.
        "./mvnw -q clean test", "mvn surefire:test", "make -j test", "make -j 8 lint test",
        "make VERBOSE=1 lint test", "npm tst", "npm cit", "pnpm -r test", "pnpm t",
        "npm run --workspace web test", "yarn workspaces foreach -A run test", "yarn workspace web jest",
    )
    ALLOWED = (
        "make lint", "make build VERSION=test", "make -C test build", "mvn -pl test-utils dependency:tree",
        "gradle build -x test", "cargo build --bin test", "cargo run -- test", "go build -o test ./cmd/x",
        "npm install test-utils", "yarn add jest", "pnpm add -D vitest", "npm run build -- test",
        "npm run lint", "npm view jest version", "npm ci",
    )

    def test_verb_anywhere_is_a_test_run(self):
        self.check_corpus()

    def test_the_repos_own_static_checks_pass_in_a_lane(self):
        """P1 LOW-3 watch: the static checks the deny message names must not be denied themselves."""
        static = []
        for path in BAY_CONFIGS:
            static += guard.bay_commands(json.loads(path.read_text(encoding="utf-8")))[1]
        self.assertTrue(static)
        with tempfile.TemporaryDirectory() as t:
            (Path(t) / ".git").mkdir()
            for command in static:
                with self.subTest(command=command):
                    payload = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": t}
                    self.assertEqual(guard.decide(payload, {"DJINN_LANE": "x"}, FIXED_NOW)[0], "allow", command)


PY_HEREDOC = "python3 - <<'EOF'\nimport pytest; raise SystemExit(pytest.main([\"tests\"]))\nEOF"
PY_HEREDOC_UNITTEST = "python3 - <<EOF\nimport unittest\nunittest.main(module='tests.test_a')\nEOF"
PIPED_HEREDOC = "cat <<'EOF' | python3\nimport unittest\nunittest.main()\nEOF"
COMMIT_HEREDOC = "git commit -m \"$(cat <<'EOF'\nFix the pytest.main call\nEOF\n)\""


class WrapperAndLauncherTest(SpellingCase):
    """P1 MEDIUM-11: coverage, uv run flags, find -exec, a substituted interpreter, a python heredoc
    (breaker MEDIUM-5), plus the two REC-10 rows from breaker LOW-2 (env -S, bash -c --)."""

    MUST_DENY = (
        "coverage run -m pytest", "python3 -m coverage run -m pytest", "uv run --extra test pytest",
        "uv run --group dev pytest", "uv run --python 3.12 pytest",
        "find tests -name '*.test.mjs' -exec node --test {} +", "$(which python3) -m pytest",
        "\"$(command -v pytest)\" tests", PY_HEREDOC,
        "env -S 'pytest -x'", "bash -c -- pytest",
        # Close relatives of the same shapes.
        "coverage run --source src -m pytest", "coverage run -m unittest discover",
        "uv run --some-new-flag value pytest", "uv run --frozen --some-new-flag value python -m pytest",
        "uv run -m pytest", "poetry run --some-flag x pytest", "conda run -n env pytest",
        "find . -name 'test_*.py' -exec pytest {} \\;", "find tests -execdir npm test \\;",
        "`which python3` -m pytest", "$(command -v python3) -I -m pytest tests", "$(type -P pytest) -q",
        PY_HEREDOC_UNITTEST, PIPED_HEREDOC, "env --split-string='npm test'", "sh -c -- 'npm test'",
    )
    ALLOWED = (
        "uv run ruff check .", "uv run --frozen mypy src", "uv run -q mypy pytest_plugins/",
        "uv run python -m py_compile tests/test_a.py", "coverage report -m", "coverage html",
        "find tests -name '*.py' -exec grep -l pytest {} +", "find . -name '*.pyc' -print",
        "echo $(which pytest)", "$(which ruff) check .", "python3 - <<'EOF'\nprint('hello')\nEOF",
        "cat > notes.txt <<'EOF'\nimport pytest\nEOF", "python3 script.py <<EOF\nimport pytest\nEOF",
        COMMIT_HEREDOC, "env -S 'ruff check .'", "bash -c -- 'git status'",
    )

    def test_wrappers_and_launchers_are_looked_through(self):
        self.check_corpus()

    def test_docstring_names_what_is_looked_through(self):
        """The module docstring claimed uv run and substitution were looked through when they were not."""
        for name in ("coverage run", "find ... -exec", "$(which python3) -m pytest", "heredoc", "env -S"):
            self.assertIn(name, guard.__doc__, name)


class TestFileAsScriptTest(SpellingCase):
    """P1 MEDIUM-12: a test file run as a plain script runs every test in it (devils-advocate MEDIUM-2)."""

    MUST_DENY = (
        "node tests/bay-cli.test.mjs", "python3 tests/test_install_bay.py", "node tests/a.test.mjs",
        "python3 tests/test_a.py", "for f in tests/*.test.mjs; do node \"$f\"; done",
        # Close relatives of the same shapes.
        "node ./src/thing.spec.js", "node --import tsx tests/a.test.ts", "node tests/helpers/run-all.mjs",
        "node __tests__/a.js", "node -- tests/a.test.mjs", "python tests/integration/api_test.py",
        "python3 -u test_x.py", "coverage run tests/test_a.py", "uv run python tests/test_a.py",
        "for f in tests/test_*.py; do python3 $f; done", "for f in tests/*.test.mjs; do node \"${f}\" || exit 1; done",
    )
    ALLOWED = (
        "node server.mjs", "node desk/bin/djinn-desk.mjs bay plan", "node scripts/build.mjs",
        "node --check tests/bay-cli.test.mjs", "node -e \"console.log(1)\"", "node --version",
        "python3 install.py doctor", "python3 tools/check_voice.py", "python3 tests/fixtures/make_data.py",
        "python3 -m py_compile tests/test_a.py", "python3 -I script.py",
        "for f in desk/*.mjs; do node --check \"$f\"; done", "for f in tests/*.test.mjs; do echo \"$f\"; done",
    )

    def test_a_test_file_run_as_a_script_is_a_run(self):
        self.check_corpus()


if __name__ == "__main__":
    unittest.main()
