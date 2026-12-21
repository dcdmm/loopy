"""Read synthetic CLI transcripts only. No installed clients or accounts required."""

import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("json_store", Path(__file__).parents[1] / "mods/loopy-sessions/json_store.py")
store = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(store)
SID = "01234567-89ab-cdef-0123-456789abcdef"


def text(value):
    return {"type": "text", "text": value}


def item(kind, value, **attrs):
    return {"type": "event_msg", "payload": {"type": "item_completed", "item": {
        "type": kind, "content": [text(value)], **attrs,
    }}}


def message(role, content, **attrs):
    return {"type": "message", "message": {"role": role, "content": content}, **attrs}


class SessionLogs(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.cwd = str(self.home / "a 项目")
        self.codex = self.home / ".codex/sessions/2026/01/01" / f"rollout-2026-01-01-{SID}.jsonl"
        self.claude = self.home / ".claude/projects/workspace" / f"{SID}.jsonl"
        self.pi = self.home / ".pi/agent/sessions/--project--" / f"2026-02-01_{SID}.jsonl"
        self.meta = {"type": "session_meta", "payload": {"id": SID, "cwd": self.cwd, "source": "cli"}}
        self.header = {"type": "session", "id": SID, "cwd": self.cwd}
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        for key in ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"]:
            os.environ.pop(key, None)

    def write(self, path, *rows):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"\n".join(line if isinstance(line, bytes) else json.dumps(
            line, ensure_ascii=False).encode() for line in rows))

    def test_new_codex_prefers_completed_events_to_hidden_and_duplicate_inputs(self):
        self.write(self.codex, self.meta, {"type": "event_msg", "payload": {"type": "thread_settings_applied"}},
                   {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [text("injected")]}},
                   item("UserMessage", "<environment_context>hidden"),
                   item("UserMessage", "Start\n  here"), item("AgentMessage", "working", phase="commentary"),
                   item("UserMessage", "<send_user_message_question_reply>internal"),
                   item("CommandExecution", "secret"), item("Reasoning", "thinking"),
                   item("AgentMessage", "完成 Find ME", phase="final_answer"),
                   {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [text("duplicate")]}})
        self.assertEqual(list(store.candidates("codex", self.home)), [self.codex])
        self.assertEqual(store.read("codex", self.codex),
                         {"id": SID, "cwd": self.cwd, "title": "Start here", "messages": []})
        self.assertEqual(store.read("codex", self.codex, full=True)["messages"], [
            {"role": "user", "text": "Start\n  here"}, {"role": "assistant", "text": "完成 Find ME"},
        ])
        for query in ["injected", "hidden", "secret", "working", "duplicate", "thinking", "internal"]:
            self.assertIsNone(store.search("codex", self.codex, query))
        self.assertEqual(store.search("codex", self.codex, "find me"), "完成 Find ME")

    def test_legacy_codex_and_response_only_fallback(self):
        self.write(self.codex, self.meta, {"type": "event_msg", "payload": {"type": "user_message", "message": "one"}},
                   {"type": "event_msg", "payload": {"type": "agent_message", "message": "two"}})
        self.assertEqual([m["text"] for m in store.read("codex", self.codex, full=True)["messages"]], ["one", "two"])
        def response(role, value):
            return {"type": "response_item", "payload": {"type": "message", "role": role, "content": [text(value)]}}
        self.write(self.codex, self.meta, response("developer", "private"), response("user", "# AGENTS.md instructions for x"),
                   response("user", "<environment_context>private"), response("user", "prompt"), response("assistant", "answer"))
        self.assertEqual([m["text"] for m in store.read("codex", self.codex, full=True)["messages"]], ["prompt", "answer"])
        self.write(self.codex, self.meta, {"type": "event_msg", "payload": {"type": "thread_settings_applied"}},
                   response("user", "context from the host"))
        self.assertIsNone(store.read("codex", self.codex))

    def test_ide_prefix_and_environment_are_not_searchable(self):
        context = "# Context from my IDE setup:\n## Active file: private.txt\n## My request for Codex:\n真实问题"
        self.write(self.codex, self.meta, item("UserMessage", context),
                   item("UserMessage", "<environment_context>private</environment_context>\nFollow up"))
        session = store.read("codex", self.codex, full=True)
        self.assertEqual(session["title"], "真实问题")
        self.assertEqual(session["messages"][-1]["text"], "Follow up")
        self.assertIsNone(store.search("codex", self.codex, "private"))

    def test_claude_ignores_api_blobs_sidechains_and_tool_results(self):
        def turn(role, content, **attrs):
            return {**message(role, content), "type": role, "cwd": self.cwd, "sessionId": SID, **attrs}
        self.write(self.claude, turn("user", "meta", isMeta=True), turn("user", "side", isSidechain=True),
                   turn("user", "<local-command-stdout>private"),
                   turn("user", "real"), turn("assistant", [{"type": "thinking", "text": "private"}, text("reply")]),
                   turn("user", [text("private")], toolUseResult={}),
                   {**turn("user", "private"), "type": "api-request-blob"},
                   turn("user", [{"type": "tool_result", "content": "private"}]))
        self.write(self.claude.parent / SID / "subagents/agent-123.jsonl", turn("user", "child"))
        self.write(self.claude.with_name("agent-123.jsonl"), turn("user", "child"))
        self.assertEqual(list(store.candidates("claude", self.home)), [self.claude])
        self.assertEqual([m["text"] for m in store.read("claude", self.claude, full=True)["messages"]], ["real", "reply"])
        self.assertIsNone(store.search("claude", self.claude, "private"))

    def test_pi_content_and_unicode_search_through_malformed_or_oversized_lines(self):
        escaped = json.dumps(message("assistant", "Result 你好 Straße")).encode()
        self.write(self.pi, self.header, message("system", "hidden"), message("user", [text("image"), {"type": "image", "data": "hidden"}]),
                   b"{broken", b"null", b'{"type": "message", "message": 2}', message("toolResult", "hidden"),
                   b"x" * (store.HEAD + 23), escaped, b'{"type":"message"')
        data = store.read("pi", self.pi, full=True)
        self.assertEqual([m["text"] for m in data["messages"]], ["image", "Result 你好 Straße"])
        self.assertIsNone(store.search("pi", self.pi, "hidden"))
        self.assertIn("你好", store.search("pi", self.pi, "你好"))
        self.assertIn("Straße", store.search("pi", self.pi, "STRASSE"))

    def test_custom_roots_and_pi_directory_override(self):
        for agent, (name, _, subdir) in store.STORES.items():
            root = self.home / ("other " + agent)
            os.environ[name] = str(root)
            path = root / subdir / "dir" / f"{SID}.jsonl"
            self.write(path, self.header)
            self.assertEqual(list(store.candidates(agent, self.home)), [path])
        os.environ["PI_CODING_AGENT_SESSION_DIR"] = str(self.home / "pi-override")
        path = self.home / "pi-override" / f"{SID}.jsonl"
        self.write(path, self.header)
        self.assertEqual(list(store.candidates("pi", self.home)), [path])

    def test_subagent_bad_identity_and_empty_records_fail_closed(self):
        for updates in [{"source": {"subagent": {}}}, {"parent_thread_id": SID}, {"id": "other"}, {"id": "-bad"},
                        {"cwd": "relative"}, {"cwd": self.cwd + "\ncommand"}]:
            self.write(self.codex, {"type": "session_meta", "payload": {**self.meta["payload"], **updates}}, item("UserMessage", "hidden"))
            self.assertIsNone(store.read("codex", self.codex))
            self.assertIsNone(store.search("codex", self.codex, "hidden"))
        self.write(self.pi, self.header)
        self.assertIsNone(store.read("pi", self.pi))
        self.assertIsNone(store.read("claude", self.claude))

    def test_preview_and_search_bound_memory_and_read_the_tail(self):
        self.write(self.pi, self.header, message("user", "first"), message("assistant", "x" * 490),
                   message("assistant", "z" * 250), message("user", "last"))
        with patch.multiple(store, HEAD=256, SCAN=512, MAX_MESSAGES=1):
            result = store.read("pi", self.pi, full=True)
            self.assertEqual(result["title"], "first")
            self.assertEqual(result["messages"], [{"role": "user", "text": "last"}])
            self.assertEqual(store.search("pi", self.pi, "last"), "last")

    @unittest.skipIf(os.name == "nt", "Windows symlink creation needs extra permissions")
    def test_symlink_and_non_regular_entries_never_read(self):
        path = self.home / "elsewhere" / f"{SID}.jsonl"
        self.write(path, self.header, message("user", "private"))
        self.pi.parent.mkdir(parents=True)
        (self.pi.parent.parent / "linked").symlink_to(path.parent, target_is_directory=True)
        self.pi.symlink_to(path)
        pipe = self.pi.with_name("fifo.jsonl")
        os.mkfifo(pipe)
        self.assertEqual(list(store.candidates("pi", self.home)), [])
        for bad in (self.pi, self.pi.parent.parent / "linked" / path.name, pipe):
            self.assertIsNone(store.read("pi", bad))


if __name__ == "__main__":
    unittest.main()
