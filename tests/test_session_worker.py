"""The private list connection never handles launch or terminal commands."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

MOD = Path(__file__).resolve().parents[1] / "mods/loopy-sessions"
with patch.object(sys, "path", [str(MOD), *sys.path]):
    import list_worker
    import sessions


class SessionWorkerTests(unittest.TestCase):
    def setUp(self):
        try:
            with socket.socket() as check:
                check.bind(("127.0.0.1", 0))
        except PermissionError:
            self.skipTest("The host disallows loopback sockets")
        modules = patch.object(sys, "path", [str(MOD), *sys.path])
        modules.start()
        self.addCleanup(modules.stop)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name).resolve()
        self.logs = self.home / ".pi" / "agent" / "sessions"
        self.logs.mkdir(parents=True)
        self.env = {key: "" for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR",
                                        "PI_CODING_AGENT_SESSION_DIR")}
        self.env.update(HOME=str(self.home), USERPROFILE=str(self.home))
        isolated = patch.dict(os.environ, self.env)
        isolated.start()
        self.addCleanup(isolated.stop)

    def connect(self, port, hello):
        link = socket.create_connection(("127.0.0.1", port), timeout=3)
        self.addCleanup(link.close)
        reader = link.makefile("rb")
        self.addCleanup(reader.close)
        self.assertEqual(reader.readline(), (hello + "\n").encode())
        return link, reader

    def test_worker_start_failure_still_returns_the_ordinary_first_page(self):
        script = """
import runpy, subprocess, sys
def unavailable(*args, **kwargs):
    raise PermissionError
subprocess.Popen = unavailable
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""
        req = {"op": "list", "agent": "pi", "reuse": True}
        output = subprocess.check_output([sys.executable, "-I", "-B", "-S", "-X", "utf8", "-c", script,
                                          MOD / "sessions.py", json.dumps(req)], cwd=self.home, timeout=10)
        self.assertEqual(json.loads(output), sessions.request(req, self.home))

    def test_real_launch_reads_only_the_generated_store_and_rechecks_changes(self):
        path = self.logs / "one.jsonl"
        def write(prompt):
            path.write_text(json.dumps({"type": "session", "id": "one", "cwd": str(self.home)}) + "\n" +
                            json.dumps({"type": "message", "message": {"role": "user", "content": prompt}}))
        write("第一条")
        req = {"op": "list", "reuse": True}
        output = subprocess.check_output([sys.executable, "-I", "-B", "-S", "-X", "utf8", MOD / "sessions.py",
                                          json.dumps(req)], cwd=self.home, timeout=10)
        first = json.loads(output)
        endpoint = first.pop("worker")
        self.assertEqual(first, sessions.request(req, self.home))
        link, reader = self.connect(endpoint["port"], endpoint["hello"])
        link.sendall((endpoint["key"] + "\n").encode())
        latest = {"op": "latest", "rows": first["rows"]}
        link.sendall((json.dumps(latest) + "\n").encode())
        self.assertEqual(json.loads(reader.readline()), sessions.request(latest, self.home))
        preview = dict(first["rows"][0], op="preview", query="第一")
        link.sendall((json.dumps(preview) + "\n").encode())
        self.assertEqual(json.loads(reader.readline()), sessions.request(preview, self.home))
        ref = dict(first["rows"][0], op="reference")
        link.sendall((json.dumps(ref) + "\n").encode())
        prepared = json.loads(reader.readline())
        self.assertEqual(prepared["grant"]["count"], 1)
        self.assertFalse(any(self.home.rglob("loopy-session-refs")))
        for query in ("第一条", "does not match", "最后一条"):
            if query == "最后一条":
                write(query)
            request = {"op": "list", "query": query}
            link.sendall((json.dumps(request, ensure_ascii=False) + "\n").encode())
            self.assertEqual(json.loads(reader.readline()), sessions.request(request, self.home))
        link.sendall((json.dumps(preview) + "\n").encode())
        self.assertEqual(json.loads(reader.readline())["messages"][0]["text"], "最后一条")
        link.sendall(b'{"op":"running"}\n')
        self.assertEqual(reader.read(), b"")

    def test_wrong_key_and_idle_expiry_end_the_connection(self):
        for key in ("bad", "ok"):
            with self.subTest(key=key), socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                listener.listen(1)
                port = listener.getsockname()[1]
                def handle():
                    try:
                        list_worker.serve(listener, self.home, {"hello": "test", "key": "ok"}, idle=.1)
                    except socket.timeout:
                        pass
                worker = threading.Thread(target=handle, daemon=True)
                worker.start()
                link, reader = self.connect(port, "test")
                link.sendall((key + "\n").encode())
                self.assertEqual(reader.read(), b"")
                worker.join(2)
                self.assertFalse(worker.is_alive())
                self.assertEqual(listener.fileno(), -1)

    def test_cancel_frame_handles_read_ahead_and_never_adds_a_reply(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            worker = threading.Thread(target=list_worker.serve,
                                      args=(listener, self.home, {"hello": "ready", "key": "ok"}), daemon=True)
            worker.start()
            link, reader = self.connect(port, "ready")
            search = {"op": "list", "query": "old", "cancel": "00112233-4455-6677-8899-001122334455"}
            link.sendall(b"ok\n" + json.dumps(search).encode() + b'\n\n{"op":')
            self.assertEqual(json.loads(reader.readline()), {"rows": [], "cancelled": True})
            link.sendall(b'"list"}\n')
            self.assertIn("stamp", json.loads(reader.readline()))
            # A late signal preceding a fresh request does not cancel it.
            link.sendall(b"\n" + json.dumps(search).encode() + b"\n")
            self.assertNotIn("cancelled", json.loads(reader.readline()))
            link.shutdown(socket.SHUT_WR)
            worker.join(2)
            self.assertFalse(worker.is_alive())
