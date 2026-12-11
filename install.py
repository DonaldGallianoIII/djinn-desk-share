#!/usr/bin/env python3
"""Djinn Desk installer, doctor and uninstaller. One file, standard library, Windows, Mac and Linux.

Model:  Claude Opus 5.5, 2026-11-21
Status: tested on Linux (Docker, clean Ubuntu 24.04) and WSL (temp HOME); Mac and native Windows untested

  python3 install.py [--yes] [--git-guard] [--team-folder DIR]   install for this user, then run the doctor
  python3 install.py doctor [--live]         prove each piece works; --live also asks Claude one question
  python3 install.py uninstall [--dry-run] [--purge]
  python3 install.py stamp-plugin            after changing desk/: restamp the plugin version (content digest)
  djinn-desk doctor | uninstall | open | stop | status   (the same, once installed)

Nothing is installed system-wide and nothing needs admin rights. Every change is written
to a manifest first (DESK_HOME/manifest.json) and uninstall reverses exactly that list.
The repo you ran this from is the install. To update: `git pull` (or unzip over the same folder),
then run the installer again. It refreshes Claude Code's copy of the desk plugin when that copy no
longer matches this repo (the copy is keyed by the version in desk/.claude-plugin/plugin.json, which
carries a digest of the plugin's files; `python3 install.py stamp-plugin` restamps it after a change).
`djinn-desk doctor` changes nothing; it says when the copy is stale.

@interacts  reads and writes CLAUDE_DIR/settings.json and CLAUDE_DIR/CLAUDE.md (backed up
            first), DESK_HOME (config, manifest, backups, mailbox, state), the user's bin
            folder (wrapper scripts), and on Windows the user PATH in HKCU\\Environment.
            Runs git, node, claude (plugin marketplace add, plugin install, plugin list
            --json, and plugin marketplace update plus plugin update when the installed
            desk plugin copy is stale) and this repo's own scripts in child processes.
            Reads Claude Code's plugin records (claude plugin list --json, else
            installed_plugins.json under the plugins root) and the installed copy's files.
            stamp-plugin rewrites the version in desk/.claude-plugin/plugin.json.
            Install rewrites, in place, every settings.json hook entry (any event) whose
            command runs one of our guard scripts from another root, and the
            djinn-desk marketplace path; it never removes a hook entry. When this
            interpreter sits in a versioned folder it runs the python3 on PATH once to
            check its version. Install asks on stdin for the team folder (a terminal
            only, not with --yes); doctor writes and removes one probe
            file in that folder when it is set. Doctor also runs the lane test hook
            (guard-lane-tests.py) on planted cases in a temp folder, and loads
            templates/bay.json plus the current repo's .djinn/bay.json, when there is
            one, through desk/bay/config.mjs in a node child process, and lists the
            current repo's linked worktrees (git worktree list) to check each carries
            a lane marker (djinn-lane in its git folder, or .djinn/lane).
@deps       Python 3.10+ standard library; winreg on Windows only.
@complexity O(1) file edits; finding the interpreter to record runs at most one python3
            child; the doctor runs about 20 checks, each a few child processes, plus
            one git call per linked worktree W of the current repo (tens at most).
            The plugin copy check reads F files twice (repo and copy) per install record R:
            F is the desk plugin's shipped files (about 40), R is one per scope (2 or 3).
            The hook rewire and the doctor's hook check walk H hook commands in settings.json
            once each, H is the user's hooks (tens at most).
@alloc      the settings document and the manifest, both small; the plugin check holds one
            file's bytes at a time.
"""
import argparse
import datetime
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
IS_WIN = os.name == "nt"
IS_MAC = sys.platform == "darwin"
CONFIG = {
    "min_python": (3, 10),
    "min_node": (18, 17),
    "marketplace": "djinn-desk",
    "plugins": ("djinn-desk", "djinn"),
    "block_start": "<!-- djinn-desk:start (managed by Djinn Desk; uninstall removes this block) -->",
    "block_end": "<!-- djinn-desk:end -->",
    "child_timeout_s": 120,
    "server_wait_s": 8,
    "lane_env": "DJINN_LANE",                 # the env var guard-lane-tests.py reads to know it is in a lane
    "lane_marker_git": "djinn-lane",          # the lane marker in a worktree's git folder (djinn-desk bay mark-lane)
    "bay_config": (".djinn", "bay.json"),     # a repo's Test Bay config, checked by doctor when present
    "bay_template": ("templates", "bay.json"),
    "plugin_dir": "desk",                     # the desk plugin's folder in this repo (marketplace source ./desk)
    "plugin_manifest": ".claude-plugin/plugin.json",
    "plugin_hooks": "hooks/hooks.json",       # decides which hooks Claude Code runs; listed first when stale
    "plugin_skip": ("node_modules", "__pycache__"),
    "plugin_digest_len": 12,                  # hex chars of the content digest stamped into the plugin version
    "stale_list_max": 5,                      # differing files named in one doctor row
    "guard_scripts": ("guard-destructive.py", "guard-deleting-code.py", "guard-lane-tests.py", "guard-git-history.py"),
    "guard_required": ("guard-destructive.py", "guard-deleting-code.py", "guard-lane-tests.py"),
    "guard_dir": ("claude", "hooks"),         # where the guard scripts live under a Djinn Desk root
    "python_on_path": "python" if IS_WIN else "python3",
    "versioned_dir": r"\d+\.\d+\.\d+",       # a folder named by a full x.y.z version: an upgrade deletes it
}
OK, FAIL, WARN, SKIP = "PASS", "FAIL", "WARN", "SKIPPED"


# ---------------------------------------------------------------- paths

def desk_home():
    return Path(os.environ.get("DJINN_DESK_HOME") or Path.home() / ".djinn-desk")


def claude_dir():
    return Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")


def bin_dir():
    if IS_WIN:
        return Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "djinn-desk" / "bin"
    return Path.home() / ".local" / "bin"


def is_versioned(path):
    """True when a folder above the interpreter is named by a full x.y.z version (Homebrew Cellar, pyenv
    versions, uv's cpython-3.12.1-*): such a folder goes away on upgrade."""
    return any(re.search(CONFIG["versioned_dir"], part) for part in Path(path).parent.parts)


def python_exe():
    """The interpreter path written into hook commands, both wrappers and config.json.

    Not Path(sys.executable).resolve(): resolving follows /opt/homebrew/bin/python3.12 into the Cellar
    folder of one patch release, which `brew upgrade` cleanup deletes (pyenv and uv behave alike). Then the
    guards fail with exit 127, a non-blocking error, so they are silently off, and the wrappers cannot start.
    So: sys.executable as given, unresolved, which is usually a symlink the package manager keeps pointing
    at the current release (/opt/homebrew/bin/python3.12, /usr/bin/python3, ~/.local/bin/python3.12). Only
    when that path itself sits in a versioned folder (pyenv runs the versioned binary directly) use the
    python3 found on PATH (a shim such as ~/.pyenv/shims/python3), if it is new enough. A pyenv shim picks
    its version per folder, so it is the second choice, not the first. Always an absolute path, because
    hooks may run with a shorter PATH than this shell.
    """
    here = Path(os.path.abspath(sys.executable))
    if not is_versioned(here):
        return here
    found = which(CONFIG["python_on_path"])
    if found and not is_versioned(found):
        check = f"import sys; sys.exit(0 if sys.version_info[:2] >= {tuple(CONFIG['min_python'])} else 1)"
        if run([found, "-c", check])[0] == 0:
            return Path(os.path.abspath(found))
    return here


