"""Installer and doctor keep Claude Code's copy of the desk plugin in step with the repo (P2 HIGH-1).

Model:  Claude Opus 5.5, 2026-11-28
Status: written, not yet run

Claude Code keeps a cached copy of a plugin keyed by its version and refreshes it only when that version
string changes. These tests prove: the repo's plugin.json version carries a digest of the plugin's files,
the doctor fails a stale copy (naming hooks.json) instead of passing on a listed name, and a re-install
runs `claude plugin update` for a stale copy. Same style as test_install_bay.py: unittest, temp folders
only, the installer imported in process, the claude CLI faked, never the real one.

@interacts  points CLAUDE_CONFIG_DIR and DJINN_DESK_HOME at a temp folder; writes a fake
            installed_plugins.json and a fake plugin copy there; patches install.which and install.run
            so no claude child process starts. Reads desk/ in this repo, never writes it.
@deps       unittest, unittest.mock, tempfile, shutil, json (standard library).
@complexity each test copies the desk plugin's shipped files once (about 40 small files).
@alloc      one temp folder per test, removed in tearDown; env vars put back in tearDown.
"""
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
import install  # noqa: E402

DESK = HERE / "desk"
ENV_KEYS = ("CLAUDE_CONFIG_DIR", "DJINN_DESK_HOME", "CLAUDE_CODE_PLUGIN_CACHE_DIR")
OLD_HOOKS = {"hooks": {"PostToolUse": [{"matcher": "Write|Edit", "hooks": [{"type": "command", "command": "node x"}]}]}}


class Quiet(install.Report):
    """A doctor report that keeps rows without printing them."""

    def add(self, status, name, detail=""):
        self.rows.append((status, name, detail))


class PluginRefreshTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.saved = {k: os.environ.get(k) for k in ENV_KEYS}
        os.environ["CLAUDE_CONFIG_DIR"] = str(self.root / "claude")
        os.environ["DJINN_DESK_HOME"] = str(self.root / "desk-home")
        os.environ.pop("CLAUDE_CODE_PLUGIN_CACHE_DIR", None)

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def copy_plugin(self, name="0.1.0"):
        """A cached copy holding exactly the repo's shipped files, as Claude Code would make it."""
        dst = self.root / "claude" / "plugins" / "cache" / "djinn-desk" / "djinn-desk" / name
        for rel in install.desk_plugin_files(DESK):
            (dst / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(DESK / rel, dst / rel)
        return dst

    def record(self, copy, version):
        return {"id": install.desk_plugin_key(), "scope": "user", "installPath": str(copy), "version": version}

    def write_installed(self, records):
        path = self.root / "claude" / "plugins" / "installed_plugins.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"version": 2, "plugins": {install.desk_plugin_key(): records}}), encoding="utf-8")

    def test_plugin_version_carries_the_content_digest(self):
        """Old code: plugin.json stayed 0.1.0 through every change, so Claude Code never refreshed its copy."""
        version = json.loads((DESK / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))["version"]
        self.assertEqual(version, install.stamped_version(DESK),
                         "desk/ changed without a restamp: run python3 install.py stamp-plugin")

    def test_digest_moves_when_hooks_json_changes(self):
        copy = self.copy_plugin()
        before = install.desk_plugin_digest(copy)
        (copy / "hooks" / "hooks.json").write_text(json.dumps(OLD_HOOKS), encoding="utf-8")
        self.assertNotEqual(install.desk_plugin_digest(copy), before)

    def test_stamp_ignores_its_own_version_field(self):
        copy = self.copy_plugin()
        install.stamp_plugin(folder=copy)
        once = json.loads((copy / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))["version"]
        install.stamp_plugin(folder=copy)
        twice = json.loads((copy / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))["version"]
        self.assertEqual(once, twice, "restamping an unchanged plugin is a no-op")

    def test_doctor_fails_a_stale_copy_and_names_hooks_json(self):
        """Old code: the doctor only checked the name was listed, so a copy with the old hooks.json passed."""
        copy = self.copy_plugin()
        (copy / "hooks" / "hooks.json").write_text(json.dumps(OLD_HOOKS), encoding="utf-8")
        (copy / "hooks" / "worklog.mjs").unlink()
        rep = Quiet()
        install.desk_plugin_check(rep, [self.record(copy, "0.1.0")])
        self.assertEqual(rep.rows[0][0], install.FAIL, rep.rows)
        self.assertIn("hooks/hooks.json, ", rep.rows[0][2], "hooks.json is named first")
        self.assertIn("hooks/worklog.mjs", rep.rows[0][2])
        self.assertIn("claude plugin update", rep.rows[0][2], "the advice names the step that fixes it")

    def test_doctor_passes_a_matching_copy_and_an_in_place_load(self):
        copy = self.copy_plugin()
        rep = Quiet()
        install.desk_plugin_check(rep, [self.record(copy, install.stamped_version(DESK)),
                                        {"id": install.desk_plugin_key(), "readFromFolder": str(DESK)}])
        self.assertEqual(rep.rows[0][0], install.OK, rep.rows)

    def test_doctor_fails_an_in_place_load_from_another_folder(self):
        rep = Quiet()
        install.desk_plugin_check(rep, [{"id": install.desk_plugin_key(), "readFromFolder": str(self.root / "old" / "desk")}])
        self.assertEqual(rep.rows[0][0], install.FAIL, rep.rows)
        self.assertIn("loads in place from", rep.rows[0][2])

    def test_reinstall_runs_plugin_update_for_a_stale_copy(self):
        """Old code: register_plugins took "already installed" as success and nothing refreshed the copy."""
        stale = self.copy_plugin()
        (stale / "hooks" / "hooks.json").write_text(json.dumps(OLD_HOOKS), encoding="utf-8")
        self.write_installed([self.record(stale, "0.1.0")])
        calls = []

        def fake_run(cmd, timeout=None, env=None, input_text=None, cwd=None):
            calls.append(cmd)
            if cmd[:3] == ["claude", "plugin", "update"]:
                fresh = self.copy_plugin(install.stamped_version(DESK))
                self.write_installed([self.record(fresh, install.stamped_version(DESK))])
            return 1, "", "unknown command"  # `plugin list --json` fails, so records come from installed_plugins.json

        with mock.patch.object(install, "which", lambda name: "/fake/claude" if name == "claude" else shutil.which(name)), \
                mock.patch.object(install, "run", fake_run):
            status, msg = install.refresh_desk_plugin()
        self.assertIn(["claude", "plugin", "update", install.desk_plugin_key(), "--scope", "user"], calls)
        self.assertEqual(status, install.OK, msg)

    def test_reinstall_reports_a_copy_that_stays_stale(self):
        stale = self.copy_plugin()
        (stale / "hooks" / "hooks.json").write_text(json.dumps(OLD_HOOKS), encoding="utf-8")
        self.write_installed([self.record(stale, "0.1.0")])
        with mock.patch.object(install, "which", lambda name: "/fake/claude" if name == "claude" else None), \
                mock.patch.object(install, "run", lambda cmd, **kw: (1, "", "")):
            status, msg = install.refresh_desk_plugin()
        self.assertEqual(status, install.FAIL)
        self.assertIn("still stale", msg)


if __name__ == "__main__":
    unittest.main()
