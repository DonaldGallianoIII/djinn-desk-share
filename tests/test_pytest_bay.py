"""pytest_bay against a tiny fixture project: the deps map has exactly the files each test touched.

Fixture (tests/fixtures/bay/py): test_a imports mod_a and reads data.csv; test_b imports mod_b;
unused.py is imported by nothing. Each run copies the fixture to a temp folder and runs pytest on
it in a child process with the plugin loaded by `-p pytest_bay`.

Run:  python3 -m pytest tests/test_pytest_bay.py   (needs pytest and coverage.py)

@interacts  copies the fixture to a temp folder; spawns pytest child processes there; reads the
            deps-<worker>.json they write.
@deps       pytest, coverage.py (the plugin's own need; these tests skip without it), node (to build
            the bay shard command from desk/bay/cli.mjs), subprocess,
            shutil, json, pathlib.
@complexity about a dozen child pytest runs on tiny projects, each well under a second, plus one node
            child that builds the bay shard command.
@alloc      one temp folder per test (pytest's tmp_path, cleaned by pytest's own retention).
"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent.parent
ADAPTERS = HERE / "desk" / "bay" / "adapters"
FIXTURE = HERE / "tests" / "fixtures" / "bay" / "py"
RUN_TIMEOUT_S = 60
TEST_A = "tests/test_a.py::test_a"
TEST_B = "tests/test_b.py::test_b"


def project(tmp_path):
    root = tmp_path / "proj"
    shutil.copytree(FIXTURE, root)
    return root


def run_pytest(root, *args, extra_path=()):
    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join([*map(str, extra_path), str(ADAPTERS)])
    env.pop("PYTEST_XDIST_WORKER", None)
    env.pop("DJINN_BAY_OUT", None)
    return subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "pytest_bay", "-p", "no:cacheprovider", *args],
                          cwd=root, env=env, capture_output=True, text=True, timeout=RUN_TIMEOUT_S)


def read_deps(path):
    return json.loads(path.read_text(encoding="utf-8"))


def test_deps_map_has_exactly_the_touched_files(tmp_path):
    pytest.importorskip("coverage")
    root = project(tmp_path)
    r = run_pytest(root, "--bay-out", "out")
    assert r.returncode == 0, r.stdout + r.stderr
    deps = read_deps(root / "out" / "deps-main.json")
    assert deps == {
        TEST_A: ["data.csv", "mod_a.py", "tests/test_a.py"],
        TEST_B: ["mod_b.py", "tests/test_b.py"],
    }


def test_worker_name_and_env_out_folder(tmp_path):
    pytest.importorskip("coverage")
    root = project(tmp_path)
    out = tmp_path / "results"
    r = run_pytest(root, f"--bay-out={out}", "--bay-worker", "gw3", "tests/test_b.py")
    assert r.returncode == 0, r.stdout + r.stderr
    assert read_deps(out / "deps-gw3.json") == {TEST_B: ["mod_b.py", "tests/test_b.py"]}


def test_a_failing_test_still_records_its_deps(tmp_path):
    pytest.importorskip("coverage")
    root = project(tmp_path)
    (root / "data.csv").write_text("n,doubled\n2,5\n", encoding="utf-8")
    r = run_pytest(root, "--bay-out", "out")
    assert r.returncode != 0
    deps = read_deps(root / "out" / "deps-main.json")
    assert deps[TEST_A] == ["data.csv", "mod_a.py", "tests/test_a.py"]


def test_missing_coverage_says_so_plainly(tmp_path):
    root = project(tmp_path)
    blocker = tmp_path / "no-coverage" / "coverage"
    blocker.mkdir(parents=True)
    (blocker / "__init__.py").write_text("raise ImportError('coverage blocked for this test')\n", encoding="utf-8")
    r = run_pytest(root, "--bay-out", "out", extra_path=[blocker.parent])
    assert r.returncode != 0
    assert "needs coverage.py on the runner" in r.stderr + r.stdout
    assert not (root / "out").exists()


def test_missing_out_folder_says_so(tmp_path):
    root = project(tmp_path)
    r = run_pytest(root)
    assert r.returncode != 0
    assert "--bay-out" in r.stderr + r.stdout


def bay_shard_command(test_args, shard_id):
    """The shell command `djinn-desk bay run` builds for one pytest shard (cli.mjs pytestCommand)."""
    js = ("import(process.argv[1]).then((m) => process.stdout.write("
          "m.pytestCommand(process.argv[2], JSON.parse(process.argv[3]), process.argv[4])))")
    cli = (HERE / "desk" / "bay" / "cli.mjs").as_uri()
    group_command = f"{sys.executable} -m pytest -q -p no:cacheprovider {{tests}}"
    r = subprocess.run(["node", "-e", js, cli, group_command, json.dumps(test_args), shard_id],
                       capture_output=True, text=True, timeout=RUN_TIMEOUT_S)
    assert r.returncode == 0, r.stderr
    return r.stdout


def test_bay_shard_command_keeps_ids_repo_relative_with_results_outside_the_repo(tmp_path):
    """Dogfood 2026-11-28: the shard command passed `--bay-out DIR`; pytest read DIR as a path argument
    while picking its rootdir, so ids and deps came back as checkouts/<target>/tests/... and every
    selected file was recorded as "no result came back". The fixture's pytest.ini pins the rootdir and
    hid it, so this copy leaves the ini out, like djinn-desk itself (`python -m pytest` puts the root on
    sys.path in its place)."""
    pytest.importorskip("coverage")
    root = tmp_path / "proj"
    shutil.copytree(FIXTURE, root, ignore=shutil.ignore_patterns("pytest.ini"))
    results = tmp_path / "work" / "out" / "tip--py--1"
    results.mkdir(parents=True)
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ADAPTERS)
    env["BAY_RESULTS"] = str(results)
    env.pop("DJINN_BAY_OUT", None)
    cmd = bay_shard_command(["tests/test_a.py", "tests/test_b.py"], "tip--py--1")
    r = subprocess.run(["sh", "-c", cmd], cwd=root, env=env, capture_output=True, text=True, timeout=RUN_TIMEOUT_S)
    assert r.returncode == 0, r.stdout + r.stderr
    deps = read_deps(results / "deps-tip--py--1.json")
    assert deps == {
        TEST_A: ["data.csv", "mod_a.py", "tests/test_a.py"],
        TEST_B: ["mod_b.py", "tests/test_b.py"],
    }
    assert 'classname="tests.test_a"' in (results / "junit-tip--py--1.xml").read_text(encoding="utf-8")


def write(root, rel, text):
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_a_shared_helper_chain_is_a_dep_of_every_test_file_that_imports_it(tmp_path):
    """Review fix: app/config.py runs once, while test_c imports it; test_d reaches it only through app/rates.py."""
    pytest.importorskip("coverage")
    root = project(tmp_path)
    write(root, "app/__init__.py", "")
    write(root, "app/config.py", "CONFIG = {'tax': 2}\n")
    write(root, "app/rates.py", "from app.config import CONFIG\n\n\ndef tax(x):\n    return x * CONFIG['tax']\n")
    write(root, "tests/test_c.py", "from app.rates import tax\n\n\ndef test_c():\n    assert tax(1) == 2\n")
    write(root, "tests/test_d.py", "from app.rates import tax\n\n\ndef test_d():\n    assert tax(2) == 4\n")
    r = run_pytest(root, "--bay-out", "out", "tests/test_c.py", "tests/test_d.py")
    assert r.returncode == 0, r.stdout + r.stderr
    deps = read_deps(root / "out" / "deps-main.json")
    for test_id in ("tests/test_c.py::test_c", "tests/test_d.py::test_d"):
        assert "app/config.py" in deps[test_id], (test_id, deps[test_id])
        assert "app/rates.py" in deps[test_id], (test_id, deps[test_id])


def test_a_script_a_test_starts_is_one_of_its_deps(tmp_path):
    """Review fix: a file run in a child process is named on its command line, so it is kept."""
    pytest.importorskip("coverage")
    root = project(tmp_path)
    write(root, "scripts/tool.py", "print('ok')\n")
    write(root, "tests/test_e.py", "import subprocess\nimport sys\n\n\ndef test_e():\n"
          "    out = subprocess.run([sys.executable, 'scripts/tool.py'], capture_output=True, text=True, check=True)\n"
          "    assert out.stdout.strip() == 'ok'\n")
    r = run_pytest(root, "--bay-out", "out", "tests/test_e.py")
    assert r.returncode == 0, r.stdout + r.stderr
    deps = read_deps(root / "out" / "deps-main.json")
    assert "scripts/tool.py" in deps["tests/test_e.py::test_e"], deps


def test_p1_medium_3_each_xdist_worker_writes_its_own_deps_file_and_the_controller_overwrites_none(tmp_path):
    """P1 MEDIUM-3: the bay always passes --bay-worker=<shard>, which used to win over PYTEST_XDIST_WORKER, so
    every xdist worker and the controller wrote one deps-<shard>.json and the controller's {} came last.
    Here each worker is a child pytest with the env xdist sets, and the controller is one that runs no test."""
    pytest.importorskip("coverage")
    root = project(tmp_path)
    out = tmp_path / "results"
    shard = "tip--py--1"

    def run_as(xdist_worker, *args):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(ADAPTERS)
        env.pop("DJINN_BAY_OUT", None)
        env.pop("PYTEST_XDIST_WORKER", None)
        if xdist_worker:
            env["PYTEST_XDIST_WORKER"] = xdist_worker
        return subprocess.run([sys.executable, "-m", "pytest", "-q", "-p", "pytest_bay", "-p", "no:cacheprovider",
                               f"--bay-out={out}", f"--bay-worker={shard}", *args],
                              cwd=root, env=env, capture_output=True, text=True, timeout=RUN_TIMEOUT_S)

    for worker, test_file in (("gw0", "tests/test_a.py"), ("gw1", "tests/test_b.py")):
        r = run_as(worker, test_file)
        assert r.returncode == 0, r.stdout + r.stderr
    controller = run_as(None, "-k", "no_test_has_this_name")
    assert controller.returncode == 5, controller.stdout + controller.stderr  # 5: no test ran
    assert read_deps(out / f"deps-{shard}-gw0.json") == {TEST_A: ["data.csv", "mod_a.py", "tests/test_a.py"]}
    assert read_deps(out / f"deps-{shard}-gw1.json") == {TEST_B: ["mod_b.py", "tests/test_b.py"]}
    merged = {}
    for f in sorted(out.glob("deps-*.json")):  # what the bay's readShard does
        merged.update(read_deps(f))
    assert set(merged) == {TEST_A, TEST_B}, merged
