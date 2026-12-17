"""Exercise project attribution without starting agents or making any requests."""
import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROJECTS = ROOT / "mods" / "loopy-projects"


class ResourceTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "nt" or sys.platform.startswith("linux"), "Windows/WSL")
    def test_descendant_listener_and_memory_belong_only_to_its_project(self):
        # Isolate a root, a listening child and a sibling belonging to another
        # project. The sockets listen on loopback and never accept connections.
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / "listener.py"
            script.write_text(
                "import socket,sys\n"
                "s = socket.socket()\n"
                "s.bind(('127.0.0.1', 0))\n"
                "s.listen(1)\n"
                "print(s.getsockname()[1], flush=True)\n"
                "sys.stdin.readline()\n",
                encoding="utf-8",
            )
            try:
                other = socket.socket()
            except PermissionError:
                self.skipTest("test environment disallows local sockets")
            with other:
                other.bind(("127.0.0.1", 0))
                other.listen(1)
                parent = (
                    "import subprocess, sys\n"
                    "subprocess.run([sys.executable, '-B', sys.argv[1]], check=True)\n"
                )
                with subprocess.Popen([sys.executable, "-B", "-c", parent, str(script)],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
                    try:
                        port = int(process.stdout.readline())
                        if os.name == "nt":
                            code = (PROJECTS / "resources.ps1").read_text(encoding="utf-8")
                            cmd = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                                   "& { " + code + "\n} -Roots @(" + str(process.pid) + ")"]
                        else:
                            cmd = [sys.executable, "-I", "-B", "-S", str(PROJECTS / "resources.py"), str(process.pid)]
                        info = json.loads(subprocess.check_output(cmd, timeout=15))
                        self.assertEqual(info["ports"], [port])
                        self.assertGreater(info["memory"], 0)
                        self.assertGreaterEqual(info["cpu"], 0)
                    finally:
                        process.stdin.close()
                        process.wait(timeout=5)
