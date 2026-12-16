"""Quota tests with simulated clients."""
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "mods" / "loopy-usage"))
import limits


class LimitsTest(unittest.TestCase):
    def test_codex_primary_can_be_weekly_and_default_can_be_repeated(self):
        report = {"limitId": "codex", "primary": {"windowDurationMins": 10080, "usedPercent": 13,
                                                  "resetsAt": 1900000000000}}
        data = {"rateLimits": report, "rateLimitsByLimitId": {"codex": report, "extra": {
            "limitName": "Extra", "secondary": {"usedPercent": 0, "windowDurationMins": 300}}}}
        self.assertEqual(limits.windows("codex", data), [
            {"label": "7d", "remaining": 87, "group": "", "reset": 1900000000},
            {"label": "5h", "remaining": 100, "group": "Extra", "reset": None},
        ])

    def test_claude_legacy_and_scoped_limits(self):
        legacy = {"rate_limits": {"five_hour": {"utilization": 40}, "seven_day": None}}
        current = {"rate_limits": {"limits": [
            {"kind": "weekly_scoped", "scope": {"model": {"display_name": "Opus"}}, "percent": 60},
            {"kind": "session", "percent": 40}, {"kind": "weekly_all", "percent": 0}]}}
        rows = limits.windows("claude", current)
        self.assertEqual(limits.windows("claude", legacy), rows[:1])
        self.assertEqual([(r["group"], r["label"], r["remaining"]) for r in rows],
                         [("", "5h", 60), ("", "7d", 100), ("Opus", "7d", 40)])

    def test_agy_remaining_fraction_and_distinct_model_pools(self):
        buckets = [{"id": "3p-weekly", "remaining_fraction": 0},
                   {"id": "gemini-5h", "remaining_fraction": .8415, "reset_time": "2030-01-01T00:00:00Z"},
                   {"id": "gemini-weekly", "remaining_fraction": None},
                   {"id": "3p-5h", "remaining_fraction": 4}]
        rows = limits.windows("gemini", {"command": {"data": {"groups": [{"buckets": buckets}]}}})
        self.assertEqual(rows, [
            {"label": "5h", "remaining": 84.15, "reset": 1893456000, "group": ""},
            {"label": "7d", "remaining": 0, "reset": None, "group": "Claude + GPT"},
        ])

    def test_unconfirmed_or_legacy_calls_do_not_even_check_login(self):
        with patch("limits.shutil.which") as which, patch("limits.subprocess.run") as run:
            for name in limits.STATUS:
                self.assertEqual(limits.read(name), {"error": "manual"})
            which.assert_not_called()
            run.assert_not_called()

    @patch("limits.shutil.which", return_value="stub")
    @patch("limits.query")
    @patch("limits.subprocess.run")
    def test_signed_out_or_unverified_stops_before_query(self, run, query, _which):
        for name in limits.STATUS:
            run.return_value = subprocess.CompletedProcess([], 1, b"")
            self.assertEqual(limits.read(name, confirmed=True), {"error": "signed-out"})
            run.side_effect = subprocess.TimeoutExpired("stub", 5)
            self.assertEqual(limits.read(name, confirmed=True), {"error": "unverified"})
            run.side_effect = None
        for raw in (b'{"loggedIn": false}', b'{"loggedIn": "false"}', b"{}", b"bad json"):
            run.return_value = subprocess.CompletedProcess([], 0, raw)
            self.assertIn(limits.read("claude", confirmed=True)["error"], ("signed-out", "unverified"))
        query.assert_not_called()

    @patch("limits.shutil.which", return_value="stub")
    @patch("limits.query", return_value={})
    @patch("limits.subprocess.run")
    def test_only_the_confirmed_cli_is_checked_and_queried_once(self, run, query, _which):
        run.return_value = subprocess.CompletedProcess([], 0, b'{"loggedIn":true}')
        for name, args in (("codex", ["login", "status"]), ("claude", ["auth", "status", "--json"]),
                           ("gemini", ["login", "--status"])):
            with self.subTest(name=name):
                run.reset_mock()
                query.reset_mock()
                limits.read(name, confirmed=True)
                run.assert_called_once()
                self.assertEqual(run.call_args.args[0], ["stub", *args])
                query.assert_called_once()
                self.assertEqual(query.call_args.args[:2], (name, "stub"))

    @patch("limits.login_error", return_value=None)
    def test_missing_unsupported_and_failed_clients_do_not_report_zero_usage(self, _login):
        with patch("limits.shutil.which", return_value=None):
            self.assertEqual(limits.read("gemini", confirmed=True), {"error": "missing"})
        with patch("limits.shutil.which", return_value="stub"), patch("limits.query") as query:
            query.return_value = {"rate_limits": {}, "other": "private"}
            self.assertEqual(limits.read("claude", confirmed=True), {"error": "unavailable"})
            query.side_effect = OSError("private")
            self.assertEqual(limits.read("codex", confirmed=True), {"error": "offline"})


if __name__ == "__main__":
    unittest.main()
