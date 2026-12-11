"""tools/make-release.sh: READY only when every test file passes.

P2 MEDIUM-6: the old script took the status of the last node test file only,
hid node output, and ran one of the Python test files. Each case here builds a
tiny throwaway git repo (the release script and privacy check copied in, a few
planted test files), runs the script on it, and reads the verdict. The real
repo's tests are never run from here, so there is no recursion.

@interacts  copies tools/make-release.sh and tools/privacy-check.py into a temp
            git repo; runs git, the script, and through it node and pytest on
            the planted files; writes a temp privacy patterns file.
@deps       unittest, subprocess, tempfile, shutil (standard library); needs
            bash, git, unzip, node, and python3 with pytest, else it skips.
@complexity three script runs, each at most two node and two pytest child
            processes on one-test files.
@alloc      one temp folder per test (repo, release output, patterns file),
            removed in tearDown.
"""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
RUN_TIMEOUT_S = 180
PATTERN_NEVER_PRESENT = "planted-category\tQQ_PATTERN_THAT_NO_FILE_HOLDS_QQ\n"

NODE_PASS = "import test from 'node:test';\ntest('passes', () => {});\n"
NODE_FAIL = "import test from 'node:test';\ntest('fails', () => { throw new Error('planted node failure'); });\n"
PY_PASS = "import unittest\n\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        pass\n"
PY_FAIL = ("import unittest\n\n\nclass T(unittest.TestCase):\n    def test_bad(self):\n"
           "        self.fail('planted python failure')\n")


def tools_missing():
    needed = ("bash", "git", "unzip", "node", "python3")
    missing = [name for name in needed if shutil.which(name) is None]
    if not missing:
        probe = subprocess.run(["python3", "-c", "import pytest"], capture_output=True)
        if probe.returncode != 0:
            missing.append("pytest for python3")
    return missing


@unittest.skipIf(tools_missing(), f"needs {tools_missing()}")
class MakeReleaseVerdictTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.repo = root / "repo"
        (self.repo / "tools").mkdir(parents=True)
        (self.repo / "tests").mkdir()
        shutil.copy2(HERE / "tools" / "make-release.sh", self.repo / "tools" / "make-release.sh")
        shutil.copy2(HERE / "tools" / "privacy-check.py", self.repo / "tools" / "privacy-check.py")
        self.out = root / "out"
        self.patterns = root / "patterns.txt"
        self.patterns.write_text(PATTERN_NEVER_PRESENT, encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def plant(self, files):
        for rel, text in files.items():
            (self.repo / rel).write_text(text, encoding="utf-8")
        git = ["git", "-C", str(self.repo), "-c", "user.name=test", "-c", "user.email=test@example.invalid",
               "-c", "commit.gpgsign=false"]
        subprocess.run(git[:3] + ["init", "-q"], check=True, capture_output=True)
        subprocess.run(git + ["add", "-A"], check=True, capture_output=True)
        subprocess.run(git + ["commit", "-q", "-m", "planted"], check=True, capture_output=True)

    def release(self):
        env = {**os.environ, "DJINN_DESK_PRIVATE_PATTERNS": str(self.patterns)}
        done = subprocess.run(["bash", str(self.repo / "tools" / "make-release.sh"), str(self.out)],
                              capture_output=True, text=True, env=env, timeout=RUN_TIMEOUT_S)
        return done.returncode, done.stdout + done.stderr

    def test_failing_node_file_that_is_not_last_blocks_ready(self):
        self.plant({"tests/a-broken.test.mjs": NODE_FAIL, "tests/z-fine.test.mjs": NODE_PASS,
                    "tests/test_deskmail.py": PY_PASS})
        code, out = self.release()
        self.assertNotEqual(code, 0, out)
        self.assertNotIn("READY: ", out.replace("NOT READY: ", ""))
        self.assertIn("FAIL  tests/a-broken.test.mjs", out)
        self.assertIn("planted node failure", out)

    def test_failing_python_file_other_than_deskmail_blocks_ready(self):
        self.plant({"tests/a.test.mjs": NODE_PASS, "tests/test_deskmail.py": PY_PASS,
                    "tests/test_token_report.py": PY_FAIL})
        code, out = self.release()
        self.assertNotEqual(code, 0, out)
        self.assertNotIn("READY: ", out.replace("NOT READY: ", ""))
        self.assertIn("FAIL  tests/test_token_report.py", out)
        self.assertIn("planted python failure", out)

    def test_all_files_passing_reports_ready(self):
        self.plant({"tests/a.test.mjs": NODE_PASS, "tests/b.test.mjs": NODE_PASS,
                    "tests/test_deskmail.py": PY_PASS, "tests/test_other.py": PY_PASS})
        code, out = self.release()
        self.assertEqual(code, 0, out)
        self.assertIn("READY: ", out)
        self.assertNotIn("NOT READY", out)


if __name__ == "__main__":
    unittest.main()
