"""guard-lane-tests: the coordinator's lane list marks a lane from outside the worktree (P1 MEDIUM-9).

Model:  Claude Opus 5.5
Status: unreviewed, not yet run (written in a no-test-runs fix round)
Date:   2026-11-28

A lane marked only by `djinn-lane` in its git folder used to stop being a lane after one write to its own
`.git` pointer, or when its cwd sat under a nested `.git` (a submodule, or `mkdir -p sub/.git`). The lane
list lives in the desk home, so neither trick changes the answer. A missing or malformed list must never
block a session that is not a lane.

@interacts  makes a temp desk home (DJINN_DESK_HOME, holding state/djinn-lanes.json), a temp HOME for the
            block log, and temp worktrees; runs the hook as a subprocess the way Claude Code does; the
            writer case runs desk/bay/lanes.mjs through node.
@deps       unittest, subprocess, tempfile, shutil (standard library); node for the writer case (skipped
            without it). Runs under pytest or unittest.
@complexity about 30 hook runs, each on a one word command, plus two node children.
@alloc      one temp folder per test, removed in tearDown.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
HOOK = HERE / "claude" / "hooks" / "guard-lane-tests.py"
LANES_MJS = HERE / "desk" / "bay" / "lanes.mjs"
LIST_PARTS = ("state", "djinn-lanes.json")
WRITER_JS = """
import { pathToFileURL } from 'node:url';
const [mod, verb, worktree] = process.argv.slice(1);
const lanes = await import(pathToFileURL(mod).href);
console.log(JSON.stringify(verb === 'add' ? lanes.addLane(worktree) : lanes.removeLane(worktree)));
"""


class LaneListBase(unittest.TestCase):
    """A temp desk home, HOME and worktree, and the hook as a subprocess. No tests of its own."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name).resolve()
        self.home = root / "home"
        (self.home / ".claude").mkdir(parents=True)
        self.desk = self.home / ".djinn-desk"
        self.list_file = self.desk.joinpath(*LIST_PARTS)
        self.wt = root / "wt"
        (self.wt / ".git").mkdir(parents=True)
        (self.wt / "src").mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def env(self):
        env = {k: v for k, v in os.environ.items() if k not in ("DJINN_LANE", "DJINN_DESK_HOME")}
        env.update({"HOME": str(self.home), "USERPROFILE": str(self.home), "DJINN_DESK_HOME": str(self.desk)})
        return env

    def write_list(self, text):
        self.list_file.parent.mkdir(parents=True, exist_ok=True)
        self.list_file.write_text(text, encoding="utf-8")

    def list_lanes(self, *paths):
        self.write_list(json.dumps({"version": 1, "lanes": [str(p) for p in paths]}))

    def run_hook(self, command, cwd=None, tool="Bash", tool_input=None):
        payload = {"tool_name": tool, "tool_input": tool_input or {"command": command},
                   "cwd": str(cwd or self.wt / "src"), "session_id": "test"}
        done = subprocess.run([sys.executable, str(HOOK)], input=json.dumps(payload),
                              capture_output=True, text=True, env=self.env())
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout


