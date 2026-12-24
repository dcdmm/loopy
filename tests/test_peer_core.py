"""Opt in with LOOPY_TEST_HC=1. Only Python stand-ins run inside the test core."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import uuid


HERE = Path(__file__).resolve()
TOOL = HERE.parents[1] / "mods/loopy-sessions/peers.py"
PYTHON_FLAGS = ("-I", "-B", "-S", "-X", "utf8")


def publish(name, data):
    pending = name.with_suffix(".tmp")
    pending.write_text(json.dumps(data), encoding="utf-8")
    pending.replace(name)


def wait_for(check, timeout=10):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        value = check()
        if value:
            return value
        time.sleep(0.05)
    raise TimeoutError(f"Timed out waiting for {check}")


def report(agent, state):
    print(f"\033]7501;state={state}:app={agent}\007", end="", flush=True)


def receive():
    # Enter submits a paste. Embedded newlines in the instructions and
    # request must reach the same user message, even across PTY reads.
    data = bytearray()
    while True:
        char = os.read(0, 1)
        if not char:
            raise EOFError()
        if char in (b"\r", b"\n") and data.endswith(b"\033[201~"):
            return data.removeprefix(b"\033[200~").removesuffix(b"\033[201~").decode()
        data.extend(char)


def fixture(agent, session, scenario):
    import tty

    home = Path.cwd()
    if (not session.startswith("loopy-test-") or session != os.environ.get("HC_SESSION")
            or home != Path.home() or home.name != session or not os.environ.get("HC_TERMINAL_ID")):
        raise RuntimeError("Refusing to run outside the disposable core")
    tty.setraw(0)
    print("\033[?2004h", end="", flush=True)
    app = "antigravity" if agent == "agy" else agent
    report(app, "idle")
    if scenario == "completed":
        report(app, "working")
        time.sleep(0.15)
        report(app, "done")
    publish(home / f"{agent}.json", os.environ["HC_TERMINAL_ID"])
    if scenario in ("multi", "completed"):
        message = receive()
        report(app, "working")
        publish(home / f"{agent}.inbox", message)
        time.sleep(0.15)
        report(app, "done")
    elif agent == "codex" and scenario == "direct":
        for action in ("list", "send", "ask"):
            request = home / f"{action}.request"
            wait_for(request.exists, 60)
            args = json.loads(request.read_text())
            # Inherit the caller's actual terminal identity. Never inject it
            # into the environment of a tool running outside the terminal.
            run = subprocess.run([Path(sys.executable).resolve(), *PYTHON_FLAGS, TOOL, *args],
                                 stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=45)
            publish(home / f"{action}.result", [run.returncode, run.stdout, run.stderr])
    elif agent == "codex":
        # Ordinary Codex without --no-daemon. It can author a question, but
        # never launches peers.py or hc. Only the desktop transports it.
        sid = str(uuid.uuid4())
        log = home / ".codex/sessions" / f"rollout-{sid}.jsonl"
        log.parent.mkdir(parents=True)
        with log.open("x", encoding="utf-8") as stream:
            meta = {"id": sid, "cwd": str(home)}
            print(json.dumps({"type": "session_meta", "payload": meta}), file=stream)
            for answer in ("请核查 " + uuid.uuid4().hex, "已收到"):
                message = receive()
                report(agent, "working")
                time.sleep(0.15)
                for role, text in (("user_message", message), ("agent_message", answer)):
                    print(json.dumps({"type": "event_msg", "payload": {"type": role, "message": text}}),
                          file=stream, flush=True)
                report(agent, "done")
    else:
        sid = str(uuid.uuid4())
        log = home / ".pi/agent/sessions/project" / f"day_{sid}.jsonl"
        log.parent.mkdir(parents=True)
        with log.open("x", encoding="utf-8") as stream:
            print(json.dumps({"type": "session", "id": sid, "cwd": str(home)}), file=stream)
            for state in (("idle", "done") if scenario == "direct" else ("done",)):
                message = receive()
                report("pi", "working")
                time.sleep(0.15)
                for role, content in (("user", message), ("assistant", "公开答复 " + uuid.uuid4().hex)):
                    print(json.dumps({"type": "message", "message": {"role": role, "content": content}}),
                          file=stream, flush=True)
                report("pi", state)
    signal.pause()


@unittest.skipUnless(sys.platform.startswith("linux") and os.environ.get("LOOPY_TEST_HC") == "1",
                     "requires Linux and LOOPY_TEST_HC=1")
class PeerCoreTest(unittest.TestCase):
    def cli(self, *args):
        run = subprocess.run([self.hc, *args], cwd=self.home, env=self.env, stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, timeout=15)
        self.assertEqual(run.returncode, 0, run.stderr)
        return json.loads(run.stdout)

    def verify_core(self):
        self.assertTrue(self.core_id and any(
            self.core_id in path.read_text() for path in (self.home / "state").rglob("core.json")
        ), "Refusing to control an unverified core")

    def stop(self):
        self.verify_core()
        self.cli("server", "stop", "--json")

    def setUp(self):
        binary = shutil.which("hc")
        self.assertIsNotNone(binary, "Install hc to run this optional test")
        self.hc = Path(binary).absolute()
        scratch = tempfile.TemporaryDirectory(prefix="loopy-test-", dir="/tmp")
        self.addCleanup(scratch.cleanup)
        self.home = Path(scratch.name)
        # No inherited HC_SOCKET, login environment or agent store overrides.
        self.env = {"HOME": str(self.home), "HC_SESSION": self.home.name,
                    "PATH": f"{self.hc.parent}:/usr/bin:/bin", "LANG": "C.UTF-8", "SHELL": "/bin/sh"}
        for field in ("STATE", "CONFIG", "DATA", "CACHE", "RUNTIME"):
            path = self.home / field.lower()
            path.mkdir(mode=0o700)
            self.env[f"XDG_{field}_" + ("DIR" if field == "RUNTIME" else "HOME")] = str(path)
        state = self.cli("server", "start", "--json")
        self.core_id = state["core"]["id"]
        self.verify_core()
        self.assertEqual(state["live"], 0)
        self.addCleanup(self.stop)

    def launch(self, agent, scenario="direct"):
        fake = self.home / agent
        fake.symlink_to(sys.executable)
        self.cli("run", "--bg", "--no-parent", "--cwd", self.home, "--json", "--",
                 fake, *PYTHON_FLAGS, HERE, "--fixture", agent, self.home.name, scenario)
        ready = self.home / f"{agent}.json"
        wait_for(ready.exists)
        address = json.loads(ready.read_text())
        term = self.in_state(address, "done" if scenario == "completed" else "idle")
        self.assertFalse(term.get("parent"))
        fg_pid = (term.get("foreground") or {}).get("pid") or term["pid"]
        return f"{address}.{agent}.{term['pid']}.{term['created_ms']}.{fg_pid}"

    def in_state(self, address, state):
        def check():
            term = self.cli("get", "--json", address)
            return term if (term.get("status") or {}).get("state") == state else None
        return wait_for(check)

    def call(self, source, action, *args):
        publish(self.home / f"{action}.request", [source, action, *args])
        result = self.home / f"{action}.result"
        wait_for(result.exists, 50)
        code, stdout, stderr = json.loads(result.read_text())
        self.assertEqual(code, 0, stderr)
        return json.loads(stdout)

    def replies(self, token, since):
        request = {"op": "delegation-replies", "since": since, "token": token,
                   "worker": {"agent": "pi"}, "supervisor": {"agent": "codex"}}
        run = subprocess.run([sys.executable, *PYTHON_FLAGS, TOOL.with_name("sessions.py"), json.dumps(request)],
                             cwd=self.home, env=self.env, stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, timeout=15)
        self.assertEqual(run.returncode, 0, run.stderr)
        return json.loads(run.stdout)

    def test_list_send_and_ask_independent_agents(self):
        source, target = self.launch("codex"), self.launch("pi")
        listing = self.call(source, "list")
        self.assertEqual(listing["self"]["ref"], source)
        self.assertEqual([p["ref"] for p in listing["peers"]], [target])

        sent = self.call(source, "send", target, "--", "仅通知，不用回复")
        self.assertTrue(sent["delivered"])
        log, = (self.home / ".pi/agent/sessions/project").glob("*.jsonl")
        wait_for(lambda: len(log.read_text().splitlines()) == 3)
        self.in_state(target.split(".")[0], "idle")
        token, since = uuid.uuid4().hex, time.time_ns() // 1_000_000
        reply = self.call(source, "ask", "--request-id", token, target, "--", "请给出检查结果")
        first, old, question, final = [json.loads(s)["message"] for s in log.read_text().splitlines()[1:]]
        self.assertIn("仅通知，不用回复", first["content"])
        self.assertIn("请给出检查结果", question["content"])
        self.assertRegex(reply["request"], r"^[0-9a-f]{32}$")
        self.assertNotEqual(reply["request"], token)
        self.assertIn(f"[Loopy request {token}]\n[Loopy request {reply['request']}]",
                      "\n".join(question["content"].splitlines()))
        self.assertEqual((reply["from"], reply["to"]), (sent["to"], sent["from"]))
        self.assertNotEqual(reply["answer"], old["content"])
        self.assertEqual(reply["answer"], final["content"])
        # The direct Codex stand-in never writes its own transcript.
        self.assertEqual(self.replies(token, since), {
            "worker": {"found": True, "text": final["content"], "truncated": False},
            "supervisor": {"found": False},
        })

    def test_desktop_relay_without_no_daemon(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "Install Node.js to run the desktop relay test")
        source, target = self.launch("codex", "relay"), self.launch("pi", "relay")
        task = "只给发起方的背景 " + uuid.uuid4().hex
        token, since = uuid.uuid4().hex, time.time_ns() // 1_000_000
        run = subprocess.run([node, HERE.parent / "helpers/peer-relay.mjs", sys.executable, source, target, task, token],
                             cwd=self.home, env=self.env, stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, timeout=45)
        self.assertEqual(run.returncode, 0, run.stderr)
        codex, = (self.home / ".codex/sessions").glob("*.jsonl")
        pi, = (self.home / ".pi/agent/sessions/project").glob("*.jsonl")
        # The last leg submits for review without waiting for a summary.
        wait_for(lambda: len(codex.read_text().splitlines()) == 5)
        start, question, returned, summary = [json.loads(s)["payload"]["message"]
                                              for s in codex.read_text().splitlines()[1:]]
        received, answer = [json.loads(s)["message"]["content"] for s in pi.read_text().splitlines()[1:]]
        self.assertIn(task, start)
        self.assertNotIn(token, start)
        self.assertNotIn(task, received)
        self.assertIn(f"[Loopy request {token}]", received)
        self.assertIn(question, received)
        self.assertIn(f"[Loopy review {token}]", returned)
        self.assertIn("[Loopy result from pi " + target.split(".")[0] + "]", returned)
        self.assertIn(answer, returned)
        self.assertNotIn(question, returned)
        self.assertEqual(self.replies(token, since), {
            "worker": {"found": True, "text": answer, "truncated": False},
            "supervisor": {"found": True, "text": summary, "truncated": False},
        })

    def test_add_to_agent_delivers_the_same_draft_only_to_selected_terminals(self):
        self.broadcast("text")

    def test_mixed_draft_delivers_the_preview_to_each_selected_terminal(self):
        self.broadcast("attachments")

    def test_add_to_agent_accepts_completed_pi_and_agy(self):
        self.broadcast("completed")

    def broadcast(self, mode):
        node = shutil.which("node")
        self.assertIsNotNone(node, "Install Node.js to run the multi-recipient test")
        agents = ("pi", "claude", "agy") if mode == "completed" else ("codex", "claude", "pi")
        refs = [self.launch(agent, "completed" if mode == "completed" and agent != "claude" else "multi")
                for agent in agents]
        addresses = [ref.split(".")[0] for ref in refs]
        self.assertEqual(len(set(addresses)), 3)
        untouched = self.in_state(addresses[1], "idle")
        draft = "--检查 $HOME && 你好\n只读复核 ✅ " + uuid.uuid4().hex
        self.verify_core()
        run = subprocess.run([node, HERE.parent / "helpers/peer-multi.mjs", *refs, draft, mode],
                             cwd=self.home, env=self.env, stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, timeout=45)
        self.assertEqual(run.returncode, 0, run.stderr)
        if mode == "attachments":
            draft += "\n\nReference material\n\nFolder · /repo/src\n\nTerminal · t1\n```\ncheck\n失败\n```"
        for agent in (agents[0], agents[2]):
            inbox = self.home / f"{agent}.inbox"
            wait_for(inbox.exists)
            self.assertEqual(json.loads(inbox.read_text()), draft)
        self.assertFalse((self.home / "claude.inbox").exists())
        self.assertEqual(self.in_state(addresses[1], "idle")["turn"], untouched["turn"])


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fixture"]:
        fixture(*sys.argv[2:])
    else:
        unittest.main()
