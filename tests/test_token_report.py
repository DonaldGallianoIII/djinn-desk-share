"""The vendored token tracker counts a reply once, and prices a model marked unknown as unpriced.

Model:  Claude Opus 5.5, 2026-11-22
Status: unreviewed

@interacts  reads tests/fixtures/worklog/*.jsonl and vendor/usage/rates.json; writes a render into a temp folder.
@deps       unittest, tempfile, vendor/usage/token_report.py.
@complexity a handful of fixture records.
@alloc      one temp folder, left to the OS temp cleanup.
"""
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "vendor" / "usage"))
import token_report  # noqa: E402

FIX = ROOT / "tests" / "fixtures" / "worklog"
CALL_OUTPUT_TOKENS = 50


class CountsOncePerReply(unittest.TestCase):
    def test_duplicate_records_of_one_reply_count_once(self):
        rows = token_report.scan_transcript(FIX / "sess-a.jsonl", "sess-a", None, {})
        # sess-a holds 7 assistant records for 6 replies (msg_m3 is written twice).
        self.assertEqual(sum(r["calls"] for r in rows), 6)
        self.assertEqual(sum(r["output"] for r in rows), 6 * CALL_OUTPUT_TOKENS)

    def test_unknown_price_is_none_not_free(self):
        self.assertIsNone(token_report.rates_for("claude-haiku-5-5"))
        self.assertIsNotNone(token_report.rates_for("claude-haiku-4-5"))
        row = {"model": "claude-haiku-5-5", "input": 1, "output": 1, "cache_w5m": 0, "cache_w1h": 0, "cache_read": 0, "calls": 1}
        self.assertEqual(token_report.cost_of(row), 0.0)

    def test_render_names_unpriced_models(self):
        rows = [{"host": "h", "session_id": "s", "agent_id": None, "agent_type": None, "agent_desc": None, "agent_model_alias": None,
                 "session_title": "t", "project": "p", "model": "claude-haiku-5-5", "date": "2026-11-20", "calls": 2, "tool_uses": 0,
                 "input": 1, "output": 1, "cache_read": 0, "cache_w5m": 0, "cache_w1h": 0,
                 "first_ts": "2026-11-20T10:00:00Z", "last_ts": "2026-11-20T10:05:00Z"}]
        for r in rows:
            r["cost"] = token_report.cost_of(r)
            r["family"] = token_report.family_of(r["model"])
            r["unpriced"] = r["calls"] if token_report.is_unpriced(r["model"]) else 0
        out = Path(tempfile.mkdtemp(prefix="tracker-"))
        page = token_report.render(rows, [{"host": "h", "collected_at": "2026-11-20T10:00:00+00:00", "sessions": 1, "agents": 0, "rows": 1}], out).read_text(encoding="utf-8")
        self.assertIn("no list price in rates.json", page)
        self.assertIn("claude-haiku-5-5", page)
        self.assertIn("$0.00 + 2 unpriced call(s)", page, "a cost never reads as complete when calls were left out")

    def test_a_reply_in_two_files_of_one_session_counts_once(self):
        seen = {}
        main = token_report.scan_transcript(FIX / "sess-a.jsonl", "sess-a", None, {}, seen)
        # The same file read again as if it were a subagent file of the same session: every reply is already counted.
        again = token_report.scan_transcript(FIX / "sess-a.jsonl", "sess-a", "x1", {}, seen)
        self.assertEqual(sum(r["calls"] for r in main), 6)
        self.assertEqual(sum(r["calls"] for r in again), 0)

    def test_synthetic_records_are_not_unpriced(self):
        self.assertFalse(token_report.is_unpriced("<synthetic>"))
        self.assertTrue(token_report.is_unpriced("claude-haiku-5-5"))


if __name__ == "__main__":
    unittest.main()
