"""Exercise the local WSL reader with disposable files and no real agent data."""
import importlib.util
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import test_timeline as timeline

ROOT = Path(__file__).resolve().parents[1]
WORKER = ROOT / "mods/loopy-sessions/read_worker.py"
spec = importlib.util.spec_from_file_location("read_worker", WORKER)
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)


@unittest.skipUnless(sys.platform == "linux", "WSL reader")
class ReadWorker(unittest.TestCase):
    def check_loopback(self):
        try:
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
        except PermissionError:
            self.skipTest("The host disallows loopback sockets")

    def test_files_are_literal_and_arguments_cannot_change_the_program(self):
        read = reader.worktree('printf "%s" "$2"')
        name = "--output=bad\n$(echo bad) 中国"
        self.assertEqual(read(["staged", name]), name)
        self.assertEqual(read(["unstaged", name, "patch"]), name)
        for bad in [["unstaged", "../outside"], ["staged", "/etc/hosts"], ["commit", "file"], [],
                    ["", "", "patch"], ["unstaged", "file", "patch", "extra"],
                    ["", "file"], ["staged", "a", "--cached"], ["staged", "a\0b"], {"op": "push"}]:
            with self.assertRaises(ValueError):
                read(bad)

    def test_real_reader_refreshes_the_file_and_refuses_unrecognized_operations(self):
        self.check_loopback()
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "file"
            target.write_text("old")
            raw = subprocess.check_output([sys.executable, "-I", "-B", "-S", WORKER, "work",
                                           'cat -- "$2"', '["unstaged","file"]'], cwd=folder, timeout=5)
            endpoint, initial = json.loads(raw)
            self.assertEqual(initial, "old")
            with socket.create_connection(("127.0.0.1", endpoint["port"]), timeout=3) as client:
                with client.makefile("rb") as stream:
                    self.assertEqual(stream.readline().decode().strip(), endpoint["hello"])
                    client.sendall((endpoint["key"] + "\n").encode())
                    target.write_text("new")
                    client.sendall(b'["unstaged","file"]\n')
                    self.assertEqual(json.loads(stream.readline()), "new")
                    client.sendall(b'["push","origin"]\n')
                    self.assertEqual(stream.readline(), b"")

    def test_stalled_command_cannot_hold_the_reader_open(self):
        with self.assertRaises(TimeoutError):
            reader.worktree("sleep 3", timeout=0.04)(["", ""])
        self.assertEqual(reader.worktree("printf ok")(["", ""]), "ok")

    def test_timeline_reads_are_confined_to_the_open_thread_and_revalidate_on_every_click(self):
        self.check_loopback()
        with tempfile.TemporaryDirectory() as folder:
            home = Path(folder)
            timeline.fixture(home, folder)
            fixture = timeline.CodexReader()
            fixture.home = home
            fixture.timings()
            raw = subprocess.check_output([sys.executable, "-I", "-B", "-S", WORKER, "timeline",
                                           timeline.THREAD, folder, '["1"]'],
                                          env={**os.environ, "CODEX_HOME": folder}, timeout=5)
            endpoint, steps = json.loads(raw)
            self.assertIn("+change", str(steps))
            self.assertNotIn("output", str(steps))
            with socket.create_connection(("127.0.0.1", endpoint["port"]), timeout=3) as client:
                with client.makefile("rb") as stream:
                    self.assertEqual(stream.readline().decode().strip(), endpoint["hello"])
                    client.sendall((endpoint["key"] + "\n").encode())

                    def query(*ids):
                        client.sendall((json.dumps(ids) + "\n").encode())
                        return json.loads(stream.readline())

                    self.assertEqual(query("1", "4"), "output\nExit code 0")
                    self.assertIsNone(query("11", "4"))
                    self.assertIsNone(query(timeline.OTHER, "1"))
                    self.assertIsNone(query("resume"))
                    with sqlite3.connect(home / "state_5.sqlite") as db:
                        db.execute("UPDATE threads SET archived=1")
                    db.close()
                    self.assertIsNone(query("1", "4"))
                    client.sendall(b'{"op":"work"}\n')
                    self.assertEqual(stream.readline(), b"")

    def test_bad_key_or_idle_disconnect_never_runs_another_read(self):
        self.check_loopback()
        for key in (b"wrong\n", b"secret\n"):
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                listener.listen(1)
                with socket.create_connection(listener.getsockname(), timeout=2) as client:
                    client.sendall(key)
                    try:
                        reader.serve(listener, {"hello": "ready", "key": "secret"}, self.fail, idle=0.025)
                    except TimeoutError:
                        self.assertEqual(key, b"secret\n")
                    self.assertEqual(client.recv(64), b"ready\n")
                    self.assertEqual(client.recv(64), b"")