def run(cmd, timeout=None, env=None, input_text=None, cwd=None):
    """Run a child process. Returns (exit code, stdout, stderr); never raises for a missing binary."""
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout or CONFIG["child_timeout_s"],
                           env=env, input=input_text, cwd=cwd, encoding="utf-8", errors="replace")
        return r.returncode, r.stdout, r.stderr
    except FileNotFoundError:
        return 127, "", f"{cmd[0]}: not found"
    except subprocess.TimeoutExpired:
        return 124, "", f"{cmd[0]}: timed out"


def version_of(cmd):
    code, out, err = run([*cmd, "--version"])
    if code != 0:
        return None
    m = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", out + err)
    return tuple(int(x) for x in m.groups() if x is not None) if m else None


def which(name):
    return shutil.which(name)


# ---------------------------------------------------------------- desk plugin copy

def plugins_root():
    """Where Claude Code keeps installed_plugins.json and the plugin cache."""
    return Path(os.environ.get("CLAUDE_CODE_PLUGIN_CACHE_DIR") or claude_dir() / "plugins")


def desk_plugin_key():
    return f"{CONFIG['plugins'][0]}@{CONFIG['marketplace']}"


def desk_plugin_files(folder):
    """The files a copy of the desk plugin must match: package.json plus every file under the folders its
    `files` list names (the plugin's own shipping list). Sorted relative posix paths."""
    folder = Path(folder)
    try:
        listed = json.loads((folder / "package.json").read_text(encoding="utf-8")).get("files", [])
    except (OSError, ValueError, AttributeError):
        listed = []
    out = {"package.json"} if (folder / "package.json").is_file() else set()
    for top in listed:
        base = folder / top
        if base.is_file():
            out.add(Path(top).as_posix())
        for p in (base.rglob("*") if base.is_dir() else ()):
            rel = p.relative_to(folder)
            if p.is_file() and not any(part in CONFIG["plugin_skip"] for part in rel.parts):
                out.add(rel.as_posix())
    return sorted(out)


def desk_plugin_digest(folder):
    """A digest of the plugin's files, the version field left out of plugin.json so the stamp is not circular.
    Line endings are folded to LF so a Windows checkout digests the same."""
    h = hashlib.sha256()
    for rel in desk_plugin_files(folder):
        data = (Path(folder) / rel).read_bytes().replace(b"\r\n", b"\n")
        if rel == CONFIG["plugin_manifest"]:
            m = json.loads(data)
            m.pop("version", None)
            data = json.dumps(m, sort_keys=True).encode("utf-8")
        h.update(rel.encode("utf-8") + b"\0" + data + b"\0")
    return h.hexdigest()[:CONFIG["plugin_digest_len"]]


def stamped_version(folder):
    """The version plugin.json should carry: its release number, then + and the content digest. Claude Code
    keeps a cached plugin copy until this string changes, so every content change must change it."""
    m = json.loads((Path(folder) / CONFIG["plugin_manifest"]).read_text(encoding="utf-8"))
    return f"{str(m.get('version', '0.0.0')).split('+')[0]}+{desk_plugin_digest(folder)}"


def stamp_plugin(args=None, folder=None):
    """Write stamped_version into plugin.json, keeping the file's layout. Run after changing the desk plugin."""
    folder = Path(folder or ROOT / CONFIG["plugin_dir"])
    path = folder / CONFIG["plugin_manifest"]
    want = stamped_version(folder)
    text = path.read_text(encoding="utf-8")
    new = re.sub(r'("version"\s*:\s*)"[^"]*"', lambda m: f'{m.group(1)}"{want}"', text, count=1)
    if new != text:
        path.write_text(new, encoding="utf-8")
    print(f"{path}: version {want}")
    return 0


