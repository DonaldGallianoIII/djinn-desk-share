"""Installer wiring for Test Bay: the lane test hook lands in settings, and doctor checks it and bay.json.

Model:  Claude Opus 5.5, 2026-11-28
Status: not yet reviewed

Test Bay step S8 (docs/plans/2026-11-28-test-bay.md). Same style as test_deskmail.py: unittest, temp
folders only, the installer imported in process.

@interacts  points CLAUDE_CONFIG_DIR and DJINN_DESK_HOME at a temp folder and runs install.merge_settings
            and install.uninstall there; runs the doctor's lane hook and bay.json checks, which start the
            hook and node as child processes; runs `git init` in a temp folder.
@deps       unittest, tempfile, subprocess, json (standard library); git and node on PATH.
@complexity a handful of child processes per test.
@alloc      one temp folder per test, removed in tearDown; env vars put back in tearDown.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
import install  # noqa: E402

LANE_HOOK = "guard-lane-tests.py"
ENV_KEYS = ("CLAUDE_CONFIG_DIR", "DJINN_DESK_HOME", "DJINN_LANE")
HAVE_NODE = shutil.which("node") is not None
HAVE_GIT = shutil.which("git") is not None


class Quiet(install.Report):
    """A doctor report that keeps rows without printing them."""

    def add(self, status, name, detail=""):
        self.rows.append((status, name, detail))


class InstallBayTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.saved = {k: os.environ.get(k) for k in ENV_KEYS}
        os.environ["CLAUDE_CONFIG_DIR"] = str(self.root / "claude")
        os.environ["DJINN_DESK_HOME"] = str(self.root / "desk")
        os.environ.pop("DJINN_LANE", None)

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def settings(self):
        return json.loads((self.root / "claude" / "settings.json").read_text(encoding="utf-8"))

    def lane_entries(self):
        pre = self.settings().get("hooks", {}).get("PreToolUse", [])
        return [(e["matcher"], h["command"]) for e in pre for h in e.get("hooks", []) if LANE_HOOK in h["command"]]

    def test_fragment_has_the_lane_hook(self):
        commands = [(m, c) for m, c in install.hook_entries(git_guard=False) if LANE_HOOK in c]
        self.assertEqual(len(commands), 1)
        matcher, command = commands[0]
        self.assertIn("Bash", matcher.split("|"))
        self.assertIn("Write", matcher.split("|"), "a lane must not write the override file either")
        self.assertTrue(Path(command.split('"')[3]).exists(), "the wired script path exists")

    def test_merge_wires_it_once_and_uninstall_removes_it(self):
        man = install.Manifest()
        install.merge_settings(man, git_guard=False)
        install.merge_settings(install.Manifest(), git_guard=False)
        self.assertEqual(len(self.lane_entries()), 1, "a second install does not add it twice")
        recorded = [c for c in install.Manifest().data["changes"] if c["kind"] == "hook" and LANE_HOOK in c["command"]]
        self.assertEqual(len(recorded), 1, "the manifest records it so uninstall can reverse it")
        install.uninstall(argparse.Namespace(dry_run=False, purge=False))
        path = self.root / "claude" / "settings.json"
        self.assertTrue(not path.exists() or not self.lane_entries())

    def test_doctor_lane_hook_cases_pass_even_from_inside_a_lane(self):
        os.environ["DJINN_LANE"] = "bay/S8"
        rep = Quiet()
        install.lane_guard_check(rep)
        self.assertEqual(len(rep.rows), 3)
        self.assertEqual([r[0] for r in rep.rows], [install.OK] * 3, rep.rows)
        self.assertEqual([r[2] for r in rep.rows], ["denied", "allowed", "allowed"])

    def test_doctor_names_the_next_step_when_the_lane_hook_is_not_wired(self):
        """Review fix: an install updated by git pull lacks the hook; doctor says to rerun install.py."""
        install.merge_settings(install.Manifest(), git_guard=False)
        s = self.settings()
        for e in s["hooks"]["PreToolUse"]:
            e["hooks"] = [h for h in e["hooks"] if LANE_HOOK not in h["command"]]
        rep = Quiet()
        install.hook_wired_check(rep, s)
        row = next(r for r in rep.rows if LANE_HOOK in r[1])
        self.assertEqual(row[0], install.FAIL)
        self.assertIn("python3 install.py", row[2])
        rep = Quiet()
        install.lane_guard_check(rep)
        self.assertTrue(all("not proof it is wired" in r[1] for r in rep.rows), "the direct run never reads as proof of wiring")

    @unittest.skipUnless(HAVE_GIT, "needs git")
    def test_doctor_warns_about_an_unmarked_linked_worktree(self):
        """Review fix: nothing marked lanes, so the hook never fired; doctor now names each unmarked one."""
        repo = self.root / "repo"
        repo.mkdir()
        git = lambda *a: subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a], check=True, capture_output=True)
        git("init", "-q", "-b", "main")
        git("commit", "-q", "--allow-empty", "-m", "init")
        rep = Quiet()
        install.lane_marker_check(rep, cwd=repo)
        self.assertEqual(rep.rows[0][0], install.SKIP)
        lane = self.root / "lane-a"
        git("worktree", "add", "-q", "-b", "lane-a", str(lane))
        rep = Quiet()
        install.lane_marker_check(rep, cwd=repo)
        self.assertEqual(rep.rows[0][0], install.WARN)
        self.assertIn(f"mark-lane {lane}", rep.rows[0][2])
        gdir = subprocess.run(["git", "-C", str(lane), "rev-parse", "--absolute-git-dir"], capture_output=True, text=True, check=True).stdout.strip()
        Path(gdir, "djinn-lane").write_text("{}\n", encoding="utf-8")
        rep = Quiet()
        install.lane_marker_check(rep, cwd=repo)
        self.assertEqual(rep.rows[0][0], install.OK, rep.rows)

    @unittest.skipUnless(HAVE_NODE and HAVE_GIT, "needs node and git")
    def test_doctor_bay_json_absent_good_and_bad(self):
        repo = self.root / "repo"
        repo.mkdir()
        subprocess.run(["git", "init", "-q", str(repo)], check=True)

        rep = Quiet()
        install.bay_config_check(rep, cwd=repo)
        self.assertEqual([r[0] for r in rep.rows], [install.OK, install.SKIP], rep.rows)

        (repo / ".djinn").mkdir()
        good = json.loads((HERE / "templates" / "bay.json").read_text(encoding="utf-8"))
        (repo / ".djinn" / "bay.json").write_text(json.dumps(good), encoding="utf-8")
        rep = Quiet()
        install.bay_config_check(rep, cwd=repo)
        self.assertEqual([r[0] for r in rep.rows], [install.OK, install.OK], rep.rows)
        self.assertIn("gcp-spot", rep.rows[1][2])

        good["runners"]["local"]["slots"] = 0
        (repo / ".djinn" / "bay.json").write_text(json.dumps(good), encoding="utf-8")
        rep = Quiet()
        install.bay_config_check(rep, cwd=repo)
        self.assertEqual(rep.rows[1][0], install.FAIL)
        self.assertIn("runners.local.slots", rep.rows[1][2], "the failure names the field")


if __name__ == "__main__":
    unittest.main()
