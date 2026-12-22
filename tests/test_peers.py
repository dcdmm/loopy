"""Terminal discovery and delivery against an in-memory Core. No real agents."""
import copy
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import call, patch

MOD = Path(__file__).resolve().parents[1] / "mods/loopy-sessions"
with patch.object(sys, "path", [str(MOD), *sys.path]):
    import peers
    import peer_result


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
        self.wait = dict(status="done", terminal="t2", turn=8, reason="status", ended=True)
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
            if "--wait" in args:
                self.terms["t2"]["turn"] = self.wait["turn"]
                return {"turn": 7, "started": True, "wait": dict(self.wait)}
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

    def test_ask_returns_one_recorded_answer_without_a_second_terminal_send(self):
        with patch.object(peer_result, "answer", side_effect=[None, "result"]) as answer, \
                patch.object(peers.time, "sleep"):
            reply = peers.ask(self.source, self.target, "question")
        self.assertEqual((reply["from"], reply["to"], reply["answer"]), ("t2", "t1", "result"))
        self.assertEqual(answer.call_args.args[1:3], ("pi", reply["request"]))
        packet, = [a for a in self.calls if a[0] == "send"]
        self.assertIn("--wait", packet)
        self.assertIn("--if", packet)
        self.assertIn(f"[Loopy request {reply['request']}]", packet[-1])
        self.assertIn("from codex t1", packet[-1])
        self.assertTrue(packet[-1].endswith("question"))

    def test_request_id_tracks_the_ui_without_replacing_the_private_receipt(self):
        token, nonce = "a" * 32, "b" * 32
        argv = ["peers.py", self.source, "ask", "--expected-turn", "7", "--request-id", token,
                self.target, "--", "question"]
        with patch.object(sys, "argv", argv), patch.object(peers.secrets, "token_hex", return_value=nonce), \
                patch.object(peer_result, "answer", return_value="result") as answer:
            reply = peers.main()
        packet, = [a for a in self.calls if a[0] == "send"]
        self.assertEqual(packet[-1].splitlines()[:2], [f"[Loopy request {token}]", f"[Loopy request {nonce}]"])
        self.assertEqual(answer.call_args.args[1:3], ("pi", nonce))
        self.assertEqual(reply["request"], nonce)
        self.assertEqual(reply["answer"], "result")

    def test_invalid_request_id_fails_before_contacting_core(self):
        for token in ("", "a" * 31, "a" * 33, "A" * 32, "g" * 32, "a" * 32 + "\n"):
            argv = ["peers.py", self.source, "ask", "--request-id", token, self.target, "--", "question"]
            with self.subTest(token=token), patch.object(sys, "argv", argv), \
                    self.assertRaisesRegex(peers.PeerError, "Invalid delegation reference"):
                peers.main()
        self.assertEqual(self.calls, [])

    def test_ask_retries_only_the_recorded_answer_and_preserves_the_peer_limit(self):
        text = "答" * 24000
        with patch.object(peer_result, "answer", side_effect=[None, None, None, None, text + "!"]), \
                patch("time.sleep") as sleep:
            reply = peers.ask(self.source, self.target, "question")
        self.assertEqual(sleep.call_args_list, [call(.25), call(.75), call(1.5), call(1.5)])
        self.assertEqual(reply["answer"], text)
        self.assertTrue(reply["truncated"])
        self.assertEqual([a[0] for a in self.calls if a[0] != "get"], ["send"])

    def test_blocked_early_or_wrong_turn_does_not_expose_history(self):
        for field, value in (("terminal", "t9"), ("turn", 9), ("reason", "timeout"),
                             ("reason", "message"), ("status", "blocked"), ("status", "working")):
            self.terms["t2"]["turn"] = 7
            with patch.dict(self.wait, {field: value}), patch.object(peer_result, "answer") as answer:
                with self.assertRaises(peers.PeerError):
                    peers.ask(self.source, self.target, "question")
                answer.assert_not_called()

    def test_peer_switch_after_desktop_confirmation_cannot_receive_a_delegation(self):
        with self.assertRaises(peers.PeerError):
            peers.ask(self.source, self.target, "check", expected_turn=4)
        with patch.object(peers.live_sessions, "running", return_value={"t2": {"id": "other"}}), \
                self.assertRaises(peers.PeerError):
            peers.ask(self.source, self.target, "check", expected_turn=7, expected_id="original")
        self.assertFalse(any(a[0] == "send" for a in self.calls))

    def test_cannot_return_results_to_a_different_source_or_reuse_a_done_turn(self):
        self.terms["t2"]["status"]["state"] = "done"
        with self.assertRaises(peers.PeerError):
            peers.ask(self.source, self.target, "question", completed_turn=6)
        def race(*args, **kwargs):
            self.terms["t1"]["foreground"]["pid"] += 1
            return "private"
        with patch.object(peer_result, "answer", race), self.assertRaisesRegex(peers.PeerError, "changed"):
            peers.ask(self.source, self.target, "question", completed_turn=7)
        packet, = [a for a in self.calls if a[0] == "send"]
        self.assertNotIn("--force", packet)

    def test_missing_log_never_falls_back_to_terminal_screen_or_retries(self):
        with patch.object(peer_result, "answer", return_value=None), patch.object(peers.time, "sleep") as sleep, \
                self.assertRaisesRegex(peers.PeerError, "recorded"):
            peers.ask(self.source, self.target, "question")
        self.assertLessEqual(sum(c.args[0] for c in sleep.call_args_list), 8)
        self.assertEqual([a[0] for a in self.calls if a[0] != "get"], ["send"])
