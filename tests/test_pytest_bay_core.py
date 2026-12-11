"""pytest_bay forces coverage.py's C tracer core, never sysmon (review pass 2, MEDIUM-12).

On Python 3.14 and later coverage 7.9.1 and later default to the sysmon core, whose line callbacks
turn off after the first hit and are not re-armed by switch_context: a line test 1 ran is never
credited to test 2. Each test here runs pytest in a child process with COVERAGE_CORE=sysmon in its
environment, which asks for sysmon on any Python 3.12 or later, so the old plugin fails these tests
on 3.12+ (and on 3.14+ without the variable too). On 3.10 and 3.11 sys.monitoring does not exist,
coverage refuses sysmon itself, and these tests pass on old and new code alike.

Run:  python3 -m pytest tests/test_pytest_bay_core.py   (needs pytest and coverage.py)

@interacts  writes a two test project into pytest's tmp_path; spawns pytest child processes there;
            reads the deps-<worker>.json they write.
@deps       pytest, coverage.py (these tests skip without it), subprocess, json, os, sys, pathlib.
@complexity two child pytest runs on a two test project, each well under a second.
@alloc      one temp folder per test (pytest's tmp_path, cleaned by pytest's own retention).
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent.parent
ADAPTERS = HERE / "desk" / "bay" / "adapters"
RUN_TIMEOUT_S = 60
ASK_FOR_SYSMON = {"COVERAGE_CORE": "sysmon"}

# helper_mod is reached by name only, inside each test body, so neither the import walk nor the
# module globals nor an open() credit it: coverage is the only thing that can.
HELPER = "def f(n):\n    total = n * 2\n    return total\n"
TESTS = '''import importlib


def test_one():
    assert importlib.import_module("helper_mod").f(2) == 4


def test_two():
    assert importlib.import_module("helper_mod").f(3) == 6


def test_core_is_not_sysmon(request):
    rec = request.config.pluginmanager.get_plugin("pytest_bay_recorder")
    core = dict(rec.cov.sys_info()).get("core")
    assert core and "sysmon" not in core.lower(), core
'''


def make_project(tmp_path):
    root = tmp_path / "proj"
    (root / "tests").mkdir(parents=True)
    (root / "helper_mod.py").write_text(HELPER, encoding="utf-8")
    (root / "tests" / "test_core.py").write_text(TESTS, encoding="utf-8")
    return root


def run_pytest(root, *args, env_extra=None):
    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join([str(root), str(ADAPTERS)])
    env.pop("PYTEST_XDIST_WORKER", None)
    env.pop("DJINN_BAY_OUT", None)
    env.update(env_extra or {})
    return subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "pytest_bay", "-p", "no:cacheprovider",
                           "--bay-out", "out", *args],
                          cwd=root, env=env, capture_output=True, text=True, timeout=RUN_TIMEOUT_S)


def test_review_fix_the_coverage_core_in_use_is_not_sysmon(tmp_path):
    pytest.importorskip("coverage")
    root = make_project(tmp_path)
    r = run_pytest(root, "tests/test_core.py::test_core_is_not_sysmon", env_extra=ASK_FOR_SYSMON)
    assert r.returncode == 0, r.stdout + r.stderr


def test_review_fix_a_helper_both_tests_run_is_a_dep_of_the_second_one_too(tmp_path):
    pytest.importorskip("coverage")
    root = make_project(tmp_path)
    r = run_pytest(root, "tests/test_core.py::test_one", "tests/test_core.py::test_two", env_extra=ASK_FOR_SYSMON)
    assert r.returncode == 0, r.stdout + r.stderr
    deps = json.loads((root / "out" / "deps-main.json").read_text(encoding="utf-8"))
    assert "helper_mod.py" in deps["tests/test_core.py::test_one"]
    assert "helper_mod.py" in deps["tests/test_core.py::test_two"], "sysmon would credit helper_mod to test_one only"
