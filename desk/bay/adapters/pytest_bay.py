"""pytest_bay: record which repo files each test touched, for Test Bay's skip-if-unchanged rule.

Load it with `-p pytest_bay` (this folder on PYTHONPATH) and name a results folder with
`--bay-out DIR` (or env DJINN_BAY_OUT). Per test it records:

  1. the source files coverage.py saw run while the test ran (setup, call, teardown), and
  2. every file opened while the test ran (Python audit hook, event "open"),

plus the same two things for the test's module while it was collected (module level imports),
plus the files of every module the test module holds in its globals, plus every repo module its
file reaches through import statements, one hop after another (an import that was already cached
by an earlier test module runs no code, so coverage alone would credit a shared helper's module
level code to the first test file only: test_b reads CONFIG through app/rates.py, and
app/config.py must still be one of its deps),
plus every repo file named on the command line of a process the test started (audit events
subprocess.Popen, os.exec, os.posix_spawn, os.spawn, os.system): a script run as
`python3 hooks/x.py` is a dep of the test that ran it.
Only files under the repo root are kept (pytest's rootdir, or --bay-root), never the results
folder, never this plugin's own file, never __pycache__ or .pyc files.

Output, one file per worker: <out>/deps-<worker>.json, shape { test_id: [repo relative paths] },
paths sorted, "/" separated. test_id is the pytest node id. The worker is --bay-worker joined
with the xdist worker id (env PYTEST_XDIST_WORKER) as <bay-worker>-<xdist id> when both are set,
else whichever is set, else "main", so no two xdist workers of one shard write the same file.
Hashing is not done here: Test Bay's ledger hashes the files on the runner at the commit that
was tested.

Known misses: files a subprocess reads itself (only the files named on its command line are
kept), a module a subprocess loads by name (`python -m x`, `-p plugin` through PYTHONPATH), a
binary, database schema, environment. Those are the global inputs in bay.json.

Coverage core: the plugin forces coverage.py's C tracer (core "ctrace", falling back to "pytrace"
where the C tracer is not built). On Python 3.14 and later coverage 7.9.1 and later default to the
"sysmon" core, whose line callbacks turn themselves off after the first hit and are not re-armed by
switch_context, so a line test 1 ran would never be credited to test 2 (review pass 2, MEDIUM-12).
The core is set with `[run] core` (coverage 7.9 and later) after Coverage is built, which beats a
COVERAGE_CORE in the environment; on older coverage, which has no such setting, COVERAGE_CORE is set
to "ctrace" for the start call only and put back after. If the started core still reports sysmon,
the run stops with a UsageError instead of writing deps that miss files.

Model:  Claude Opus 5.5, 2026-11-28
Status: tested on Linux (tests/test_pytest_bay.py)

@interacts  starts one coverage.py collector for the session with the C tracer core (sets
            COVERAGE_CORE only during start on coverage before 7.9, then restores it); adds a process wide audit hook
            (audit hooks cannot be removed; it does nothing once the session ends); writes
            <out>/deps-<worker>.json at session end. Imports nothing from the repo under test.
@deps       pytest, coverage.py (on the runner; a plain UsageError names it when missing),
            Python 3.8+ standard library (ast, json, os, shlex, sys, pathlib).
@complexity per open call O(1) plus one path resolve; per process start O(W) over its W argv
            words; per test module after collection O(M * S) over the M repo modules its imports
            reach and their source sizes S, each module parsed once per session; at session end O(F * C) over F measured
            files and C coverage contexts per file (contexts_by_lineno), then O(T * D log D) to
            sort, T tests and D deps each (a few thousand tests, tens of deps each).
@alloc      one set of paths per test and per test module, and the import names of each repo
            module parsed, held until the file is written;
            coverage holds its line data in memory (no .coverage file is written).
"""
import ast
import json
import os
import shlex
import sys
from pathlib import Path

import pytest

