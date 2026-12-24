"""Isolated end-to-end checks for the command placed in the agent's prompt."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

MOD = Path(__file__).resolve().parents[1] / "mods/loopy-sessions"
with patch.object(sys, "path", [str(MOD), *sys.path]):
    import sessions
    import session_ref


class Reference(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="loopy-ref-")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        if os.name == "nt":
            (self.home / "AppData/Local/Temp").mkdir(parents=True)
        folder = self.home / ".pi/agent/sessions/project"
        folder.mkdir(parents=True)
        self.path = folder / "thread.jsonl"
        self.records = [
            {"type": "session", "id": "my-one", "cwd": str(self.home)},
            self.turn("user", "first question"),
            self.turn("assistant", "first answer"),
            self.turn("user", "second question"),
            self.turn("assistant", [{"type": "text", "text": "checking"}, {"type": "toolCall", "name": "secret"}]),
            self.turn("toolResult", "private output"),
            self.turn("assistant", [{"type": "thinking", "text": "private thought"},
                                    {"type": "text", "text": "second answer"}]),
            self.turn("user", "pending"),
        ]
        self.write()
        self.path.with_name("other.jsonl").write_text('\n'.join(json.dumps(r) for r in (
            dict(self.records[0], id="other"), self.turn("user", "unrelated"))))
        for context in (patch.object(sys, "path", [str(MOD), *sys.path]),
                        patch.dict(os.environ, {"PI_CODING_AGENT_DIR": "", "PI_CODING_AGENT_SESSION_DIR": ""})):
            context.start()
            self.addCleanup(context.stop)
        row = next(r for r in sessions.request({"op": "list", "agent": "pi"}, self.home)["rows"] if r["id"] == "my-one")
        self.row = {k: row[k] for k in ("agent", "key", "id", "cwd")}

    def turn(self, role, text):
        return {"type": "message", "message": {"role": role, "content": text}}

    def write(self):
        self.path.write_text("\n".join(map(json.dumps, self.records)), encoding="utf-8")

    def prepare(self):
        result = sessions.request({"op": "reference", **self.row}, self.home)
        self.assertNotIn("error", result)
        self.grant, self.command = result["grant"], result["command"]
        self.token = self.grant["token"]

    def activate(self):
        result = sessions.request({"op": "activate", "grants": [self.grant]}, self.home)
        self.assertEqual(result, {"ready": True})

    def query(self, *args):
        return session_ref.query(self.home, self.token, args)

    def test_local_preview_does_not_share_or_follow_new_turns(self):
        self.prepare()
        snapshot = {k: v for k, v in self.grant.items() if k != "token"}

        def show(index):
            return sessions.request({"op": "reference-preview", "snapshot": snapshot, "start": index}, self.home)

        self.records.append(self.turn("assistant", "future"))
        self.write()
        self.assertEqual(show(3)["text"], "second answer")
        self.assertTrue(show(3)["later"])
        self.assertFalse(show(4)["later"])
        self.assertIn("error", show(5))
        self.assertIn("error", show(-1))
        self.assertFalse(any(self.home.rglob("loopy-session-refs")))
        self.records[1] = self.turn("user", "rewritten")
        self.write()
        self.assertIn("error", show(4))

    def test_command_never_reads_before_send_or_outside_the_authorized_prefix(self):
        self.prepare()
        self.assertFalse((self.home / ".cache").exists())
        with self.assertRaises((session_ref.RefError, OSError)):
            self.query("info")
        self.records.append(self.turn("assistant", "a later private reply"))
        self.write()
        self.activate()
        self.activate()
        directory = session_ref._directory(self.home)
        files = list(directory.iterdir())
        self.assertEqual(len(files), 1)
        data = files[0].read_text()
        for private in ("first question", "answer", self.token, str(self.path), str(self.home)):
            self.assertNotIn(private, data)
        if os.name != "nt":
            self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
            self.assertEqual(files[0].stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.query("info")["count"], 5)
        self.assertNotIn("messages", self.query("info"))
        self.assertEqual([m["text"] for m in self.query("latest")["messages"]], ["second question", "second answer"])
        self.assertEqual([m["position"] for m in self.query("search", "ANSWER")["messages"]], [2, 4])
        self.assertEqual(self.query("read", "1", "5")["next"], 5)
        for hidden in ("secret", "unrelated", "checking", "private"):
            self.assertEqual(self.query("search", hidden)["messages"], [])
        self.assertEqual(self.query("read", "5")["messages"][0]["text"], "pending")
        for args in (("read", "0"), ("read", "6"), ("read", "3", "7"), ("list",),
                     ("latest", "20"), ("search", "  "), ("resume",), ("read", "1", "2", "-1")):
            with self.assertRaises(session_ref.RefError):
                self.query(*args)

    def test_rewrites_before_or_after_send_and_missing_sources_fail_closed(self):
        self.prepare()
        self.records[2] = self.turn("assistant", "replaced")
        self.write()
        result = sessions.request({"op": "activate", "grants": [self.grant]}, self.home)
        self.assertIn("error", result)
        self.prepare()
        self.activate()
        self.records[1] = self.turn("user", "changed")
        self.write()
        with self.assertRaises(session_ref.RefError):
            self.query("search", "changed")
        self.path.unlink()
        with self.assertRaises(session_ref.RefError):
            self.query("read", "1")

    def test_expiry_untrusted_handle_and_sibling_directories(self):
        self.prepare()
        self.activate()
        for token in ("", "../../thread", "a"*48, self.token + "0"):
            with self.assertRaises((session_ref.RefError, OSError)):
                session_ref.query(self.home, token, ["info"])
        with patch.object(time, "time", return_value=self.grant["expires"] + 1):
            with self.assertRaises(session_ref.RefError):
                self.query("info")
            self.assertIn("error", sessions.request({"op": "activate", "grants": [self.grant]}, self.home))
        self.assertIn("error", sessions.request({"op": "reference", **self.row, "id": "other"}, self.home))
        self.assertIn("error", sessions.request({"op": "reference", **self.row, "cwd": "/wrong"}, self.home))

    def test_continuation_and_unicode(self):
        self.records.append(self.turn("assistant", "😊"*4999 + " Straße 结束"))
        self.records.extend(self.turn("user", "end " + str(i)) for i in range(11))
        self.write()
        self.prepare()
        self.activate()
        a = self.query("search", "STRASSE")["messages"][0]
        self.assertIn("结束", a["text"])
        a = self.query("search", "end ")
        b = self.query("search", "end", str(a["next"]))
        self.assertEqual(len(a["messages"]), 10)
        self.assertEqual(b["messages"][-1]["text"], "end 10")
        parts, offset = [], 0
        while offset is not None:
            msg = self.query("read", "6", "6", str(offset))["messages"][0]
            parts.append(msg["text"])
            offset = msg.get("nextOffset")
        self.assertEqual("".join(parts), self.records[8]["message"]["content"])

    def test_run_the_displayed_command_in_a_clean_shell(self):
        self.prepare()
        self.activate()
        env = dict(os.environ, HOME=str(self.home), USERPROFILE=str(self.home))
        if os.name == "nt":
            args = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + self.command + " read 2"]
        else:
            self.assertEqual(Path(shlex.split(self.command)[-2]), MOD / "session_ref.py")
            args = ["/bin/sh", "-c", self.command + " read 2"]
        run = subprocess.run(args, env=env, cwd=self.home, capture_output=True, encoding="utf-8", timeout=15)
        self.assertEqual(run.returncode, 0, run.stderr + run.stdout)
        self.assertEqual(json.loads(run.stdout)["messages"][0]["text"], "first answer")
