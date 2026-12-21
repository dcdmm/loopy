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