class LaneListTest(LaneListBase):
    # A listed worktree is a lane with no marker anywhere.

    def test_listed_worktree_is_a_lane(self):
        self.assertEqual(self.run_hook("pytest"), "", "unlisted and unmarked: not a lane")
        self.list_lanes(self.wt)
        self.assertIn('"deny"', self.run_hook("pytest"))
        self.assertIn('"deny"', self.run_hook("pytest", cwd=self.wt))

    def test_lane_cannot_escape_by_rewriting_its_git_pointer(self):
        """security-reviewer example 1: a linked worktree points its .git file at a scratch folder."""
        admin = Path(self.tmp.name).resolve() / "main" / ".git" / "worktrees" / "lane"
        admin.mkdir(parents=True)
        (admin / "djinn-lane").write_text("{}\n", encoding="utf-8")
        linked = Path(self.tmp.name).resolve() / "linked"
        linked.mkdir()
        (linked / ".git").write_text(f"gitdir: {admin}\n", encoding="utf-8")
        self.list_lanes(linked)
        self.assertIn('"deny"', self.run_hook("pytest", cwd=linked))
        scratch = linked / "scratch"
        scratch.mkdir()
        (linked / ".git").write_text(f"gitdir: {scratch}\n", encoding="utf-8")
        self.assertIn('"deny"', self.run_hook("python3 -m pytest", cwd=linked),
                      "the rewritten pointer no longer finds djinn-lane; the list still does")

    def test_a_nested_git_folder_is_still_the_lane(self):
        """security-reviewer example 2: mkdir -p sub/.git and cd sub, or a submodule's .git file."""
        self.list_lanes(self.wt)
        (self.wt / "sub" / ".git").mkdir(parents=True)
        self.assertIn('"deny"', self.run_hook("pytest", cwd=self.wt / "sub"))
        module = self.wt / "vendor" / "lib"
        module.mkdir(parents=True)
        (module / ".git").write_text("gitdir: ../../.git/modules/lib\n", encoding="utf-8")
        self.assertIn('"deny"', self.run_hook("pytest", cwd=module))

    def test_the_djinn_lane_marker_is_still_a_second_signal(self):
        self.list_lanes(Path(self.tmp.name).resolve() / "elsewhere")
        (self.wt / ".git" / "djinn-lane").write_text("{}\n", encoding="utf-8")
        self.assertIn('"deny"', self.run_hook("pytest"))

    def test_a_symlink_to_a_listed_lane_is_the_lane(self):
        self.list_lanes(self.wt)
        link = Path(self.tmp.name).resolve() / "link"
        link.symlink_to(self.wt, target_is_directory=True)
        self.assertIn('"deny"', self.run_hook("pytest", cwd=link / "src"))

    def test_a_sibling_with_a_shared_prefix_is_not_the_lane(self):
        self.list_lanes(self.wt)
        sibling = Path(self.tmp.name).resolve() / "wt-other"
        (sibling / ".git").mkdir(parents=True)
        self.assertEqual(self.run_hook("pytest", cwd=sibling), "")

    # The list never crashes or blocks a session that is not a lane.

    def test_missing_or_malformed_list_never_blocks(self):
        self.assertEqual(self.run_hook("pytest"), "", "no desk home at all")
        for text in ["", "not json", "[]", "null", '{"lanes": 5}', '{"lanes": "/"}', '{"lanes": {"a": 1}}',
                     '{"lanes": [5, null, "", "relative/path", "/", {"path": "/x"}]}', '{"lanes": ["/\\u0000x"]}']:
            with self.subTest(text=text):
                self.write_list(text)
                self.assertEqual(self.run_hook("pytest"), "", text)

    def test_list_that_is_a_folder_or_too_big_never_blocks(self):
        self.list_file.mkdir(parents=True)
        self.assertEqual(self.run_hook("pytest"), "")
        self.list_file.rmdir()
        self.write_list(json.dumps({"lanes": [str(self.wt)], "pad": "x" * 1_100_000}))
        self.assertEqual(self.run_hook("pytest"), "", "past lane_list_max_bytes the file is skipped")

    def test_a_listed_root_does_not_make_everything_a_lane(self):
        self.list_lanes("/")
        self.assertEqual(self.run_hook("pytest"), "")

    # A lane cannot edit the list.

    def test_lane_cannot_write_or_name_the_lane_list(self):
        self.list_lanes(self.wt)
        out = self.run_hook("", tool="Write", tool_input={"file_path": str(self.list_file), "content": "{}"})
        self.assertIn("only the coordinator", out)
        for command in [f"rm {self.list_file}", "echo '{}' > ~/.djinn-desk/state/djinn-lanes.json",
                        "mv ~/.djinn-desk/state /tmp/x", 'rm -r "$HOME/.djinn-desk"', "cd ~/.djinn-desk/ && ls"]:
            with self.subTest(command=command):
                self.assertIn("only the coordinator", self.run_hook(command), command)

    def test_coordinator_can_write_the_lane_list(self):
        out = self.run_hook("", tool="Write", tool_input={"file_path": str(self.list_file), "content": "{}"})
        self.assertEqual(out, "")


@unittest.skipUnless(shutil.which("node"), "node is not on PATH")
class LaneListWriterTest(LaneListBase):
    """desk/bay/lanes.mjs writes the file the hook reads: one round trip through both."""

    def node(self, verb, worktree):
        done = subprocess.run(["node", "--input-type=module", "-e", WRITER_JS, str(LANES_MJS), verb, str(worktree)],
                              capture_output=True, text=True, env=self.env())
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)

    def test_add_then_remove_round_trip(self):
        self.assertEqual(self.node("add", self.wt), str(self.wt))
        self.assertEqual(self.node("add", self.wt), str(self.wt), "adding twice keeps one entry")
        data = json.loads(self.list_file.read_text(encoding="utf-8"))
        self.assertEqual(data["lanes"], [str(self.wt)])
        self.assertIn('"deny"', self.run_hook("pytest"))
        self.assertTrue(self.node("remove", self.wt))
        self.assertEqual(self.run_hook("pytest"), "")
        self.assertFalse(self.node("remove", self.wt))


if __name__ == "__main__":
    unittest.main()
