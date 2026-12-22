"""Peer replies are identified only inside these disposable conversation stores."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import call, patch

from test_agy_store import answer as planner, field, user
from test_codex_store import question
from test_sessions import MOD, sessions, sid, write

with patch.object(sys, "path", [str(MOD), *sys.path]):
    import peer_result


TOKEN = "1a" * 16
REQUEST = f"[Loopy request {TOKEN}]\n请检查"
SINCE = 1700000000987


class PeerResult(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve() / "测试 Home"
        self.home.mkdir()
        for guard in (patch.object(sys, "path", [str(MOD), *sys.path]), patch.dict(os.environ, {k: "" for k in (
                "CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR")})):
            guard.start()
            self.addCleanup(guard.stop)

    def get(self, agent="pi", token=TOKEN, since=SINCE, expected_id=None):
        return peer_result.answer(self.home, agent, token, since, expected_id=expected_id)

    def pi(self, *messages, n=1):
        return write(self.home / ".pi/agent/sessions/project" / f"day_{sid(n)}.jsonl",
                     {"type": "session", "id": sid(n), "cwd": str(self.home)},
                     *({"type": "message", "message": {"role": role, "content": text}}
                       for role, text in messages))

    def test_first_turn_no_known_id_and_hc_wrapping(self):
        self.assertIsNone(self.get())
        self.pi(("user", f'<hc from="t3 lead">{REQUEST}</hc>'), ("assistant", "progress"),
                ("toolResult", "not visible"), ("assistant", [
                    {"type": "thinking", "text": "private"}, {"type": "text", "text": "答案\r\n测试\x00\u202e"}]))
        self.assertEqual(self.get(), "答案\n测试")
        self.assertEqual(self.get(expected_id=sid(1)), "答案\n测试")
        self.assertIsNone(self.get(expected_id=sid(2)))

    def test_relay_waits_for_the_selected_conversation_in_one_reader_request(self):
        req = dict(op="peer-answer", agent="pi", id=sid(1), token=TOKEN, since=SINCE)
        self.pi(("user", REQUEST), ("assistant", "other session"), n=2)

        def flush(delay):
            if delay == 1:
                self.pi(("user", REQUEST), ("assistant", "selected reply"))

        with patch("time.sleep", side_effect=flush) as sleep:
            self.assertEqual(sessions.request(req, self.home), {"answer": "selected reply"})
        self.assertEqual(sleep.call_args_list, [call(.3), call(1)])

    def test_relay_preserves_text_limit_and_skips_delays_for_ready_replies(self):
        req = dict(op="peer-answer", agent="pi", token=TOKEN, since=SINCE)
        text = "答" * 10000
        with patch("time.sleep") as sleep:
            self.pi(("user", REQUEST), ("assistant", text))
            self.assertEqual(sessions.request(req, self.home), {"answer": text})
            sleep.assert_not_called()
            self.pi(("user", REQUEST), ("assistant", text + "!"))
            self.assertEqual(sessions.request(req, self.home), {"answer": None})

    def test_repeated_request_interruption_and_unrelated_output(self):
        ask = ("user", REQUEST)
        reply = ("assistant", "reply")
        for rows in ((ask,), (ask, ("assistant", "\x00")), (ask, ("user", "changed"), reply),
                     (ask, reply, ("user", "more")), (ask, reply, ("user", "more"), reply),
                     (ask, reply, ask, reply), (("user", REQUEST + REQUEST), reply),
                     (("user", "hi"), ("assistant", REQUEST), reply),
                     (("user", "hi"), ("toolResult", REQUEST), reply), (("user", TOKEN), reply)):
            with self.subTest(rows=rows):
                self.pi(*rows)
                self.assertIsNone(self.get())

    def test_late_reply_to_timed_out_request_never_answers_the_next_one(self):
        new_token = "b4" * 16
        first = [("user", REQUEST), ("assistant", "late")]
        self.pi(*first)
        self.assertIsNone(self.get(token=new_token))
        self.pi(*first, ("user", REQUEST.replace(TOKEN, new_token)), ("assistant", "second"))
        self.assertIsNone(self.get())
        self.assertEqual(self.get(token=new_token), "second")

    def test_ambiguous_sessions_and_expected_identity(self):
        self.pi(("user", REQUEST), ("assistant", "answer"))
        self.pi(("user", REQUEST), ("assistant", "other"), n=2)
        self.assertIsNone(self.get())
        with patch.object(sessions, "read", wraps=sessions.read) as read:
            self.assertEqual(self.get(expected_id=sid(1)), "answer")
            read.assert_called_once()
        self.pi(("user", REQUEST), n=2)
        self.assertIsNone(self.get())
        # Even a file without a UUID suffix must pass the id check.
        path = self.pi(("user", REQUEST), ("assistant", "other"), n=2)
        path.rename(path.with_name("renamed.jsonl"))
        self.assertEqual(self.get(expected_id=sid(1)), "answer")

    def test_skip_stale_files_and_bound_work_without_guessing(self):
        path = self.pi(("user", REQUEST), ("assistant", "old"))
        os.utime(path, (1699999999, 1699999999))
        with patch.object(sessions, "read", wraps=sessions.read) as read:
            self.assertIsNone(self.get())
            read.assert_not_called()
        for n in range(2, peer_result._MAX_CANDIDATES + 3):
            self.pi(("user", REQUEST if n == 2 else "other"), ("assistant", "fresh"), n=n)
        self.assertIsNone(self.get())
        self.assertEqual(self.get(expected_id=sid(2)), "fresh")

    def test_invalid_selector_cannot_open_a_store(self):
        with patch.object(sessions, "inventory") as inventory:
            for args in ({"agent": "shell"}, {"token": ""}, {"token": TOKEN + "x"}, {"since": -1},
                         {"since": True}, {"expected_id": "../other"}, {"expected_id": ""}):
                self.assertIsNone(self.get(**args))
            inventory.assert_not_called()

    def test_claude_skips_sidechains_thoughts_and_tool_results(self):
        path = self.home / ".claude/projects/project" / f"{sid(1)}.jsonl"
        meta = {"type": "user", "sessionId": sid(1), "cwd": str(self.home)}
        write(path, {**meta, "message": {"content": REQUEST}},
              {**meta, "message": {"content": "secret"}, "toolUseResult": {}},
              {"type": "assistant", "message": {"content": [{"type": "thinking", "text": "hidden"},
                                                            {"type": "text", "text": "result"}]}},
              {"type": "assistant", "isSidechain": True, "message": {"content": "private"}})
        self.assertIsNone(self.get())
        self.assertEqual(self.get("claude"), "result")

    def test_codex_jsonl_does_not_leak_commentary(self):
        path = self.home / ".codex/sessions" / f"rollout-{sid(1)}.jsonl"
        rows = [{"type": "session_meta", "payload": {"id": sid(1), "cwd": str(self.home)}},
                {"type": "event_msg", "payload": {"type": "user_message", "message": REQUEST}},
                {"type": "event_msg", "payload": {"type": "agent_message", "phase": "commentary", "message": "secret"}}]
        write(path, *rows)
        self.assertIsNone(self.get("codex"))
        write(path, *rows, {"type": "event_msg", "payload": {
            "type": "agent_message", "phase": "final_answer", "message": "final"}})
        self.assertEqual(self.get("codex"), "final")

    def test_codex_sqlite_final_pointer_and_second_precision(self):
        root = self.home / ".codex"
        root.mkdir()
        with closing(sqlite3.connect(root / "state_5.sqlite")) as db:
            db.execute("CREATE TABLE threads(id TEXT,cwd TEXT,first_user_message TEXT,updated_at INTEGER)")
            db.execute("INSERT INTO threads VALUES (?,?,?,?)", (sid(1), str(self.home), REQUEST, SINCE // 1000))
            db.commit()
        self.assertIsNone(self.get("codex"))
        with closing(sqlite3.connect(root / "thread_history_1.sqlite")) as db:
            db.executescript("""
                CREATE TABLE thread_items(thread_id,turn_id,item_id,rollout_ordinal,item_type,item_json);
                CREATE TABLE thread_turns(thread_id,turn_id,rollout_ordinal,final_agent_item_id);
            """)
            db.execute("INSERT INTO thread_turns VALUES (?,1,1,2)", (sid(1),))
            db.executemany("INSERT INTO thread_items VALUES (?,1,?,?,?,?)", [
                (sid(1), 1, 1, "userMessage", question(REQUEST)),
                (sid(1), 2, 2, "agentMessage", '{"text":"public"}'),
                (sid(1), 3, 3, "agentMessage", '{"text":"hidden"}'),
            ])
            db.commit()
        self.assertEqual(self.get("codex", expected_id=sid(1)), "public")
        self.assertIsNone(self.get("codex", since=SINCE + 1000))

    def test_antigravity_only_returns_public_planner_text(self):
        path = self.home / ".gemini/antigravity-cli/conversations" / f"{sid(1)}.db"
        path.parent.mkdir(parents=True)
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                CREATE TABLE trajectory_meta (cascade_id);
                CREATE TABLE trajectory_metadata_blob (id,data);
                CREATE TABLE steps (idx INTEGER PRIMARY KEY,step_type,step_payload);
            """)
            db.execute("INSERT INTO trajectory_meta VALUES (?)", (sid(1),))
            db.execute("INSERT INTO trajectory_metadata_blob VALUES ('main',?)", (field(7, self.home.as_uri()),))
            steps = [user(REQUEST), planner("visible"), (132, planner("secret")[1])]
            db.executemany("INSERT INTO steps VALUES (?,?,?)", [(i, *step) for i, step in enumerate(steps)])
            db.commit()
        self.assertEqual(self.get("agy"), "visible")
        self.assertEqual(list(path.parent.iterdir()), [path])
