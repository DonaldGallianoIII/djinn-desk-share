"""An install from a new folder rewires the old folder's guard hook entries, and doctor checks every one (P2 HIGH-2).

Model:  Claude Opus 5.5, 2026-11-28
Status: written, not yet run

The old installer appended the new folder's guard commands beside the old ones. Once the old folder was
deleted, its commands exited 2 (missing script), which blocks every Bash, Write and Edit call. The doctor
read only the first matching entry and advised a re-run that rewrote nothing. Same style as
test_install_bay.py: unittest, temp folders only, the installer imported in process.

@interacts  points CLAUDE_CONFIG_DIR and DJINN_DESK_HOME at a temp folder and runs install.merge_settings,
            install.hook_wired_check and install.uninstall there. Reads docs/ROLLOUT.md.
@deps       unittest, tempfile, json (standard library).
@complexity a few settings documents of under ten hook entries each.
@alloc      one temp folder per test, removed in tearDown; env vars put back in tearDown.
"""
import argparse
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
import install  # noqa: E402

ENV_KEYS = ("CLAUDE_CONFIG_DIR", "DJINN_DESK_HOME")
GUARDS = ("guard-destructive.py", "guard-deleting-code.py", "guard-lane-tests.py")


class Quiet(install.Report):
    """A doctor report that keeps rows without printing them."""

    def add(self, status, name, detail=""):
        self.rows.append((status, name, detail))


class RewireTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.saved = {k: os.environ.get(k) for k in ENV_KEYS}
        os.environ["CLAUDE_CONFIG_DIR"] = str(self.root / "claude")
        os.environ["DJINN_DESK_HOME"] = str(self.root / "desk")
        self.old = (self.root / "djinn-desk-0.1").as_posix()  # an earlier install folder, already deleted

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def old_command(self, script):
        return f'"/usr/bin/python3" "{self.old}/claude/hooks/{script}"'

    def write_settings(self, s):
        path = self.root / "claude" / "settings.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(s), encoding="utf-8")

    def settings(self):
        return json.loads((self.root / "claude" / "settings.json").read_text(encoding="utf-8"))

    def commands(self, s=None):
        s = s or self.settings()
        return [h["command"] for _, _, h in install.all_hook_commands(s)]

    def old_install_settings(self, extra_user_hooks=()):
        pre = [{"matcher": m, "hooks": [{"type": "command", "command": self.old_command(g)}]}
               for m, g in (("Bash", GUARDS[0]), ("Write|Edit", GUARDS[1]), ("Bash|Write", GUARDS[2]))]
        pre.extend(extra_user_hooks)
        return {"hooks": {"PreToolUse": pre},
                "extraKnownMarketplaces": {"djinn-desk": {"source": {"source": "directory", "path": self.old}}}}

    def test_install_from_a_new_folder_rewrites_the_old_entries_in_place(self):
        """Old code: three new entries were appended and the three old ones stayed, pointing at a gone folder."""
        user_own = {"matcher": "Bash", "hooks": [{"type": "command", "command": '"python3" "/home/u/.claude/hooks/guard-destructive.py"'}]}
        unrelated = {"matcher": "Bash", "hooks": [{"type": "command", "command": "echo hi"}]}
        self.write_settings(self.old_install_settings([user_own, unrelated]))
        rewired = install.merge_settings(install.Manifest(), git_guard=False)
        cmds = self.commands()
        self.assertEqual(len(rewired), 3)
        self.assertFalse([c for c in cmds if self.old in c], "no entry still points at the old folder")
        for g in GUARDS:
            self.assertEqual(cmds.count(install.guard_command(g)), 1, f"{g} wired once, not beside an old copy")
        self.assertIn(user_own["hooks"][0]["command"], cmds, "a user's own ~/.claude/hooks script is not ours: kept")
        self.assertIn("echo hi", cmds, "unrelated user hooks are kept")
        self.assertEqual(self.settings()["extraKnownMarketplaces"]["djinn-desk"]["source"]["path"], install.ROOT.as_posix())

    def test_uninstall_removes_the_rewired_entries(self):
        self.write_settings(self.old_install_settings())
        install.merge_settings(install.Manifest(), git_guard=False)
        install.uninstall(argparse.Namespace(dry_run=False, purge=False))
        path = self.root / "claude" / "settings.json"
        left = self.commands() if path.exists() else []
        self.assertFalse([c for c in left if install.guard_in_command(c)], left)

    def test_doctor_checks_every_entry_not_the_first(self):
        """Old code read hit[0]: a good first entry hid a broken second one that blocks every call."""
        install.merge_settings(install.Manifest(), git_guard=False)
        s = self.settings()
        s["hooks"]["PreToolUse"].append({"matcher": "Bash", "hooks": [{"type": "command", "command": self.old_command(GUARDS[0])}]})
        rep = Quiet()
        install.hook_wired_check(rep, s)
        row = next(r for r in rep.rows if GUARDS[0] in r[1])
        self.assertEqual(row[0], install.FAIL, rep.rows)
        self.assertIn("1 of 2 entries", row[2])

    def test_doctor_advice_is_true(self):
        """The doctor says run install.py; running it must clear the FAIL (old code: it rewrote nothing)."""
        self.write_settings(self.old_install_settings())
        rep = Quiet()
        install.hook_wired_check(rep, self.settings())
        self.assertTrue(all(r[0] == install.FAIL and "install.py" in r[2] for r in rep.rows), rep.rows)
        install.merge_settings(install.Manifest(), git_guard=False)
        rep = Quiet()
        install.hook_wired_check(rep, self.settings())
        self.assertEqual([r[0] for r in rep.rows], [install.OK] * len(GUARDS), rep.rows)

    def test_rollout_says_update_over_the_existing_folder(self):
        text = (install.ROOT / "docs" / "ROLLOUT.md").read_text(encoding="utf-8")
        self.assertNotIn("over a fresh folder", text)
        self.assertIn("over the existing folder", text)


if __name__ == "__main__":
    unittest.main()