CONFIG = {
    "out_env": "DJINN_BAY_OUT",
    "worker_env": "PYTEST_XDIST_WORKER",
    "default_worker": "main",
    "collect_prefix": "collect::",
    "skip_parts": {"__pycache__", ".pytest_cache", ".git"},
    "skip_suffixes": {".pyc", ".pyo"},
    "missing_coverage": ("pytest_bay needs coverage.py on the runner to record what each test ran. "
                         "Install it there (pip install coverage) and run again."),
    "missing_out": "pytest_bay needs a results folder: pass --bay-out DIR or set DJINN_BAY_OUT.",
    "spawn_events": {"subprocess.Popen", "os.exec", "os.posix_spawn", "os.spawn", "os.system"},
    "coverage_core": "ctrace",          # never sysmon: it stops crediting a line after its first hit
    "core_option": "run:core",          # coverage 7.9 and later
    "core_env": "COVERAGE_CORE",        # older coverage reads only this, when the collector starts
    "banned_core": "sysmon",            # matched case blind in the started tracer's name (SysMonitor)
    "sysmon_refused": ("pytest_bay: coverage.py started its sysmon core ({core}), which records a line for "
                       "the first test that runs it only. Install a coverage.py with the C tracer, or unset "
                       "what forces sysmon, and run again."),
}

PLUGIN_NAME = "pytest_bay_recorder"
SELF = Path(__file__).resolve()  # never a dep of a test, even when the repo under test is this one


def pytest_addoption(parser):
    group = parser.getgroup("bay", "Djinn Desk Test Bay")
    group.addoption("--bay-out", default=None, help="results folder for deps-<worker>.json")
    group.addoption("--bay-root", default=None, help="repo root; files outside it are not kept (default: rootdir)")
    group.addoption("--bay-worker", default=None, help="worker name in the output file name")


def worker_name(bay_worker, xdist_worker):
    """The name in deps-<name>.json: the --bay-worker shard id, joined with the xdist worker id when there is one.

    Test Bay always passes --bay-worker, so with pytest-xdist every worker and the controller used to
    write the same deps-<shard>.json, and the controller (which runs no test) wrote {} last (P1 MEDIUM-3).
    Each xdist worker now writes its own file; the controller's file holds nothing and adds nothing when
    the bay merges every deps-*.json of a shard.
    """
    if bay_worker and xdist_worker:
        return f"{bay_worker}-{xdist_worker}"
    return bay_worker or xdist_worker or CONFIG["default_worker"]


def pytest_configure(config):
    out = config.getoption("--bay-out") or os.environ.get(CONFIG["out_env"])
    if not out:
        raise pytest.UsageError(CONFIG["missing_out"])
    try:
        import coverage
    except ImportError as exc:
        raise pytest.UsageError(CONFIG["missing_coverage"]) from exc
    root = Path(config.getoption("--bay-root") or config.rootpath).resolve()
    worker = worker_name(config.getoption("--bay-worker"), os.environ.get(CONFIG["worker_env"]))
    recorder = Recorder(coverage, root, Path(out).resolve(), worker)
    config.pluginmanager.register(recorder, PLUGIN_NAME)
    recorder.start()


def force_core_option(cov):
    """Set `[run] core` to the C tracer on a built, not yet started Coverage. False when this
    coverage.py has no such setting (before 7.9), so the caller falls back to the environment."""
    try:
        cov.set_option(CONFIG["core_option"], CONFIG["coverage_core"])
    except Exception:  # coverage's ConfigError "No such option", or an older API shape
        return False
    return True


def start_with_core_env(cov):
    """Start cov with COVERAGE_CORE set to the C tracer, then put the variable back as it was, so the
    tests and the processes they start see the environment they were given."""
    key = CONFIG["core_env"]
    saved = os.environ.get(key)
    os.environ[key] = CONFIG["coverage_core"]
    try:
        cov.start()
    finally:
        if saved is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = saved


def core_in_use(cov):
    """The started tracer's class name (CTracer, PyTracer, SysMonitor), or None when this coverage.py
    does not say."""
    try:
        core = dict(cov.sys_info()).get("core")
        if core and core != "-none-":
            return str(core)
    except Exception:  # sys_info shape differs across versions; fall through to the collector
        pass
    collector = getattr(cov, "_collector", None)
    name = getattr(collector, "tracer_name", None)
    try:
        return str(name()) if callable(name) else None
    except Exception:  # an older collector without a tracer yet
        return None


