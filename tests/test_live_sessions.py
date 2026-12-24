"""Live-session routing with synthetic processes and isolated agent stores."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location(
    "live_sessions", Path(__file__).resolve().parents[1] / "mods/loopy-sessions/live_sessions.py")
live = importlib.util.module_from_spec(SPEC)
with patch.object(sys, "path", [str(Path(SPEC.origin).parent), *sys.path]):
    SPEC.loader.exec_module(live)
FIRST = "aaaad100-0001-4432-b121-123456780000"
SECOND = "bbbbd200-0001-4432-b121-123456780000"


class LiveSessionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.proc = self.home / "proc"
        self.cwd = str(self.home / "project")
        self.path = self.home / "pi saved.jsonl"
        for change in (patch.object(live, "_PROC", self.proc),
                       patch.dict(os.environ, {"CODEX_HOME": "", "CLAUDE_CONFIG_DIR": "",
                                               "PI_CODING_AGENT_DIR": "", "PI_CODING_AGENT_SESSION_DIR": ""})):
            change.start()
            self.addCleanup(change.stop)

    def locate(self, agent, *rows):
        return live.locate(agent, FIRST, self.path, self.cwd, rows, home=self.home)

    def running(self, *rows):
        return live.running(rows, home=self.home)

    def save(self, name, record):
        file = self.home / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(json.dumps(record), encoding="utf-8")

    def test_direct_argv_from_foreground_or_root_on_both_platforms(self):
        for agent, argv in [
            ("codex", ["/usr/bin/codex", "--no-daemon", "resume", FIRST]),
            ("codex", ["node.exe", r"C:\Tools\codex.js", "resume", FIRST]),
            ("claude", ["claude.cmd", "--resume", FIRST]),
            ("pi", ["pi", "--session", str(self.path)]),
            ("agy", ["agy.exe", "--conversation", FIRST]),
            ("agy", ["agy", "--conversation=" + FIRST]),
        ]:
            with self.subTest(agent=agent, argv=argv):
                a = dict(address="t1", foreground={"argv": argv})
                b = dict(address="t2", argv=argv)
                self.assertEqual(self.locate(agent, a), {"address": "t1"})
                self.assertEqual(self.locate(agent, b), {"address": "t2"})
                self.assertEqual(self.locate(agent, a, b), {"ambiguous": True})
        pi = dict(address="t1", argv=["pi", "--session", "C:/Tmp/one.jsonl"])
        self.assertEqual(live.locate("pi", FIRST, r"c:\tmp\one.jsonl", self.cwd, [pi], home=self.home),
                         {"address": "t1"})

    def test_running_maps_distinct_agents_only_and_rejects_collisions(self):
        a = dict(address="t1", foreground={"argv": ["node.exe", "codex.js", "resume", FIRST]})
        b = dict(address="t2", agent="agy", argv=["agy", "--conversation=" + FIRST])
        c = dict(address="t3", argv=["claude", "--resume", FIRST])
        d = dict(address="t4", argv=["pi", "--session", "test_2"])
        self.assertEqual(self.running(a, b, c, d), {
            "t1": {"agent": "codex", "id": FIRST},
            "t2": {"agent": "agy", "id": FIRST},
            "t3": {"agent": "claude", "id": FIRST},
            "t4": {"agent": "pi", "id": "test_2"},
        })
        self.assertEqual(self.running(a, dict(a, address="t5"), b, c, dict(c, address="t2")), {})
        self.assertEqual(self.running(dict(c, state="dead"), dict(a, address="remote/t1"),
                                      dict(d, agent="codex"), dict(b, argv=["echo", "agy", "-r", FIRST])), {})

    def test_running_pi_uses_a_verified_header_in_the_local_store(self):
        def row(path):
            return dict(address="t1", argv=["pi", "--session", str(path)])

        path = self.home / ".pi/agent/sessions/work" / "renamed 中文.jsonl"
        record = {"type": "session", "id": FIRST, "cwd": self.cwd}
        self.save(path, record)
        with path.open("a", encoding="utf-8") as out:
            print("", json.dumps({"type": "message", "message": {"role": "user", "content": "hello"}}), sep="\n", file=out)
        self.assertEqual(self.running(row(path)), {"t1": {"agent": "pi", "id": FIRST}})
        self.assertEqual(self.running(row(path.with_name(SECOND + ".jsonl"))), {})
        self.path.write_bytes(path.read_bytes())
        with patch.object(live.json_store, "read", side_effect=AssertionError("outside Pi store")):
            self.assertEqual(self.running(row(self.path)), {})
        if os.name != "nt":
            link = path.with_name("linked.jsonl")
            link.symlink_to(self.path)
            self.assertEqual(self.running(row(link)), {})
        with patch.dict(os.environ, {"PI_CODING_AGENT_SESSION_DIR": str(self.home)}):
            self.assertEqual(self.running(row(self.path)), {"t1": {"agent": "pi", "id": FIRST}})
            self.assertEqual(self.running(row(path)), {})

    def test_never_treat_prompts_shell_source_or_remote_rows_as_launches(self):
        base = dict(address="t1", agent="codex", argv=["codex", "resume", FIRST])
        for override in (dict(address="remote/t1"), dict(state="exited"), dict(agent="claude"),
                         dict(argv=["echo", "codex", "resume", FIRST]),
                         dict(argv=["bash", "-c", "codex resume " + FIRST]),
                         dict(argv=["codex", "Please", "resume", FIRST]),
                         dict(foreground={"argv": ["codex", "resume", SECOND]})):
            self.assertEqual(self.locate("codex", {**base, **override}), {})

    def test_codex_shared_daemon_requires_unique_index_title_agent_and_directory(self):
        name = "Fix navigation"
        index = self.home / ".codex/session_index.jsonl"
        index.parent.mkdir()

        def names(a, b):
            with index.open("w", encoding="utf-8") as out:
                for thread, title in [(FIRST, "previous title"), (SECOND, name), (FIRST, a), (SECOND, b)]:
                    print(json.dumps(dict(id=thread, thread_name=title)), file=out)

        row = dict(address="t3", agent="codex", title="✶ " + name + " | project", cwd=self.cwd)
        names(name, "Another task")
        self.assertEqual(self.locate("codex", row), {"address": "t3"})
        other = dict(row, address="t4", title="Another task")
        with patch.object(live, "_codex_index", wraps=live._codex_index) as scan:
            self.assertEqual(self.running(row, other), {
                "t3": {"agent": "codex", "id": FIRST, "cwd": self.cwd},
                "t4": {"agent": "codex", "id": SECOND, "cwd": self.cwd},
            })
            scan.assert_called_once()
        self.assertEqual(self.running(row, dict(row, address="t4")), {})
        self.assertEqual(self.running(dict(row, cwd=None)), {})
        self.assertEqual(self.locate("codex", row, dict(row, address="t4")), {"ambiguous": True})
        self.assertEqual(self.locate("codex", dict(row, cwd="/different")), {})
        self.assertEqual(self.locate("codex", dict(row, agent="shell")), {})
        self.assertEqual(self.locate("codex", dict(row, title="previous title")), {})
        names(name, name)
        self.assertEqual(self.locate("codex", row), {"ambiguous": True})
        self.assertEqual(self.running(row), {})
        names("继续", "Other")
        self.assertEqual(self.locate("codex", dict(row, title="继续")), {"ambiguous": True})
        self.assertEqual(self.running(dict(row, title="继续")), {})

    def test_pi_uses_conversation_id_not_pipe_nonce_and_rejects_stale_pids(self):
        name = ".pi/agent/loopy-timeline/t5.json"
        row = dict(address="t5", agent="pi")
        with patch.object(live, "_foreground", return_value={100}):
            self.save(name, dict(pid=100, session=FIRST))
            self.assertEqual(self.locate("pi", row), {})
            self.save(name, dict(pid=999, session=SECOND, conversationId=FIRST))
            self.assertEqual(self.locate("pi", row), {})
            self.save(name, dict(pid=100, session=SECOND, conversationId=FIRST))
            self.assertEqual(self.locate("pi", row), {"address": "t5"})
            self.save(name, dict(pid=100, session=FIRST, conversationId=SECOND))
            self.assertEqual(self.locate("pi", dict(row, argv=["pi", "--session", str(self.path)])), {})
            self.assertEqual(self.running(dict(row, argv=["pi", "--session", FIRST])),
                             {"t5": {"agent": "pi", "id": SECOND}})

    def test_claude_checks_process_creation_time_and_current_session(self):
        row = dict(address="t1", agent="claude-code")
        with patch.object(live, "_foreground", return_value={123}), patch.object(live, "_start", return_value="456"):
            for pid, start, sid, result in [(123, "456", FIRST, {"address": "t1"}),
                                            (123, "789", FIRST, {}), (999, "456", FIRST, {}),
                                            (123, "456", SECOND, {})]:
                self.save(".claude/sessions/123.json", dict(pid=pid, sessionId=sid, procStart=start))
                self.assertEqual(self.locate("claude", row), result)
                self.assertEqual(self.running(row), {"t1": {"agent": "claude", "id": sid}}
                                 if pid == 123 and start == "456" else {})

    @unittest.skipUnless(os.name == "nt", "Windows process metadata")
    def test_windows_reads_the_test_process_creation_time(self):
        self.assertGreater(int(live._start(os.getpid())), 0)

    def process(self, pid, exe, children="", group=88):
        root = self.proc / str(pid)
        task = root / "task" / str(pid)
        task.mkdir(parents=True)
        (root / "fd").mkdir()
        (root / "exe").symlink_to("/usr/bin/" + exe)
        # Include a literal ')' in comm. Foreground group 88, session 25.
        (root / "stat").write_text(f"{pid} (cpu ) test) S 1 {group} 25 901 88 " + "0 " * 13 + "456")
        (task / "children").write_text(children)
        return root / "fd"

    @unittest.skipIf(os.name == "nt", "WSL process metadata")
    def test_only_foreground_open_locks_count_and_session_changes_override_argv(self):
        self.process(25, "bash", group=25)
        self.process(88, "node", children="100 110")
        foreground = self.process(100, "codex")
        background = self.process(110, "codex", group=110)
        row = dict(address="t1", pid=25, agent="codex", foreground={"pid": 88})
        store = self.home / ".codex/thread-writer-locks"
        store.mkdir(parents=True)
        marker = store / (FIRST + ".lock")
        marker.touch()
        (background / "9").symlink_to(marker)
        (foreground / "8").symlink_to(self.home / marker.name)
        self.assertEqual(self.locate("codex", row), {})
        (foreground / "7").symlink_to(store / (SECOND + ".lock"))
        self.assertEqual(self.locate("codex", dict(row, argv=["codex", "resume", FIRST])), {})
        (foreground / "6").symlink_to(marker)
        self.assertEqual(self.locate("codex", row), {"ambiguous": True})
        self.assertEqual(self.running(row), {})
        (foreground / "7").unlink()
        self.assertEqual(self.locate("codex", row), {"address": "t1"})
        self.assertEqual(self.running(row), {"t1": {"agent": "codex", "id": FIRST}})

    @unittest.skipIf(os.name == "nt", "WSL process metadata")
    def test_agy_self_update_preserves_the_foreground_session_only(self):
        self.process(25, "bash", group=25)
        old = "agy.1798093336819217522.old"
        foreground = self.process(88, old, children="100")
        child = self.process(100, "agy")
        marker = self.home / ".gemini/antigravity-cli/presence"
        marker.mkdir(parents=True)
        for sid in (FIRST, SECOND):
            (marker / (sid + ".lock")).touch()
        row = dict(address="tc", pid=25, agent="agy", foreground={"pid": 88, "name": "agy"})
        proc = foreground.parent
        (proc / "comm").write_bytes(b"agy\n")
        self.assertEqual(self.running(row), {})
        (foreground / "9").symlink_to(marker / (FIRST + ".lock"))
        self.assertEqual(self.running(row), {"tc": {"agent": "agy", "id": FIRST}})
        self.assertEqual(self.locate("agy", row), {"address": "tc"})
        # The running CLI itself owns the lock. Its children must not
        # supply a second identity after the updater renames the binary.
        (child / "8").symlink_to(marker / (SECOND + ".lock"))
        self.assertEqual(self.running(row), {"tc": {"agent": "agy", "id": FIRST}})
        (child / "8").unlink()
        for name, comm, expected in [
            (old + " (deleted)", "agy", True), ("agy (deleted)", "agy", True),
            (old, "bash", False), ("agy.123.old", "agy", False),
            ("other." + old, "agy", False), (old + ".bak", "agy", False),
        ]:
            with self.subTest(name=name, comm=comm):
                (proc / "exe").unlink()
                (proc / "exe").symlink_to("/usr/bin/" + name)
                (proc / "comm").write_bytes((comm + "\n").encode())
                self.assertEqual(bool(self.running(row)), expected)
        self.assertIsNone(live._resume([old, "--conversation", FIRST]))

    @unittest.skipIf(os.name == "nt", "WSL process metadata")
    def test_agy_presence_must_be_held_by_the_foreground_process(self):
        self.process(25, "bash", group=25)
        foreground = self.process(88, "agy")
        row = dict(address="tc", pid=25, agent="antigravity")
        path = self.home / ".gemini/antigravity-cli/presence" / (FIRST + ".lock")
        path.parent.mkdir(parents=True)
        path.touch()
        self.assertEqual(self.locate("agy", row), {})
        (foreground / "9").symlink_to(path)
        self.assertEqual(self.locate("agy", row), {"address": "tc"})
        self.assertEqual(self.running(row), {"tc": {"agent": "agy", "id": FIRST}})
        with patch.object(live, "_foreground", side_effect=[{88}, set()]):
            self.assertEqual(self.locate("agy", row), {})
        with patch.object(live, "_foreground", side_effect=[{88}, set()]):
            self.assertEqual(self.running(row), {})