def desk_plugin_records():
    """Claude Code's install records for the desk plugin, from `claude plugin list --json`, else from
    installed_plugins.json. None when neither can be read."""
    key = desk_plugin_key()
    if which("claude"):
        code, out, _ = run(["claude", "plugin", "list", "--json"])
        try:
            data = json.loads(out) if code == 0 else None
        except ValueError:
            data = None
        if isinstance(data, dict):
            data = data.get("plugins")
        if isinstance(data, list):
            return [r for r in data if isinstance(r, dict) and r.get("id") == key]
    try:
        data = json.loads((plugins_root() / "installed_plugins.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    table = data.get("plugins", data) if isinstance(data, dict) else {}
    recs = table.get(key, []) if isinstance(table, dict) else []
    return [r for r in recs if isinstance(r, dict)]


def same_bytes(a, b):
    try:
        return Path(a).read_bytes() == Path(b).read_bytes()
    except OSError:
        return False


def desk_plugin_problems(records):
    """One line per install record that does not run this repo's plugin. Empty means every record matches.

    A record that loads in place (readFromFolder) must name this repo's desk folder. A record with a cached
    copy (installPath) must hold the same bytes as the repo for every shipped file, hooks.json first.
    """
    want = (ROOT / CONFIG["plugin_dir"]).resolve()
    files = desk_plugin_files(want)
    problems, seen = [], set()
    for r in records:
        place = r.get("readFromFolder")
        if place:
            if Path(place).resolve() != want:
                problems.append(f"loads in place from {place}, not {want}")
            continue
        copy = r.get("installPath")
        if not copy or copy in seen:
            continue
        seen.add(copy)
        diff = sorted((rel for rel in files if not same_bytes(want / rel, Path(copy) / rel)),
                      key=lambda rel: rel != CONFIG["plugin_hooks"])
        if diff:
            shown = diff[:CONFIG["stale_list_max"]]
            more = f" and {len(diff) - len(shown)} more" if len(diff) > len(shown) else ""
            problems.append(f"copy at {copy} (version {r.get('version', '?')}) differs from the repo in "
                            f"{', '.join(shown)}{more}")
    return problems


def refresh_desk_plugin():
    """Bring Claude Code's desk plugin copy up to this repo: when a record is stale, refresh the marketplace
    and run `claude plugin update` for that record's scope (from its project folder for a project scope).
    Returns (status, message). Claude Code loads the new copy at its next start."""
    if not which("claude"):
        return WARN, "claude not found: the desk plugin copy was not checked"
    records = desk_plugin_records()
    if not records or not desk_plugin_problems(records):
        return OK, "desk plugin copy matches this repo"
    run(["claude", "plugin", "marketplace", "update", CONFIG["marketplace"]])
    for r in records:
        if desk_plugin_problems([r]):
            project = r.get("projectPath")
            cwd = project if project and Path(project).is_dir() else None
            run(["claude", "plugin", "update", desk_plugin_key(), "--scope", r.get("scope") or "user"], cwd=cwd)
    left = desk_plugin_problems(desk_plugin_records() or [])
    if left:
        return FAIL, "desk plugin copy still stale after claude plugin update: " + "; ".join(left)
    return OK, "desk plugin copy updated to this repo (restart Claude Code to load it)"


# ---------------------------------------------------------------- manifest

class Manifest:
    """Every change install makes, in order. Uninstall walks it backwards."""

    def __init__(self):
        self.path = desk_home() / "manifest.json"
        try:
            self.data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.data = {"version": 1, "root": str(ROOT), "changes": []}

    def add(self, kind, **detail):
        if not any(c["kind"] == kind and all(c.get(k) == v for k, v in detail.items()) for c in self.data["changes"]):
            self.data["changes"].append({"kind": kind, **detail})
        self.save()

    def rewire(self, kind, old, new, **detail):
        """A recorded command was rewritten in place: point its records at the new one, or record the new one,
        so uninstall still finds and removes it. Identical records collapse to one."""
        hit = False
        for c in self.data["changes"]:
            if c["kind"] == kind and c.get("command") == old:
                c["command"] = new
                hit = True
        if not hit:
            self.data["changes"].append({"kind": kind, **detail, "command": new})
        kept = []
        for c in self.data["changes"]:
            if c not in kept:
                kept.append(c)
        self.data["changes"] = kept
        self.save()

    def save(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(self.data, indent=1), encoding="utf-8")


def ensure_dir(man, d):
    """Make d and any missing parents, recording each one made so uninstall can remove it if empty."""
    missing = []
    p = Path(d)
    while not p.exists():
        missing.append(p)
        p = p.parent
    for m in reversed(missing):
        m.mkdir()
        man.add("dir", path=str(m))


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


# ---------------------------------------------------------------- install steps

def preflight():
    """Every gap at once. Returns (fatal problems, warnings)."""
    fatal, warn = [], []
    if sys.version_info[:2] < CONFIG["min_python"]:
        fatal.append(f"Python {'.'.join(map(str, CONFIG['min_python']))}+ needed, this is {platform.python_version()}")
    if not which("git"):
        fatal.append("git not found. Install it first" + (" (Git for Windows: winget install Git.Git)" if IS_WIN else ""))
    nv = version_of(["node"]) if which("node") else None
    if not nv or nv[:2] < CONFIG["min_node"]:
        fatal.append(f"Node {'.'.join(map(str, CONFIG['min_node']))}+ needed (found {'.'.join(map(str, nv)) if nv else 'none'}). "
                     + ("winget install OpenJS.NodeJS.LTS" if IS_WIN else "brew install node" if IS_MAC else "use your package manager or nodejs.org"))
    if not which("claude"):
        warn.append("Claude Code not found on PATH. Install it, then run `djinn-desk doctor` again. Plugins will be registered in settings meanwhile.")
    if IS_WIN and not (which("bash") or Path(r"C:\Program Files\Git\bin\bash.exe").exists()):
        warn.append("Git Bash not found. Claude Code on native Windows needs Git for Windows.")
    if not IS_WIN and not which("tmux"):
        warn.append("tmux not found (optional: only for attaching to sessions started in tmux).")
    return fatal, warn


def mailbox_command():
    """The name the mailbox command gets, and the script behind it."""
    full_tc = not IS_WIN and not IS_MAC
    script = ROOT / "vendor" / "tc" / "tc" if full_tc else ROOT / "mail" / "deskmail.py"
    other = which("tc")
    name = "tc" if not other or Path(other).resolve().parent == bin_dir().resolve() else "tconn"
    return name, script, full_tc


def guard_command(script):
    """The hook command that runs one of our guard scripts from this repo."""
    return f'"{python_exe().as_posix()}" "{ROOT.joinpath(*CONFIG["guard_dir"], script).as_posix()}"'


def hook_entries(git_guard):
    cmd = guard_command
    entries = [("Bash", cmd("guard-destructive.py")), ("Write|Edit|MultiEdit|NotebookEdit", cmd("guard-deleting-code.py")),
               ("Bash|Write|Edit|MultiEdit|NotebookEdit", cmd("guard-lane-tests.py"))]
    if git_guard:
        entries.append(("Bash", cmd("guard-git-history.py")))
    return entries


def guard_in_command(command):
    """(script, root, quoted paths) when a hook command runs one of our guard scripts, else None.

    Ours means a quoted path ending in /claude/hooks/<guard script>, the shape install writes. A user's own
    ~/.claude/hooks/guard-destructive.py does not match: its folder is .claude, not claude.
    """
    if not isinstance(command, str):
        return None
    paths = re.findall(r'"([^"]+)"', command)
    for part in paths:
        norm = part.replace("\\", "/")
        for script in CONFIG["guard_scripts"]:
            tail = "/" + "/".join((*CONFIG["guard_dir"], script))
            if norm.endswith(tail):
                return script, norm[: -len(tail)], paths
    return None


def all_hook_commands(s):
    """Every (event, entry, hook) in a settings document, all events, skipping malformed parts."""
    events = s.get("hooks") if isinstance(s.get("hooks"), dict) else {}
    for event, entries in events.items():
        for e in entries if isinstance(entries, list) else []:
            for h in e.get("hooks", []) if isinstance(e, dict) else []:
                if isinstance(h, dict):
                    yield event, e, h


def rewire_guard_hooks(man, s):
    """Rewrite in place every hook entry that runs one of our guard scripts with any other command, so an
    install from a new folder leaves no entry pointing at the old one (a missing script exits 2, which blocks
    every tool call). Only entries that are ours are touched: recorded in the manifest, or whose script is
    gone, or whose root holds an install.py. Nothing is removed. Returns the (old, new) commands rewritten."""
    recorded = {c.get("command") for c in man.data["changes"] if c["kind"] == "hook"}
    rewired = []
    for _, entry, h in all_hook_commands(s):
        found = guard_in_command(h.get("command"))
        if not found:
            continue
        script, root, paths = found
        old, want = h["command"], guard_command(script)
        gone = not Path(root).joinpath(*CONFIG["guard_dir"], script).exists()
        ours = old in recorded or gone or Path(root, "install.py").is_file()
        if old == want or not ours:
            continue
        h["command"] = want
        man.rewire("hook", old, want, matcher=entry.get("matcher", ""))
        rewired.append((old, want))
    return rewired


def merge_settings(man, git_guard):
    path = claude_dir() / "settings.json"
    ensure_dir(man, path.parent)
    if not path.exists():
        man.add("created_settings", path=str(path))
    s = read_json(path)
    rewired = rewire_guard_hooks(man, s)
    pre = s.setdefault("hooks", {}).setdefault("PreToolUse", [])
    for matcher, command in hook_entries(git_guard):
        if not any(h.get("command") == command for e in pre for h in e.get("hooks", [])):
            pre.append({"matcher": matcher, "hooks": [{"type": "command", "command": command}]})
            man.add("hook", matcher=matcher, command=command)
    if "sandbox" not in s:
        s["sandbox"] = {"enabled": True}
        man.add("setting", key="sandbox")
    mk = s.setdefault("extraKnownMarketplaces", {})
    if CONFIG["marketplace"] not in mk:
        mk[CONFIG["marketplace"]] = {"source": {"source": "directory", "path": ROOT.as_posix()}}
        man.add("marketplace_key", name=CONFIG["marketplace"])
    else:
        src = mk[CONFIG["marketplace"]].get("source") if isinstance(mk[CONFIG["marketplace"]], dict) else None
        if isinstance(src, dict) and src.get("source") == "directory" and src.get("path") != ROOT.as_posix():
            src["path"] = ROOT.as_posix()  # an install from a new folder: the marketplace follows it
    en = s.setdefault("enabledPlugins", {})
    for p in CONFIG["plugins"]:
        key = f"{p}@{CONFIG['marketplace']}"
        if key not in en:
            en[key] = True
            man.add("plugin_key", key=key)
    write_json(path, s)
    return rewired


def register_plugins(man):
    """Use the claude CLI when present, so the marketplace is really known and the plugins installed."""
    if not which("claude"):
        return "claude not found: plugins are registered in settings only"
    code, out, err = run(["claude", "plugin", "marketplace", "add", ROOT.as_posix()])
    if code == 0 or "already" in (out + err).lower():
        man.add("cli_marketplace", name=CONFIG["marketplace"])
    else:
        return f"claude plugin marketplace add failed: {(err or out).strip()[:300]}"
    for p in CONFIG["plugins"]:
        code, out, err = run(["claude", "plugin", "install", f"{p}@{CONFIG['marketplace']}"])
        if code == 0 or "already" in (out + err).lower():
            man.add("cli_plugin", key=f"{p}@{CONFIG['marketplace']}")
        else:
            return f"claude plugin install {p} failed: {(err or out).strip()[:300]}"
    return "plugins installed with the claude CLI"


def write_claude_md(man, tc_name):
    path = claude_dir() / "CLAUDE.md"
    text = path.read_text(encoding="utf-8") if path.exists() else ""
    if CONFIG["block_start"] in text:
        text = strip_block(text)
    block = "\n".join([
        CONFIG["block_start"],
        f"@{(ROOT / 'conventions' / 'CLAUDE.md').as_posix()}",
        f"@{(ROOT / 'claude' / 'CLAUDE.template.md').as_posix()}",
        "",
        f"On this machine the mailbox command is `{tc_name}`. Where the imported text says `tc`, run `{tc_name}`.",
        CONFIG["block_end"],
    ])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text((text.rstrip() + "\n\n" if text.strip() else "") + block + "\n", encoding="utf-8")
    man.add("claude_md_block", path=str(path))


def strip_block(text):
    pat = re.compile(re.escape(CONFIG["block_start"]) + r".*?" + re.escape(CONFIG["block_end"]) + r"\n?", re.S)
    return pat.sub("", text).rstrip() + ("\n" if text.strip() else "")


def write_wrappers(man, tc_name, tc_script):
    d = bin_dir()
    ensure_dir(man, d)
    py, node_bin = python_exe(), ROOT / "desk" / "bin" / "djinn-desk.mjs"
    mail_root = desk_home() / "mailbox"
    if IS_WIN:
        files = {
            "djinn-desk.cmd": f'@echo off\r\nset "A=%~1"\r\nif /i "%A%"=="doctor" goto py\r\nif /i "%A%"=="uninstall" goto py\r\n'
                              f'node "{node_bin}" %*\r\nexit /b %ERRORLEVEL%\r\n:py\r\n"{py}" "{ROOT / "install.py"}" %*\r\n',
            f"{tc_name}.cmd": f'@echo off\r\nif not defined DESK_MAIL_ROOT set "DESK_MAIL_ROOT={mail_root}"\r\n"{py}" "{tc_script}" %*\r\n',
        }
    else:
        files = {
            "djinn-desk": "#!/bin/sh\n# Djinn Desk command (managed by Djinn Desk; uninstall removes it)\n"
                          f'case "$1" in doctor|uninstall) exec "{py}" "{ROOT / "install.py"}" "$@" ;; esac\n'
                          f'exec node "{node_bin}" "$@"\n',
            tc_name: "#!/bin/sh\n# Djinn Desk mailbox command (managed by Djinn Desk; uninstall removes it)\n"
                     f'export TC_ROOT="${{TC_ROOT:-{mail_root}}}"\nexport DESK_MAIL_ROOT="${{DESK_MAIL_ROOT:-$TC_ROOT}}"\n'
                     f'exec "{py}" "{tc_script}" "$@"\n',
        }
    for name, body in files.items():
        p = d / name
        if p.exists() and "Djinn Desk" not in p.read_text(encoding="utf-8", errors="replace") and "djinn-desk" not in p.read_text(encoding="utf-8", errors="replace"):
            raise SystemExit(f"refusing to overwrite {p}: it is not ours")
        p.write_text(body, encoding="utf-8", newline="")
        if not IS_WIN:
            p.chmod(0o755)
        man.add("file", path=str(p))
    if IS_WIN:
        add_user_path(man, d)


def add_user_path(man, d):
    import winreg  # Windows only
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment", 0, winreg.KEY_READ | winreg.KEY_WRITE) as k:
        try:
            cur, kind = winreg.QueryValueEx(k, "Path")
        except FileNotFoundError:
            cur, kind = "", winreg.REG_EXPAND_SZ
        parts = [p for p in cur.split(";") if p]
        if str(d) not in parts:
            winreg.SetValueEx(k, "Path", 0, kind, ";".join(parts + [str(d)]))
            man.add("user_path", entry=str(d))


def read_config():
    """DESK_HOME/config.json as a dict. A hand-edit typo (bad JSON, or not an object) reads as {} with a warning,
    so install can rewrite it and doctor can still run."""
    path = desk_home() / "config.json"
    try:
        data = read_json(path)
    except (json.JSONDecodeError, UnicodeDecodeError, OSError) as e:
        print(f"{WARN}  {path} is not valid JSON ({e}); treating it as empty")
        return {}
    if not isinstance(data, dict):
        print(f"{WARN}  {path} is not a JSON object; treating it as empty")
        return {}
    return data


def folder_path(text):
    """A folder as typed: ~ expanded and made absolute, so Node and Python read the same place. "" or "-" is none."""
    t = (text or "").strip()
    if t in ("", "-"):
        return None
    return str(Path(os.path.expanduser(t)).resolve())


def team_folder_choice(args, current):
    """The shared folder `djinn-desk report --publish` writes to: --team-folder (blank or "-" for none), else ask
    (blank keeps the current one, "-" clears it), else keep the current one. None means reports stay on this machine."""
    current = current if isinstance(current, str) and current.strip() else None
    if args.team_folder is not None:
        return folder_path(args.team_folder)
    if not args.yes and sys.stdin.isatty():
        shown = f" [{current}]" if current else ""
        ans = input(f"Team folder for reports, a shared drive everyone can write (blank for none{', - to clear' if current else ''}){shown}: ").strip()
        if ans == "-":
            return None
        return folder_path(ans) if ans else current
    return current


def team_folder_check(rep):
    """When team_folder is set, prove a report can be written there (a probe file that removes itself)."""
    folder = read_config().get("team_folder")
    if folder is None or folder == "":
        rep.add(SKIP, "team folder", "not set; reports stay on this machine (set team_folder, see docs/ROLLOUT.md)")
        return
    if not isinstance(folder, str):
        rep.add(FAIL, "team folder", "team_folder in config.json is not a text path")
        return
    folder = os.path.expanduser(folder)
    if not Path(folder).exists():
        rep.add(WARN, "team folder", f"{folder} does not exist yet; the first `djinn-desk report --publish` creates it")
        return
    try:
        with tempfile.NamedTemporaryFile(dir=folder, prefix=".djinn-desk-probe-"):
            pass
        rep.add(OK, "team folder writable", folder)
    except OSError as e:
        rep.add(FAIL, "team folder writable", f"{folder}: {e.strerror or e}")


def install(args):
    fatal, warn = preflight()
    for w in warn:
        print(f"{WARN}  {w}")
    if fatal:
        for f in fatal:
            print(f"{FAIL}  {f}")
        print("Nothing was changed. Fix the items above and run the installer again.")
        return 1
    home = desk_home()
    print(f"Djinn Desk installs for this user only:\n  repo     {ROOT}\n  claude   {claude_dir()}\n  desk     {home}\n  commands {bin_dir()}")
    if not args.yes and sys.stdin.isatty() and input("Go ahead? [y/N] ").strip().lower() not in ("y", "yes"):
        print("Nothing was changed.")
        return 1
    man = Manifest()
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    for name in ("settings.json", "CLAUDE.md"):
        src = claude_dir() / name
        if src.exists():
            dst = home / "backups" / stamp / name
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            man.add("backup", path=str(dst), of=str(src))
    team = team_folder_choice(args, read_config().get("team_folder"))
    cfg = {"root": ROOT.as_posix(), "python": python_exe().as_posix(), "mail_root": (home / "mailbox").as_posix()}
    if team:
        cfg["team_folder"] = team
    write_json(home / "config.json", cfg)
    man.add("file", path=str(home / "config.json"))
    (home / "mailbox").mkdir(parents=True, exist_ok=True)
    tc_name, tc_script, full_tc = mailbox_command()
    rewired = merge_settings(man, args.git_guard)
    print(f"{OK}  settings merged: guard hooks (lane test hook included), sandbox, marketplace, plugins")
    for old, new in rewired:
        print(f"{OK}  hook rewired to this folder: {old}  ->  {new}")
    write_claude_md(man, tc_name)
    print(f"{OK}  conventions imported into {claude_dir() / 'CLAUDE.md'}")
    write_wrappers(man, tc_name, tc_script)
    print(f"{OK}  commands: djinn-desk, {tc_name} ({'full tc' if full_tc else 'portable mailbox'}) in {bin_dir()}")
    print(f"{'PASS' if which('claude') else WARN}  {register_plugins(man)}")
    status, msg = refresh_desk_plugin()
    print(f"{status}  {msg}")
    path_dirs = [Path(p).resolve() for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    if not IS_WIN and bin_dir().resolve() not in path_dirs:
        print(f"{WARN}  {bin_dir()} is not on PATH. Add this line to your shell profile, then open a new terminal:\n"
              f"        export PATH=\"$HOME/.local/bin:$PATH\"")
    print("\nRunning the doctor:\n")
    return doctor(argparse.Namespace(live=False))


# ---------------------------------------------------------------- doctor

class Report:
    def __init__(self):
        self.rows = []

    def add(self, status, name, detail=""):
        self.rows.append((status, name, detail))
        print(f"{status:<8}{name}" + (f": {detail}" if detail else ""))


def guard_check(rep):
    """Planted breaks: each guard must deny a destructive call and allow a harmless one."""
    hooks = ROOT / "claude" / "hooks"
    with tempfile.TemporaryDirectory() as t:
        env = {**os.environ, "HOME": t, "USERPROFILE": t}
        Path(t, ".claude").mkdir()
        cases = [
            ("guard-destructive.py", {"tool_name": "Bash", "tool_input": {"command": "rm -rf build"}}, True, "Bash rm -rf"),
            ("guard-destructive.py", {"tool_name": "Bash", "tool_input": {"command": "ls -la"}}, False, "Bash ls"),
            ("guard-deleting-code.py", {"tool_name": "Write", "tool_input": {"file_path": "x.py", "content": "import shutil\nshutil.rmtree('data')\n"}}, True, "Write shutil.rmtree"),
            ("guard-deleting-code.py", {"tool_name": "Write", "tool_input": {"file_path": "x.py", "content": "print('hi')\n"}}, False, "Write print"),
        ]
        for script, payload, should_deny, label in cases:
            code, out, err = run([str(python_exe()), str(hooks / script)], input_text=json.dumps(payload), env=env)
            denied = '"deny"' in out
            good = code == 0 and denied == should_deny
            rep.add(OK if good else FAIL, f"guard {label}", "denied" if denied else "allowed")


def hook_wired_check(rep, settings):
    """One row per guard hook, judged on every entry that runs it (any event), not the first one found.

    FAIL when no entry runs it, or when any entry names an interpreter or script that is gone (a missing
    script exits 2, which blocks the tool call). WARN when every entry works but one runs another folder's
    copy, or the same command is wired twice. Each next step is one install.py really takes: it adds missing
    entries and rewrites every entry that runs our guard scripts to this folder.
    """
    hits = {}
    for _, _, h in all_hook_commands(settings):
        found = guard_in_command(h.get("command"))
        if found:
            hits.setdefault(found[0], []).append((h["command"], found[1], found[2]))
    here = ROOT.as_posix()
    rerun = f"run python3 install.py from {here} (it rewrites every entry that runs this guard to this folder)"
    for script in CONFIG["guard_scripts"]:
        found = hits.get(script, [])
        if not found and script not in CONFIG["guard_required"]:
            continue
        broken = [c for c, _, paths in found if len(paths) != 2 or not all(Path(p).exists() for p in paths)]
        elsewhere = sorted({root for _, root, _ in found if root != here})
        dupes = len(found) - len({c for c, _, _ in found})
        if not found:
            status, detail = FAIL, ("not in settings.json: run python3 install.py again "
                                    "(it adds the missing hook entries and keeps everything else)")
        elif broken:
            status, detail = FAIL, (f"{len(broken)} of {len(found)} entries name a path that is gone "
                                    f"({broken[0]}): {rerun}")
        elif elsewhere:
            status, detail = WARN, f"wired to another folder ({', '.join(elsewhere)}): {rerun}"
        elif dupes:
            status, detail = WARN, (f"wired {len(found)} times, so it runs {len(found)} times per call; harmless, "
                                    f"remove the extra entries from settings.json by hand if you like")
        else:
            status, detail = OK, f"{len(found)} entr{'y' if len(found) == 1 else 'ies'}, interpreter and script exist"
        rep.add(status, f"hook wired: {script}", detail)


def desk_plugin_check(rep, records=None):
    """The desk plugin Claude Code runs must be this repo's: in place from ROOT/desk, or a cached copy whose
    files (hooks.json first) match the repo byte for byte. A listed name alone proves nothing."""
    name = "desk plugin copy matches this repo"
    records = desk_plugin_records() if records is None else records
    if records is None:
        rep.add(SKIP, name, "Claude Code's plugin records could not be read")
        return
    if not records:
        rep.add(WARN, name, f"{desk_plugin_key()} has no install record: run python3 install.py again")
        return
    problems = desk_plugin_problems(records)
    if not problems:
        rep.add(OK, name, f"{len(records)} install record(s), {CONFIG['plugin_hooks']} included")
        return
    repo_version = stamped_version(ROOT / CONFIG["plugin_dir"])
    if any(r.get("version") == repo_version and not r.get("readFromFolder") for r in records):
        advice = ("a stale copy carries the repo's own version, so claude plugin update keeps it: "
                  "run python3 install.py stamp-plugin, then python3 install.py")
    elif any(r.get("readFromFolder") for r in records):
        advice = ("Claude Code reads the plugin from another folder: update over that folder (docs/ROLLOUT.md), "
                  "or run `claude plugin marketplace remove djinn-desk` and then python3 install.py from this one")
    else:
        advice = "run python3 install.py again (it runs claude plugin update), then restart Claude Code"
    rep.add(FAIL, name, "; ".join(problems) + f". Next: {advice}")


def interpreter_check(rep):
    """The interpreter config.json records (the one hooks, wrappers and the Desk server run) must still exist.
    WARN when it is gone, or when it sits in a versioned folder an upgrade will delete (an older install)."""
    rec = read_config().get("python")
    name = "recorded Python interpreter"
    if not isinstance(rec, str) or not rec:
        rep.add(SKIP, name, "config.json records none (not installed yet)")
    elif not Path(rec).exists() and not which(rec):
        rep.add(WARN, name, f"{rec} no longer exists (a Python upgrade removed it?): the guard hooks and the "
                f"djinn-desk and mailbox commands cannot start. Run {python_exe()} install.py again to record a stable one")
    elif is_versioned(rec):
        rep.add(WARN, name, f"{rec} sits in a versioned folder that an upgrade deletes: run python3 install.py again")
    else:
        rep.add(OK, name, rec)


def lane_marker_check(rep, cwd=None):
    """Linked worktrees of the current repo that carry no lane marker, so the lane test hook allows tests there.

    A linked worktree is usually a lane. WARN names each unmarked one and the command that marks it.
    SKIPPED outside a repo or with no linked worktree. The main checkout is the coordinator's.
    """
    repo = repo_root(cwd)
    if repo is None:
        rep.add(SKIP, "lane markers", "not inside a git repo")
        return
    code, out, _ = run(["git", "-C", str(repo), "worktree", "list", "--porcelain"])
    trees = [line[len("worktree "):] for line in out.splitlines() if line.startswith("worktree ")] if code == 0 else []
    linked = trees[1:]
    if not linked:
        rep.add(SKIP, "lane markers", f"{repo.name} has no linked worktree")
        return
    unmarked = []
    for wt in linked:
        gcode, gdir, _ = run(["git", "-C", wt, "rev-parse", "--absolute-git-dir"])
        marked = (gcode == 0 and Path(gdir.strip(), CONFIG["lane_marker_git"]).exists()) or Path(wt, ".djinn", "lane").exists()
        if not marked:
            unmarked.append(wt)
    if unmarked:
        rep.add(WARN, "lane markers", f"{len(unmarked)} of {len(linked)} linked worktree(s) carry no lane marker, so the lane "
                f"test hook lets them run tests. If they are lanes: djinn-desk bay mark-lane {' '.join(unmarked)} "
                f"(or start the lane with {CONFIG['lane_env']} set)")
    else:
        rep.add(OK, "lane markers", f"all {len(linked)} linked worktree(s) are marked as lanes")


def lane_guard_check(rep):
    """Planted cases for the lane test hook, in a throwaway worktree (a .git folder in a temp dir).

    Pytest in a lane must be denied, a static check in a lane allowed, and pytest outside a lane allowed. The
    lane env var is removed from the child env first, so a doctor run from inside a lane still proves the
    outside case. HOME points at the temp dir, so the hook's block log lands there and goes with it.
    """
    hook = ROOT / "claude" / "hooks" / "guard-lane-tests.py"
    with tempfile.TemporaryDirectory() as t:
        outside = {k: v for k, v in os.environ.items() if k != CONFIG["lane_env"]}
        outside.update({"HOME": t, "USERPROFILE": t})
        lane = {**outside, CONFIG["lane_env"]: "doctor"}
        Path(t, ".claude").mkdir()
        wt = Path(t, "wt")
        (wt / ".git").mkdir(parents=True)
        cases = [
            ("python3 -m pytest tests", lane, True, "pytest in a lane"),
            ("ruff check .", lane, False, "static check in a lane"),
            ("python3 -m pytest tests", outside, False, "pytest outside a lane"),
        ]
        for command, env, should_deny, label in cases:
            payload = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": str(wt)}
            code, out, err = run([str(python_exe()), str(hook)], input_text=json.dumps(payload), env=env)
            denied = '"deny"' in out
            good = code == 0 and denied == should_deny
            rep.add(OK if good else FAIL, f"lane test hook script, run directly (not proof it is wired): {label}", "denied" if denied else "allowed")


BAY_LOAD_JS = """
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const [modPath, repo, file] = process.argv.slice(1);
const { loadBayConfig, parseBayConfig } = await import(pathToFileURL(modPath).href);
try {
  const cfg = file ? parseBayConfig(fs.readFileSync(file, 'utf8'), file) : loadBayConfig(repo).config;
  console.log(JSON.stringify({ ok: true, groups: Object.keys(cfg.groups), runners: Object.keys(cfg.runners) }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: e.message }));
}
"""


def load_bay_config(repo=None, file=None):
    """Load a bay.json with the Desk's own loader (desk/bay/config.mjs) in a node child.

    Pass repo (reads its .djinn/bay.json) or file (any bay.json path). Returns {ok, groups, runners}, or
    {ok: False, error} with the bad field named, as the loader words it.
    """
    code, out, err = run(["node", "--input-type=module", "-e", BAY_LOAD_JS,
                          str(ROOT / "desk" / "bay" / "config.mjs"), str(repo or ""), str(file or "")])
    try:
        return json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return {"ok": False, "error": (err or out).strip()[:200] or f"node exited {code}"}


def repo_root(cwd=None):
    """The git top folder of cwd, or None outside a repo."""
    code, out, _ = run(["git", "rev-parse", "--show-toplevel"], cwd=cwd)
    return Path(out.strip()) if code == 0 and out.strip() else None


def bay_config_check(rep, cwd=None):
    """Test Bay config: the shipped template must load, and so must the current repo's .djinn/bay.json, if any.

    No bay.json is fine (SKIPPED): Test Bay is opt in per repo.
    """
    t = load_bay_config(file=ROOT.joinpath(*CONFIG["bay_template"]))
    rep.add(OK if t.get("ok") else FAIL, "Test Bay template bay.json loads",
            t.get("error") or f"groups: {', '.join(t['groups'])}")
    repo = repo_root(cwd)
    if repo is None:
        rep.add(SKIP, "Test Bay bay.json", "not inside a git repo; run doctor from a repo to check its .djinn/bay.json")
        return
    if not repo.joinpath(*CONFIG["bay_config"]).exists():
        rep.add(SKIP, "Test Bay bay.json", f"none in {repo.name} (optional; copy templates/bay.json to .djinn/bay.json)")
        return
    r = load_bay_config(repo=repo)
    rep.add(OK if r.get("ok") else FAIL, f"Test Bay bay.json loads ({repo.name})",
            r.get("error") or f"groups: {', '.join(r['groups'])}; runners: {', '.join(r['runners'])}")


def server_check(rep):
    """Start the Desk server in a temp home, check the page, the token, and stop it."""
    with tempfile.TemporaryDirectory() as t:
        env = {**os.environ, "DJINN_DESK_HOME": t}
        Path(t, "config.json").write_text(json.dumps({"root": ROOT.as_posix(), "python": python_exe().as_posix()}))
        proc = subprocess.Popen(["node", str(ROOT / "desk" / "bin" / "djinn-desk.mjs"), "start"], env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        try:
            info, deadline = None, time.monotonic() + CONFIG["server_wait_s"]
            while time.monotonic() < deadline and not info:
                try:
                    info = json.loads(Path(t, "state", "server.json").read_text())
                except (OSError, ValueError):
                    time.sleep(0.2)
            if not info:
                rep.add(FAIL, "Desk server starts", "no server.json")
                return
            import urllib.request
            import urllib.error
            base = f"http://127.0.0.1:{info['port']}"

            def status(path, token=None):
                req = urllib.request.Request(base + path, headers={"X-Desk-Token": token} if token else {})
                try:
                    return urllib.request.urlopen(req, timeout=5).status
                except urllib.error.HTTPError as e:
                    return e.code
            page, no_tok, with_tok = status("/"), status("/api/state"), status("/api/state", info["token"])
            rep.add(OK if (page, no_tok, with_tok) == (200, 403, 200) else FAIL, "Desk server: page, token refusal, state",
                    f"{page}, {no_tok}, {with_tok}")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


def doctor(args):
    rep = Report()
    pv = sys.version_info[:3]
    rep.add(OK if pv[:2] >= CONFIG["min_python"] else FAIL, "Python", ".".join(map(str, pv)))
    rep.add(OK if which("git") else FAIL, "git", which("git") or "not found")
    nv = version_of(["node"]) if which("node") else None
    rep.add(OK if nv and nv[:2] >= CONFIG["min_node"] else FAIL, "Node", ".".join(map(str, nv)) if nv else "not found")
    cv = version_of(["claude"]) if which("claude") else None
    rep.add(OK if cv else WARN, "Claude Code", ".".join(map(str, cv)) if cv else "not found on PATH")

    s = read_json(claude_dir() / "settings.json")
    interpreter_check(rep)
    hook_wired_check(rep, s)
    guard_check(rep)
    lane_guard_check(rep)
    lane_marker_check(rep)

    md = claude_dir() / "CLAUDE.md"
    text = md.read_text(encoding="utf-8") if md.exists() else ""
    imports = re.findall(r"^@(.+)$", text.split(CONFIG["block_start"])[-1], re.M) if CONFIG["block_start"] in text else []
    rep.add(OK if imports and all(Path(i).exists() for i in imports) else FAIL, "CLAUDE.md block and imports", f"{len(imports)} import(s)")
    en = s.get("enabledPlugins", {})
    rep.add(OK if all(en.get(f"{p}@{CONFIG['marketplace']}") for p in CONFIG["plugins"]) else FAIL, "plugins enabled in settings")
    if which("claude"):
        code, out, err = run(["claude", "plugin", "list"])
        listed = all(f"{p}@{CONFIG['marketplace']}" in out for p in CONFIG["plugins"])
        rep.add(OK if listed else WARN, "plugins installed (claude plugin list)", "both listed" if listed else (err or out).strip()[:120])
    else:
        rep.add(SKIP, "plugins installed (claude plugin list)", "Claude Code not on PATH")
    desk_plugin_check(rep)

    tc_name, tc_script, full_tc = mailbox_command()
    with tempfile.TemporaryDirectory() as t:
        env = {**os.environ, "DESK_MAIL_ROOT": t, "TC_ROOT": t}
        dm = [str(python_exe()), str(ROOT / "mail" / "deskmail.py")]
        a = run([*dm, "send", "--from", "doctor", "--to", "probe", "hello"], env=env)[0]
        b = run([*dm, "read", "probe"], env=env)
        rep.add(OK if a == 0 and "hello" in b[1] else FAIL, "mailbox round trip (deskmail)")
        w = subprocess.Popen([*dm, "wait", "probe2", "--timeout", "20"], env=env, stdout=subprocess.DEVNULL)
        time.sleep(1.0)
        live = run([*dm, "listening", "probe2"], env=env)[0] == 0
        w.terminate()
        w.wait()
        gone = run([*dm, "listening", "probe2"], env=env)[0] == 1
        rep.add(OK if live and gone else FAIL, "mailbox listener lock seen, then released", f"live={live}, released={gone}")
        if full_tc:
            r = run([str(python_exe()), str(tc_script), "read", "probe"], env=env)
            rep.add(OK if r[0] == 0 else FAIL, "full tc reads the same mailbox")
    wrapper = bin_dir() / (f"{tc_name}.cmd" if IS_WIN else tc_name)
    rep.add(OK if wrapper.exists() else FAIL, f"command {tc_name}", str(wrapper))
    rep.add(OK if (bin_dir() / ("djinn-desk.cmd" if IS_WIN else "djinn-desk")).exists() else FAIL, "command djinn-desk")

    with tempfile.TemporaryDirectory() as t:
        src = Path(t, "fixture.md")
        src.write_text("# Fixture\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\ncode\n```\n\n[bad](javascript:alert(1))\n", encoding="utf-8")
        code, out, err = run([str(python_exe()), str(ROOT / "vendor" / "render" / "render_doc.py"), str(src), "--out", t])
        html = next(Path(t).glob("fixture-*.html"), None)
        body = html.read_text(encoding="utf-8") if html else ""
        rep.add(OK if code == 0 and "<table" in body and "javascript:" not in body else FAIL, "renderer: table, code, inert javascript: link")
        tracker = str(ROOT / "vendor" / "usage" / "token_report.py")
        run([str(python_exe()), tracker, "sample"])  # generated rows, written inside the repo's ignored examples folder
        code, out, err = run([str(python_exe()), tracker, "render", "--data", str(ROOT / "vendor" / "usage" / "examples"),
                              "--out", str(Path(t, "usage"))])
        rep.add(OK if code == 0 and Path(t, "usage", "index.html").exists() else FAIL, "token tracker renders", (err or "").strip()[:120])

    if nv:
        bay_config_check(rep)
        server_check(rep)
        code, out, err = run(["node", "--test", str(ROOT / "tests" / "desk-server.test.mjs")], timeout=180)
        m = re.search(r"# pass (\d+)[\s\S]*# fail (\d+)", out)
        rep.add(OK if code == 0 else FAIL, "plan review round trip (server tests)", f"{m.group(1)} pass, {m.group(2)} fail" if m else (err or out)[-200:])
    else:
        rep.add(SKIP, "Desk server", "Node missing")

    team_folder_check(rep)
    man = Manifest()
    rep.add(OK if man.data["changes"] else WARN, "uninstall manifest", f"{len(man.data['changes'])} recorded change(s)")
    if args.live:
        code, out, err = run(["claude", "-p", "Reply with the single word ok and nothing else."], timeout=180)
        rep.add(OK if code == 0 and "ok" in out.lower() else FAIL, "live: Claude answers", out.strip()[:40])
    else:
        rep.add(SKIP, "live: Claude answers", "run `djinn-desk doctor --live` to spend one small request")
    fails = sum(1 for r in rep.rows if r[0] == FAIL)
    print(f"\ndoctor: {sum(1 for r in rep.rows if r[0] == OK)} pass, {fails} fail, "
          f"{sum(1 for r in rep.rows if r[0] == WARN)} warn, {sum(1 for r in rep.rows if r[0] == SKIP)} skipped")
    return 1 if fails else 0


# ---------------------------------------------------------------- uninstall

def uninstall(args):
    man = Manifest()
    changes = list(reversed(man.data["changes"]))
    if not changes:
        print("Nothing recorded in the manifest; nothing to undo.")
        return 0
    say = (lambda m: print(f"would {m}")) if args.dry_run else (lambda m: print(m))
    settings_path = claude_dir() / "settings.json"
    s = read_json(settings_path)
    for c in changes:
        k = c["kind"]
        if k == "hook":
            say(f"remove hook {c['matcher']}: {c['command']}")
            events = s.get("hooks") if isinstance(s.get("hooks"), dict) else {}
            for event in list(events):  # every event: a rewired entry may sit outside PreToolUse
                kept = []
                for e in events[event] if isinstance(events[event], list) else []:
                    if isinstance(e, dict) and isinstance(e.get("hooks"), list):
                        had = bool(e["hooks"])
                        e["hooks"] = [h for h in e["hooks"] if not (isinstance(h, dict) and h.get("command") == c["command"])]
                        if had and not e["hooks"]:
                            continue
                    kept.append(e)
                if kept:
                    events[event] = kept
                else:
                    events.pop(event)
            if "hooks" in s and not s["hooks"]:
                s.pop("hooks")
        elif k == "setting":
            say(f"remove setting {c['key']}")
            s.pop(c["key"], None)
        elif k == "marketplace_key":
            say(f"remove marketplace {c['name']} from settings")
            s.get("extraKnownMarketplaces", {}).pop(c["name"], None)
            if not s.get("extraKnownMarketplaces", True):
                s.pop("extraKnownMarketplaces")
        elif k == "plugin_key":
            say(f"remove plugin {c['key']} from settings")
            s.get("enabledPlugins", {}).pop(c["key"], None)
        elif k == "cli_plugin":
            say(f"claude plugin uninstall {c['key']}")
            if not args.dry_run:
                run(["claude", "plugin", "uninstall", c["key"]])
        elif k == "cli_marketplace":
            say(f"claude plugin marketplace remove {c['name']}")
            if not args.dry_run:
                run(["claude", "plugin", "marketplace", "remove", c["name"]])
        elif k == "claude_md_block":
            say(f"remove the Djinn Desk block from {c['path']}")
            if not args.dry_run:
                p = Path(c["path"])
                if p.exists():
                    rest = strip_block(p.read_text(encoding="utf-8"))
                    if rest.strip():
                        p.write_text(rest, encoding="utf-8")
                    else:
                        p.unlink()
        elif k == "file":
            say(f"remove {c['path']}")
            if not args.dry_run:
                Path(c["path"]).unlink(missing_ok=True)
        elif k == "user_path":
            say(f"remove {c['entry']} from the user PATH")
            if not args.dry_run and IS_WIN:
                import winreg
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment", 0, winreg.KEY_READ | winreg.KEY_WRITE) as key:
                    cur, kind = winreg.QueryValueEx(key, "Path")
                    winreg.SetValueEx(key, "Path", 0, kind, ";".join(p for p in cur.split(";") if p and p != c["entry"]))
        elif k == "dir":
            say(f"remove folder {c['path']} if empty")
        elif k == "backup":
            say(f"keep backup {c['path']}")
    if not args.dry_run:
        for key in ("enabledPlugins",):
            if key in s and not s[key]:
                s.pop(key)
        created = any(c["kind"] == "created_settings" for c in changes)
        if created and not s:
            settings_path.unlink(missing_ok=True)
        else:
            backup = next((Path(c["path"]) for c in changes if c["kind"] == "backup" and c.get("of") == str(settings_path)), None)
            if backup and backup.exists() and read_json(backup) == s:
                shutil.copy2(backup, settings_path)  # same data as before install: put back the exact bytes
            else:
                write_json(settings_path, s)
        for c in changes:  # folders last, deepest first (the manifest lists parents before children)
            if c["kind"] == "dir":
                try:
                    Path(c["path"]).rmdir()
                except OSError:
                    pass
        keep = ["backups", "mailbox", "state"]
        if args.purge:
            say(f"remove {desk_home()} (--purge: mailbox history, review state, backups)")
            shutil.rmtree(desk_home(), ignore_errors=True)
        else:
            man.path.unlink(missing_ok=True)
            print(f"Kept in {desk_home()}: {', '.join(keep)}. Remove them with `uninstall --purge`.")
        print(f"The repo itself stays at {ROOT}; delete it yourself if you no longer want it.")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="djinn-desk", description=__doc__.split("\n")[0])
    ap.add_argument("command", nargs="?", default="install", choices=["install", "doctor", "uninstall", "stamp-plugin"])
    ap.add_argument("--yes", action="store_true", help="install without asking")
    ap.add_argument("--git-guard", action="store_true", help="also wire the git history guard")
    ap.add_argument("--team-folder", default=None, help="install: shared folder for team reports (blank or - for none)")
    ap.add_argument("--live", action="store_true", help="doctor: ask Claude one short question")
    ap.add_argument("--dry-run", action="store_true", help="uninstall: list what would change")
    ap.add_argument("--purge", action="store_true", help="uninstall: also remove mailbox, state and backups")
    a = ap.parse_args(argv)
    return {"install": install, "doctor": doctor, "uninstall": uninstall, "stamp-plugin": stamp_plugin}[a.command](a)


if __name__ == "__main__":
    sys.exit(main())
