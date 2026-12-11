"""The installer records a stable interpreter path, not the resolved versioned one (P2 MEDIUM-7).

Model:  Claude Opus 5.5, 2026-11-28
Status: written, not yet run

The old installer wrote Path(sys.executable).resolve() into the hook commands, both wrappers and
config.json. On Homebrew that is a Cellar folder `brew upgrade` deletes (pyenv and uv alike), and then the
guards fail open and the commands cannot start. Same style as test_install_bay.py: unittest, temp folders
only, the installer imported in process, sys.executable and the PATH lookup patched, never the real one.

@interacts  points CLAUDE_CONFIG_DIR and DJINN_DESK_HOME at a temp folder; makes a symlink to this
            interpreter there; patches install.sys.executable, install.which and install.run for the
            duration of one test; writes a temp config.json and runs install.interpreter_check on it.
@deps       unittest, unittest.mock, tempfile, json, os (standard library).
@complexity one symlink and a few path computations per test.
@alloc      one temp folder per test, removed in tearDown; env vars put back in tearDown.
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
import install  # noqa: E402

ENV_KEYS = ("CLAUDE_CONFIG_DIR", "DJINN_DESK_HOME")
PYENV_EXE = "/home/u/.pyenv/versions/3.12.1/bin/python3.12"
PYENV_SHIM = "/home/u/.pyenv/shims/python3"


class Quiet(install.Report):
    """A doctor report that keeps rows without printing them."""

    def add(self, status, name, detail=""):
        self.rows.append((status, name, detail))


class InterpreterTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.saved = {k: os.environ.get(k) for k in ENV_KEYS}
        os.environ["CLAUDE_CONFIG_DIR"] = str(self.root / "claude")
        os.environ["DJINN_DESK_HOME"] = str(self.root / "desk")

    def tearDown(self):
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def stable_link(self):
        """A symlink like /opt/homebrew/bin/python3.12 that points into a versioned folder."""
        real = self.root / "Cellar" / "python@3.12" / "3.12.1" / "bin" / "python3.12"
        real.parent.mkdir(parents=True)
        real.write_text("", encoding="utf-8")
        link = self.root / "bin" / "python3.12"
        link.parent.mkdir()
        try:
            os.symlink(real, link)
        except (OSError, NotImplementedError):
            self.skipTest("symlinks not available")
        return link

    def test_the_unresolved_symlink_is_recorded(self):
        """Old code resolved the link into the Cellar folder an upgrade deletes."""
        link = self.stable_link()
        with mock.patch.object(install.sys, "executable", str(link)):
            self.assertEqual(install.python_exe(), link)
            for _, command in install.hook_entries(git_guard=True):
                self.assertTrue(command.startswith(f'"{link.as_posix()}" '), command)
                self.assertNotIn("3.12.1", command)

    def test_a_versioned_executable_falls_back_to_python3_on_path(self):
        with mock.patch.object(install.sys, "executable", PYENV_EXE), \
                mock.patch.object(install, "which", lambda name: PYENV_SHIM), \
                mock.patch.object(install, "run", lambda cmd, **kw: (0, "", "")):
            self.assertEqual(install.python_exe().as_posix(), PYENV_SHIM)

    def test_a_too_old_python3_on_path_is_not_used(self):
        with mock.patch.object(install.sys, "executable", PYENV_EXE), \
                mock.patch.object(install, "which", lambda name: PYENV_SHIM), \
                mock.patch.object(install, "run", lambda cmd, **kw: (1, "", "")):
            self.assertEqual(install.python_exe().as_posix(), PYENV_EXE)

    def write_config(self, python):
        home = self.root / "desk"
        home.mkdir(parents=True, exist_ok=True)
        (home / "config.json").write_text(json.dumps({"python": python}), encoding="utf-8")

    def test_doctor_warns_when_the_recorded_interpreter_is_gone(self):
        self.write_config((self.root / "gone" / "python3").as_posix())
        rep = Quiet()
        install.interpreter_check(rep)
        self.assertEqual(rep.rows[0][0], install.WARN, rep.rows)
        self.assertIn("no longer exists", rep.rows[0][2])

    def test_doctor_warns_about_a_versioned_recording_from_an_older_install(self):
        link = self.stable_link()
        self.write_config(str(link.resolve()))
        rep = Quiet()
        install.interpreter_check(rep)
        self.assertEqual(rep.rows[0][0], install.WARN, rep.rows)
        self.assertIn("versioned folder", rep.rows[0][2])

    def test_doctor_passes_a_stable_recording(self):
        self.write_config(str(self.stable_link()))
        rep = Quiet()
        install.interpreter_check(rep)
        self.assertEqual(rep.rows[0][0], install.OK, rep.rows)


if __name__ == "__main__":
    unittest.main()
