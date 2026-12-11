"""deskmail against vendored tc: one mailbox, two tools.

@interacts  makes a temp mailbox; runs deskmail in-process and vendor/tc as a subprocess;
            starts and kills listener processes in each test.
@deps       unittest, subprocess, tempfile; vendor/tc needs Linux (skipped elsewhere).
@complexity a handful of messages per test.
@alloc      temp folder, removed in tearDown.
"""
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE / "mail"))
import deskmail  # noqa: E402

TC = HERE / "vendor" / "tc" / "tc"
SETTLE_S = 0.6
LINUX = sys.platform.startswith("linux")


class DeskmailTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["DESK_MAIL_ROOT"] = self.tmp.name
        os.environ["TC_ROOT"] = self.tmp.name
        self.procs = []

    def tearDown(self):
        for p in self.procs:
            p.kill()
            p.wait()
        self.tmp.cleanup()

    def tc(self, *args):
        return subprocess.run([sys.executable, str(TC), *args], capture_output=True, text=True,
                              env={**os.environ, "TC_ROOT": self.tmp.name})

    def test_round_trip(self):
        deskmail.send("lead", "w1", "hello")
        self.assertEqual(len(deskmail.unread("w1")), 1)
        msgs = deskmail.read("w1")
        self.assertIn("# #1 from lead to w1,", msgs[0])
        self.assertEqual(deskmail.unread("w1"), [])
        self.assertTrue((Path(self.tmp.name) / "mail/to-w1/read/.read-times").exists())

    def test_planted_break_bad_name_refused(self):
        with self.assertRaises(SystemExit):
            deskmail.send("lead", "../etc", "x")
        with self.assertRaises(SystemExit):
            deskmail.send("lead", "w1", "   ")

    def test_listener_lock_seen_and_released(self):
        p = subprocess.Popen([sys.executable, str(HERE / "mail" / "deskmail.py"), "wait", "w1", "--timeout", "30"],
                             env=os.environ.copy(), stdout=subprocess.PIPE)
        self.procs.append(p)
        time.sleep(SETTLE_S)
        self.assertTrue(deskmail.listening("w1"))
        self.assertEqual(deskmail.wait("w1", 0), deskmail.EXIT_BUSY)
        p.kill()
        p.wait()
        self.assertFalse(deskmail.listening("w1"))

    def test_wait_wakes_on_mail(self):
        deskmail.send("lead", "w1", "x")
        self.assertEqual(deskmail.wait("w1", 1), deskmail.EXIT_MAIL)

    @unittest.skipUnless(LINUX, "tc needs Linux")
    def test_tc_reads_deskmail_and_back(self):
        deskmail.send("lead", "w1", "from deskmail")
        r = self.tc("read", "w1")
        self.assertIn("from deskmail", r.stdout)
        self.assertEqual(self.tc("send", "--from", "w1", "--to", "lead", "from tc").returncode, 0)
        msgs = deskmail.read("lead")
        self.assertIn("# #2 from w1 to lead,", msgs[0])
        deskmail.send("lead", "w1", "third")
        self.assertTrue(deskmail.unread("w1")[0].name.startswith("000003-"))

    @unittest.skipUnless(LINUX, "tc needs Linux")
    def test_tc_wait_seen_as_live(self):
        p = subprocess.Popen([sys.executable, str(TC), "wait", "w2", "--timeout", "30"],
                             env={**os.environ, "TC_ROOT": self.tmp.name}, stdout=subprocess.PIPE)
        self.procs.append(p)
        time.sleep(SETTLE_S * 2)
        self.assertTrue(deskmail.listening("w2"))

    def test_file_moves_only_the_named_message(self):
        a = deskmail.send("w1", "desk", "card one")
        deskmail.send("w2", "desk", "card two")
        deskmail.file_one("desk", a.name)
        left = [p.name for p in deskmail.unread("desk")]
        self.assertEqual(len(left), 1)
        self.assertNotIn(a.name, left)
        read_dir = Path(self.tmp.name) / "mail/to-desk/read"
        self.assertTrue((read_dir / a.name).exists())
        lines = (read_dir / ".read-times").read_text(encoding="utf-8").strip().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn(a.name, lines[0])

    def test_file_refuses_a_path_or_a_missing_message(self):
        deskmail.send("w1", "desk", "card")
        for bad in ("../to-w1/000001-from-w1.md", "000001-from-w1/../x.md", "notes.txt", "000099-from-w1.md"):
            with self.assertRaises(SystemExit):
                deskmail.file_one("desk", bad)
        self.assertEqual(len(deskmail.unread("desk")), 1)

    def test_summary_reads_only_the_newest_bodies(self):
        n = deskmail.CONFIG["summary_last_n"]
        extra = 5
        for i in range(n + extra):
            deskmail.send("w1", "desk", f"message {i}")
        deskmail.read("desk")                       # all to read/
        deskmail.send("w1", "desk", "the unread one")
        opened = []
        real = deskmail._message
        deskmail._message = lambda p, state: (opened.append(p.name), real(p, state))[1]
        try:
            box = next(b for b in deskmail.summary()["inboxes"] if b["name"] == "desk")
        finally:
            deskmail._message = real
        self.assertEqual(len(opened), n, "only the newest bodies are read")
        self.assertEqual((box["read"], box["unread"]), (n + extra, 1))
        self.assertEqual(len(box["messages"]), n)
        self.assertEqual(box["messages"][-1]["body"], "the unread one")
        self.assertEqual(box["messages"][-1]["state"], "unread")
        numbers = [m["number"] for m in box["messages"]]
        self.assertEqual(numbers, sorted(numbers))


if __name__ == "__main__":
    unittest.main()
