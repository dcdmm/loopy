"""Peer replies are identified only inside these disposable conversation stores."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

from test_agy_store import answer as planner, field, user
from test_codex_store import question
from test_sessions import MOD, sessions, sid, write

with patch.object(sys, "path", [str(MOD), *sys.path]):
    import peer_result


TOKEN = "1a" * 16
REQUEST = f"[Loopy request {TOKEN}]\n请检查"
REVIEW = f"[Loopy review {TOKEN}]\n请总结"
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

    def replies(self, **options):
        req = dict(op="delegation-replies", token=TOKEN, since=SINCE,
                   worker={"agent": "pi"}, supervisor={"agent": "pi"})
        return sessions.request({**req, **options}, self.home)

    def test_delegation_is_scoped_to_two_distinct_pi_turns_even_after_followups(self):
        self.pi(("user", f'<hc from="t7k lead">{REQUEST}</hc>'),
                ("assistant", "progress"), ("toolResult", "private"),
                ("assistant", "检查\r\n结果\x00"), ("user", "new task"), ("assistant", "unrelated"))
        self.pi(("user", REVIEW + "\n" + REQUEST), ("assistant", "总结"),
                ("user", "next"), ("assistant", "private"), n=2)
        expected = {"worker": {"found": True, "text": "检查\n结果", "truncated": False},
                    "supervisor": {"found": True, "text": "总结", "truncated": False}}
        with patch.object(sessions, "inventory", wraps=sessions.inventory) as inventory, \
                patch.object(sessions, "read", wraps=sessions.read) as read:
            self.assertEqual(self.replies(), expected)
            inventory.assert_called_once()
            self.assertEqual(read.call_count, 2)
        self.assertEqual(self.replies(worker={"agent": "pi", "id": sid(1)},
                                      supervisor={"agent": "pi", "id": sid(2)}), expected)
        self.assertIsNone(self.get(expected_id=sid(1)))  # Live delivery must still reject later turns.

    def test_delegation_status_does_not_return_message_text_to_the_sidebar(self):
        self.pi(("user", REQUEST), ("assistant", "仅在打开结果时返回"))
        self.pi(("user", REVIEW), n=2)
        self.assertEqual(self.replies(statusOnly=True), {
            "worker": {"found": True, "answered": True},
            "supervisor": {"found": True, "answered": False},
        })

    def test_delegation_pending_does_not_borrow_a_later_turn_or_wait(self):
        self.pi(("user", REQUEST), ("user", "interruption"), ("assistant", "private"))
        self.pi(("user", "unrelated"), ("assistant", REVIEW), n=2)
        with patch("time.sleep") as sleep:
            self.assertEqual(self.replies(), {"worker": {"found": True}, "supervisor": {"found": False}})
            sleep.assert_not_called()

    def test_direct_delegation_keeps_the_live_nonce_separate_from_the_display_marker(self):
        nonce = "e2" * 16
        self.pi(("user", f"[Loopy request {TOKEN}]\n[Loopy request {nonce}]\n审查"), ("assistant", "done"))
        self.assertEqual(self.get(token=nonce), "done")
        self.assertEqual(self.replies()["worker"]["text"], "done")
        self.assertEqual(self.replies(token=nonce)["worker"], {"found": False})

    def test_delegation_duplicate_markers_and_wrong_ids_do_not_expose_text(self):
        self.pi(("user", REQUEST), ("assistant", "original"))
        self.pi(("user", REQUEST), ("assistant", "other"), n=2)
        self.pi(("user", REVIEW), ("assistant", "other"), ("user", REVIEW), n=3)
        self.assertEqual(self.replies(), {"worker": {"found": False}, "supervisor": {"found": False}})
        self.assertEqual(self.replies(worker={"agent": "pi", "id": sid(1)})["worker"]["text"], "original")
        self.assertEqual(self.replies(worker={"agent": "pi", "id": sid(3)})["worker"], {"found": False})
        self.pi(("user", REQUEST + REQUEST), ("assistant", "private"))
        self.assertEqual(self.replies(worker={"agent": "pi", "id": sid(1)})["worker"], {"found": False})

    def test_delegation_limits_and_invalid_selectors(self):
        text = "答" * 24000
        self.pi(("user", REQUEST), ("assistant", text + "hidden"))
        self.assertEqual(self.replies()["worker"], {"found": True, "text": text, "truncated": True})
        with patch.object(sessions, "inventory") as inventory:
            for invalid in ({"token": TOKEN.upper()}, {"since": False}, {"since": -1},
                            {"worker": {"agent": "pi", "id": "../path"}, "supervisor": None}):
                self.assertEqual(self.replies(**invalid), {"worker": {"found": False}, "supervisor": {"found": False}})
            inventory.assert_not_called()

    def test_delegation_scan_overflow_is_per_role_and_preserves_an_identified_peer(self):
        self.pi(("user", REQUEST), ("assistant", "do not guess"))
        self.pi(("user", REVIEW), ("assistant", "verified"), n=2)
        for n in range(3, peer_result._MAX_CANDIDATES + 2):
            self.pi(("user", "other"), n=n)
        with patch.object(sessions, "read", wraps=sessions.read) as read:
            replies = self.replies(supervisor={"agent": "pi", "id": sid(2)})
            read.assert_called_once()
        self.assertEqual(replies["worker"], {"found": False})
        self.assertEqual(replies["supervisor"]["text"], "verified")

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
        elapsed = 0

        def flush(delay):
            nonlocal elapsed
            elapsed += delay
            if elapsed >= 3.3:
                self.pi(("user", REQUEST), ("assistant", "selected reply"))

        with patch("time.sleep", side_effect=flush) as sleep:
            self.assertEqual(sessions.request(req, self.home), {"answer": "selected reply"})
        self.assertLessEqual(elapsed, 5)
        self.assertLessEqual(sleep.call_count, 5)

    def test_relay_preserves_text_limit_and_skips_delays_for_ready_replies(self):
        req = dict(op="peer-answer", agent="pi", token=TOKEN, since=SINCE)
        text = "答" * 10000
        with patch("time.sleep") as sleep:
            self.pi(("user", REQUEST), ("assistant", text))
            self.assertEqual(sessions.request(req, self.home), {"answer": text})
            sleep.assert_not_called()
            self.pi(("user", REQUEST), ("assistant", text + "!"))
            self.assertEqual(sessions.request(req, self.home), {"answer": None})
            sleep.assert_not_called()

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
        write(path, *rows, {"type": "event_msg", "payload": {"type": "agent_message", "message": "pending"}},
              {"type": "event_msg", "payload": {"type": "turn_aborted"}})
        self.assertIsNone(self.get("codex"))

    def test_pi_tools_and_aborted_messages_are_not_completed_replies(self):
        path = self.pi(("user", REQUEST))
        initial = {"type": "session", "id": sid(1), "cwd": str(self.home)}
        def msg(role, content, **attrs):
            return {"type": "message", "message": {"role": role, "content": content, **attrs}}
        progress = [{"type": "text", "text": "checking"}, {"type": "toolCall", "name": "ls"}]
        for tail in ([msg("assistant", progress)], [msg("assistant", "partial", stopReason="error")],
                     [msg("assistant", "checking"), msg("assistant", [], stopReason="aborted")],
                     [msg("assistant", progress, stopReason="toolUse"), msg("toolResult", "private"),
                      msg("assistant", "partial", stopReason="aborted")]):
            rows = [initial, msg("user", REQUEST), *tail]
            write(path, *rows)
            self.assertIsNone(self.get())
            self.assertFalse(self.replies(statusOnly=True)["worker"]["answered"])
            self.assertNotIn("text", self.replies()["worker"])
            self.assertTrue(sessions.read("pi", path, None, full=True)["messages"][-1]["text"])
            write(path, *rows, msg("assistant", "complete", stopReason="stop"))
            self.assertEqual(self.get(), "complete")

    def test_claude_tools_and_interruptions_clear_progress_for_either_role(self):
        path = self.home / ".claude/projects/project" / f"{sid(1)}.jsonl"
        def msg(role, content, **attrs):
            return {"type": role, "sessionId": sid(1), "cwd": str(self.home),
                    "message": {"role": role, "content": content, **attrs}}
        steps = [msg("user", REQUEST), msg("assistant", "progress", stop_reason="tool_use"),
                 msg("user", REVIEW), msg("assistant", "checking"),
                 msg("user", "[Request interrupted by user for tool use]")]
        write(path, *steps)
        roles = {k: {"agent": "claude"} for k in ("worker", "supervisor")}
        for reply in self.replies(**roles, statusOnly=True).values():
            self.assertEqual(reply, {"found": True, "answered": False})
        write(path, *steps[:1], msg("assistant", [{"type": "text", "text": "working"}, {"type": "tool_use"}]))
        self.assertIsNone(self.get("claude"))
        write(path, *steps[:2], msg("assistant", "final", stop_reason="end_turn"))
        self.assertEqual(self.get("claude"), "final")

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
        self.pi(("user", REVIEW), ("assistant", "summary"), n=2)
        both = self.replies(worker={"agent": "agy", "id": sid(1)}, supervisor={"agent": "pi"})
        self.assertEqual(both["worker"]["text"], "visible")
        self.assertEqual(both["supervisor"]["text"], "summary")
        self.assertEqual(list(path.parent.iterdir()), [path])
