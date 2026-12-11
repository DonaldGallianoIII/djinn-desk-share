"""guard-deleting-code: the Write and Edit delete guard, fed file bodies as data.

P2 MEDIUM-5: a shell script, a Makefile recipe or a package.json script that
deletes used to pass, because the shared list had no shell rm row. The
dangerous bodies are built from parts (RM, RMTREE) so this file carries no
literal delete for the guard itself to refuse.

@interacts  imports claude/hooks/guard-deleting-code.py (and through it
            guard_destructive_patterns.py); runs the hook as a child process
            with a temp HOME so the attempt log lands there.
@deps       unittest, subprocess, tempfile, importlib, json (standard library).
            Runs under pytest or unittest.
@complexity about twenty regex matches over short file bodies, plus two hook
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
HOOK = HERE / "claude" / "hooks" / "guard-deleting-code.py"
RUN_TIMEOUT_S = 30
SCRIPT_LABEL = "shell rm / rmdir / unlink / shred in a script"

# Built from parts so this file holds no literal delete.
RM = "r" + "m"
RMTREE = "shutil." + "rmtree"

spec = importlib.util.spec_from_file_location("guard_deleting_code_t", HOOK)
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class ScriptBodiesTest(unittest.TestCase):
    def assert_denied(self, path, text):
        self.assertIn(SCRIPT_LABEL, guard.matched_labels(path, text), f"{path}: {text!r}")

    def assert_allowed(self, path, text):
        self.assertEqual(guard.matched_labels(path, text), [], f"{path}: {text!r}")

    def test_shell_script_with_rm_denied(self):
        self.assert_denied("scripts/clean.sh", f"#!/bin/sh\nset -e\n{RM} -rf dist\n")
        self.assert_denied("scripts/clean.sh", f"cd web && {RM} -rf dist\n")
        self.assert_denied("scripts/clean.sh", f"if [ -d dist ]; then\n  sudo {RM} -rf dist\nfi\n")
        self.assert_denied("scripts/clean", f"#!/usr/bin/env bash\n/bin/{RM} -rf build\n")

    def test_makefile_recipe_with_rm_denied(self):
        self.assert_denied("Makefile", f"clean:\n\t{RM} -rf dist build\n")
        self.assert_denied("Makefile", f"clean:\n\t@{RM} -rf dist\n")
        self.assert_denied("Makefile", f"clean:\n\t-{RM} -f *.o\n")

    def test_package_json_script_with_rm_denied(self):
        body = json.dumps({"scripts": {"clean": f"{RM} -rf dist", "build": "tsc"}}, indent=2)
        self.assert_denied("package.json", body)
        self.assert_denied("package.json", json.dumps({"scripts": {"clean": f"cd web && {RM} -rf dist"}}))

    def test_code_handing_rm_to_a_shell_denied(self):
        self.assert_denied("tools/clean.py", f'import os\nos.system("{RM} -rf dist")\n')
        self.assert_denied("tools/clean.mjs", f"execSync('{RM} -rf dist')\n")

    def test_scripts_without_a_delete_allowed(self):
        self.assert_allowed("scripts/build.sh", "#!/bin/sh\nset -e\nnpm run build\necho done\n")
        self.assert_allowed("scripts/run.sh", f"docker run --{RM} -it alpine sh\n")
        self.assert_allowed("scripts/run.sh", f"# {RM} the cache by hand if it goes stale\nnpm test\n")
        self.assert_allowed("package.json", json.dumps({"scripts": {"build": "tsc", "form": "node form.js"}}))
        self.assert_allowed("tools/args.py", f'parser.add_argument("--{RM}", action="store_true")\n')
        self.assert_allowed("tools/labels.py", f"LABELS = [('{RM}', 1), ('{RM}dir', 2)]\n")

    def test_markdown_prose_still_exempt(self):
        self.assertEqual(guard.matched_labels("docs/clean.md", f"Run `{RM} -rf dist` by hand.\n"), [])

    def test_txt_exemption_is_kept_and_documented(self):
        # Kept on purpose (CONFIG comment): review notes are .txt and quote deletion code.
        self.assertIn(".txt", guard.CONFIG["prose_suffixes"])
        self.assertEqual(guard.matched_labels("audits/x/fence.txt", f"{RMTREE}('x')\n"), [])

    def test_code_patterns_still_apply(self):
        self.assertIn("shutil.rmtree", guard.matched_labels("x.py", f"import shutil\n{RMTREE}('data')\n"))


class HookProcessTest(unittest.TestCase):
    """End to end: the Write tool call on stdin, a deny decision on stdout."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        (self.home / ".claude").mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def run_hook(self, path, content):
        env = {**os.environ, "HOME": str(self.home), "USERPROFILE": str(self.home)}
        payload = {"tool_name": "Write", "tool_input": {"file_path": path, "content": content}, "session_id": "test"}
        done = subprocess.run([sys.executable, str(HOOK)], input=json.dumps(payload),
                              capture_output=True, text=True, env=env, timeout=RUN_TIMEOUT_S)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout

    def test_write_of_clean_sh_denied(self):
        self.assertIn('"deny"', self.run_hook("scripts/clean.sh", f"#!/bin/sh\n{RM} -rf dist\n"))

    def test_write_of_build_sh_allowed(self):
        self.assertEqual(self.run_hook("scripts/build.sh", "#!/bin/sh\nnpm run build\n"), "")


if __name__ == "__main__":
    unittest.main()