class Recorder:
    """Holds the coverage collector, the open sets and the current context for one session."""

    def __init__(self, coverage_module, root, out, worker):
        self.root = root
        self.out = out
        self.worker = worker
        self.context = None          # the test id or collect context opens are filed under
        self.opened = {}             # context -> set of repo relative paths
        self.module_of = {}          # test id -> its module's collect context
        self.module_globals = {}     # collect context -> set of repo relative paths
        self.ran = []                # test ids in run order
        self.imports_of = {}         # module name -> names its import statements name (parsed once)
        self.active = False
        self.cov = coverage_module.Coverage(
            data_file=None, include=[str(root / "*")], omit=[str(out / "*"), str(SELF)], config_file=False)
        self.core_set_by_option = force_core_option(self.cov)
        self.core_name = None        # the started tracer's class name, set by start()

    # -- paths ---------------------------------------------------------------------------
    def rel(self, path):
        """Repo relative posix path for a file under the root, or None when it is not one we keep."""
        try:
            p = Path(os.fsdecode(path))
            p = (p if p.is_absolute() else Path.cwd() / p).resolve()
        except (OSError, ValueError, TypeError):
            return None
        if p == SELF or p.suffix in CONFIG["skip_suffixes"] or not p.is_file():
            return None
        if p == self.out or self.out in p.parents or self.root not in p.parents:
            return None
        rel = p.relative_to(self.root)
        if CONFIG["skip_parts"].intersection(rel.parts):
            return None
        return rel.as_posix()

    # -- audit hook ----------------------------------------------------------------------
    def on_audit(self, event, args):
        if not self.active or self.context is None or not args:
            return
        if event in CONFIG["spawn_events"]:
            try:
                for rel in self.spawned_files(event, args):
                    self.opened.setdefault(self.context, set()).add(rel)
            except Exception:  # an odd argv shape must never break the test that started the process
                pass
            return
        if event != "open":
            return
        target = args[0]
        if isinstance(target, int):  # an already open file descriptor, no path to keep
            return
        rel = self.rel(target)
        if rel is not None:
            self.opened.setdefault(self.context, set()).add(rel)

    def spawned_files(self, event, args):
        """Repo files named on the command line of a process being started (its program and argv words)."""
        exe, argv, cwd = None, None, None
        if event == "subprocess.Popen":
            exe, argv, cwd = args[0], args[1], args[2] if len(args) > 2 else None
        elif event in ("os.exec", "os.posix_spawn"):
            exe, argv = args[0], args[1] if len(args) > 1 else None
        elif event == "os.spawn":
            exe, argv = args[1] if len(args) > 1 else None, args[2] if len(args) > 2 else None
        elif event == "os.system":
            argv = args[0]
        if isinstance(argv, (str, bytes)):
            text = os.fsdecode(argv)
            try:
                words = shlex.split(text)
            except ValueError:
                words = text.split()
        elif argv is None:
            words = []
        else:
            words = [os.fsdecode(a) for a in argv if isinstance(a, (str, bytes, os.PathLike))]
        if isinstance(exe, (str, bytes, os.PathLike)):
            words.append(os.fsdecode(exe))
        base = Path(os.fsdecode(cwd)) if isinstance(cwd, (str, bytes, os.PathLike)) else Path.cwd()
        found = []
        for word in words:
            if not word or word.startswith("-"):
                continue
            p = Path(word)
            rel = self.rel(p if p.is_absolute() else base / p)
            if rel is not None:
                found.append(rel)
        return found

    def enter(self, context):
        self.context = context
        self.cov.switch_context(context)

    def leave(self):
        self.context = None
        self.cov.switch_context("")

    def start(self):
        sys.addaudithook(self.on_audit)
        if self.core_set_by_option:
            self.cov.start()
        else:
            start_with_core_env(self.cov)
        self.core_name = core_in_use(self.cov)
        if self.core_name and CONFIG["banned_core"] in self.core_name.lower():
            self.cov.stop()
            raise pytest.UsageError(CONFIG["sysmon_refused"].format(core=self.core_name))
        self.active = True

    # -- pytest hooks --------------------------------------------------------------------
    @pytest.hookimpl(hookwrapper=True)
    def pytest_make_collect_report(self, collector):
        if not isinstance(collector, pytest.Module):
            yield
            return
        ctx = CONFIG["collect_prefix"] + collector.nodeid
        self.enter(ctx)
        try:
            outcome = yield
        finally:
            self.leave()
        report = outcome.get_result()
        if report.passed:
            mod = getattr(collector, "_obj", None)
            self.module_globals[ctx] = self.globals_files(collector) | self.import_files(mod)

    def globals_files(self, module_collector):
        """Files of the modules a test module holds by name: `import x` and `from x import f`."""
        found = set()
        mod = getattr(module_collector, "_obj", None)
        for value in vars(mod).values() if mod is not None else ():
            target = value if isinstance(value, type(sys)) else sys.modules.get(getattr(value, "__module__", None) or "")
            path = getattr(target, "__file__", None)
            rel = self.rel(path) if path else None
            if rel is not None:
                found.add(rel)
        return found

    def imported_names(self, mod):
        """Module names a repo module's import statements name, each with its parent packages."""
        name = getattr(mod, "__name__", None)
        if name in self.imports_of:
            return self.imports_of[name]
        names = []
        try:
            tree = ast.parse(Path(mod.__file__).read_bytes())
        except (OSError, SyntaxError, ValueError, TypeError, AttributeError):
            tree = None
        package = (getattr(mod, "__package__", None) or "").split(".") if getattr(mod, "__package__", None) else []
        for node in ast.walk(tree) if tree is not None else ():
            bases = []
            if isinstance(node, ast.Import):
                bases = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                head = package[:len(package) - (node.level - 1)] if node.level else []
                base = ".".join([*head, *([node.module] if node.module else [])])
                if base:
                    bases = [base] + [f"{base}.{a.name}" for a in node.names]
            for base in bases:
                parts = base.split(".")
                names.extend(".".join(parts[:i]) for i in range(1, len(parts) + 1))
        self.imports_of[name] = names
        return names

    def import_files(self, mod):
        """Files of every repo module reachable from mod through import statements, one hop after another.

        Only modules under the repo root are walked, so the standard library and site-packages are never
        parsed. Runs outside any context, so the source reads here are not filed as opens.
        """
        found = set()
        seen = set()
        stack = [mod] if mod is not None else []
        while stack:
            current = stack.pop()
            name = getattr(current, "__name__", None)
            if name in seen:
                continue
            seen.add(name)
            path = getattr(current, "__file__", None)
            rel = self.rel(path) if path else None
            if rel is None:
                continue
            found.add(rel)
            for dep in self.imported_names(current):
                target = sys.modules.get(dep)
                if target is not None and dep not in seen:
                    stack.append(target)
        return found

    @pytest.hookimpl(hookwrapper=True)
    def pytest_runtest_protocol(self, item, nextitem):
        module = item.getparent(pytest.Module)
        if module is not None:
            self.module_of[item.nodeid] = CONFIG["collect_prefix"] + module.nodeid
        self.ran.append(item.nodeid)
        self.enter(item.nodeid)
        try:
            yield
        finally:
            self.leave()

    @pytest.hookimpl(trylast=True)
    def pytest_sessionfinish(self, session):
        self.active = False
        self.cov.stop()
        self.write(self.deps_map())

    # -- output --------------------------------------------------------------------------
    def coverage_by_context(self):
        """context -> set of repo relative paths coverage saw run in it."""
        data = self.cov.get_data()
        by_ctx = {}
        for measured in data.measured_files():
            rel = self.rel(measured)
            if rel is None:
                continue
            for contexts in (data.contexts_by_lineno(measured) or {}).values():
                for ctx in contexts:
                    if ctx:
                        by_ctx.setdefault(ctx, set()).add(rel)
        return by_ctx

    def deps_map(self):
        ran_code = self.coverage_by_context()
        deps = {}
        for test_id in self.ran:
            files = set()
            for ctx in (test_id, self.module_of.get(test_id)):
                if ctx is None:
                    continue
                files |= ran_code.get(ctx, set())
                files |= self.opened.get(ctx, set())
                files |= self.module_globals.get(ctx, set())
            deps[test_id] = sorted(files)
        return deps

    def write(self, deps):
        self.out.mkdir(parents=True, exist_ok=True)
        dest = self.out / f"deps-{self.worker}.json"
        tmp = dest.with_name(dest.name + ".tmp")
        tmp.write_text(json.dumps(deps, indent=1, sort_keys=True) + "\n", encoding="utf-8")
        os.replace(tmp, dest)
