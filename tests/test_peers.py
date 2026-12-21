"""Terminal discovery and delivery against an in-memory Core. No real agents."""
import copy
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

MOD = Path(__file__).resolve().parents[1] / "mods/loopy-sessions"
with patch.object(sys, "path", [str(MOD), *sys.path]):
    import peers


def terminal(address, agent, state="idle"):
    return dict(address=address, state="live", pid=135, created_ms=1002,
                foreground=dict(pid=146, name=agent, argv=[agent, "sensitive"], cwd="/private"),
                status=dict(app=agent, state=state), turn=7, title="private text")


class PeerTests(unittest.TestCase):
    def setUp(self):
        self.terms = {t["address"]: t for t in [
            terminal("t1", "codex", "working"), terminal("t2", "pi"),
            terminal("t3", "claude"), terminal("t4", "agy"), terminal("ssh/t5", "pi"),
        ]}
        self.source = "t1.codex.135.1002.146"
        self.target = "t2.pi.135.1002.146"
        self.calls = []
        for change in (patch.dict(os.environ, HC_TERMINAL_ID="t1"), patch.object(peers, "core", self.core)):
            change.start()
            self.addCleanup(change.stop)

    def core(self, *args, **options):
        self.calls.append(args)
        if args[0] == "get":
            return copy.deepcopy(self.terms[args[2]])
        if args[0] == "ls":
            return {"terminals": [dict(address=t["address"], agent=t["status"]["app"],
                                       state=t["state"], status=t["status"]["state"]) for t in self.terms.values()]}
        if args[0] == "send":
            return {"turn": 7, "status": "idle", "started": True}
        self.fail(args)

    def test_agent_sees_only_local_peers_without_prompts_or_paths(self):
        result = peers.discover(self.source)
        self.assertEqual(result["self"]["address"], "t1")
        self.assertEqual([p["agent"] for p in result["peers"]], ["pi", "claude", "agy"])
        self.assertEqual(result["peers"][0]["ref"], self.target)
        self.assertNotRegex(json.dumps(result), "private|sensitive")
        self.assertNotIn(("get", "--json", "ssh/t5"), self.calls)

    def test_lost_terminal_or_stale_shell_report_is_not_an_agent(self):
        self.terms["t2"]["state"] = "finished"
        self.terms["t3"]["foreground"]["name"] = "pwsh.exe"
        self.terms["t4"]["foreground"]["name"] = "codex"
        self.assertEqual(peers.discover(self.source)["peers"], [])

    def test_direct_agent_and_native_windows_node_wrapper(self):
        t = self.terms["t2"]
        t["foreground"] = {"name": "node.exe", "pid": 146,
                           "argv": ["node", r"C:\lib\pi-coding-agent\dist\cli.js"]}
        self.assertEqual(peers.describe(t)["ref"], self.target)
        t["foreground"] = None
        t["argv"] = ["pi.exe"]
        self.assertEqual(peers.describe(t)["ref"], "t2.pi.135.1002.135")
        t["argv"] = ["powershell.exe"]
        self.assertIsNone(peers.describe(t))

    def test_not_inside_bound_source(self):
        for value in ("", "ssh/t1", "t2"):
            with patch.dict(os.environ, HC_TERMINAL_ID=value), self.assertRaises(peers.PeerError):
                peers.discover(self.source)
        self.assertEqual(self.calls, [])
        self.terms["t1"]["pid"] += 1
        with self.assertRaises(peers.PeerError):
            peers.discover(self.source)

    def test_distinct_agents_send_and_reply_with_no_implicit_followup(self):
        body = "--flag \"quoted\"\n  你好 $HOME & $(echo hi)"
        result = peers.send(self.source, self.target, body)
        self.assertEqual(result, {"from": "t1", "to": "t2", "turn": 7, "delivered": True})
        self.assertEqual(self.calls[-1][:-1], ("send", "--json", "--if", "idle", "--", "t2"))
        self.assertTrue(self.calls[-1][-1].endswith(body))
        self.assertIn(f"{self.target} reply {self.source} --", self.calls[-1][-1])
        self.terms["t1"]["status"]["state"] = "idle"
        with patch.dict(os.environ, HC_TERMINAL_ID="t2"):
            peers.send(self.target, self.source, "result", reply=True)
        self.assertEqual(self.calls[-1][-2], "t1")
        self.assertNotIn("-- <answer>", self.calls[-1][-1])
        self.assertEqual(len([a for a in self.calls if a[0] == "send"]), 2)

    def test_send_rejects_stale_remote_self_busy_and_unknown_targets(self):
        for target in (self.source, "remote/" + self.target, "pi", self.target + "0"):
            with self.assertRaises(peers.PeerError):
                peers.send(self.source, target, "check")
        for state in ("working", "done", "blocked", "error", None):
            self.terms["t2"]["status"]["state"] = state
            with self.assertRaises(peers.PeerError):
                peers.send(self.source, self.target, "check")
        self.assertFalse(any(a[0] == "send" for a in self.calls))

    def test_invalid_and_uncertain_messages_never_retry(self):
        for body in ("", "\n", "x" * 8001, "x\x1b[20m", "x\r", "x\0", "\ud800", "🚅" * 4001):
            with self.assertRaises(peers.PeerError):
                peers.send(self.source, self.target, body)
        self.assertFalse(self.calls)
        with patch.object(peers, "core", side_effect=[self.terms["t1"], self.terms["t2"], {}]) as fake:
            with self.assertRaisesRegex(peers.PeerError, "unconfirmed"):
                peers.send(self.source, self.target, "check")
        self.assertEqual(fake.call_count, 3)
