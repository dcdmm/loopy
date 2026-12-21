"""Latest-message reads run only against these isolated session stores."""

from contextlib import closing
from io import BytesIO
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

from test_agy_store import answer, field, user
from test_codex_store import question
from test_sessions import MOD, sessions, sid, write


class LatestMessages(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve() / "本地"
        self.home.mkdir()
        self.cwd = str(self.home / "测试 #1")
        self.pi = self.home / ".pi/agent/sessions/project" / f"{sid(1)}.jsonl"
        self.header = {"type": "session", "id": sid(1), "cwd": self.cwd}
        isolate = patch.dict(os.environ, {k: "" for k in (
            "CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR")})
        isolate.start()
        self.addCleanup(isolate.stop)

    def rows(self):
        with patch.object(sys, "path", [str(MOD), *sys.path]):
            return sessions.request({"op": "list", "scope": "all"}, self.home)["rows"]

    def latest(self, rows):
        with patch.object(sys, "path", [str(MOD), *sys.path]):
            return sessions.request({"op": "latest", "rows": rows}, self.home)["latest"]

    def test_preview_uses_only_visible_messages_and_limits_the_response(self):
        write(self.pi, self.header,
              {"type": "message", "message": {"role": "user", "content": "first"}},
              {"type": "message", "message": {"role": "assistant", "content": [
                  {"type": "thinking", "text": "private"}, {"type": "text", "text": "结果\x00\n\u202e " + "好" * 900}]}},
              {"type": "message", "message": {"role": "toolResult", "content": "secret"}})
        claude = self.home / ".claude/projects/project" / f"{sid(2)}.jsonl"
        meta = {"type": "user", "sessionId": sid(2), "cwd": self.cwd}
        write(claude, {**meta, "message": {"content": "question"}},
              {**meta, "message": {"content": "follow up"}},
              {**meta, "message": {"content": "secret"}, "toolUseResult": {}},
              {**meta, "message": {"content": "<system-reminder>hidden"}})
        rows = self.rows()
        result = self.latest(rows)
        keys = {r["agent"]: r["key"] for r in rows}
        self.assertEqual(result, {
            keys["pi"]: {"role": "assistant", "text": "结果 " + "好" * 177},
            keys["claude"]: {"role": "user", "text": "follow up"},
        })

    def test_stale_and_invalid_rows_are_ignored_without_reading_other_transcripts(self):
        write(self.pi, self.header, {"type": "message", "message": {"role": "user", "content": "hi"}})
        write(self.pi.with_name(sid(2) + ".jsonl"), dict(self.header, id=sid(2)),
              {"type": "message", "message": {"role": "user", "content": "other"}})
        row = next(r for r in self.rows() if r["id"] == sid(1))
        with patch.object(sessions, "read", wraps=sessions.read) as read:
            for invalid in ([], [None], [row] * 25, [dict(row, updated=0)], [dict(row, key=str(self.pi))]):
                self.assertEqual(self.latest(invalid), {})
            read.assert_not_called()
            self.assertEqual(self.latest([row, row]), {row["key"]: {"role": "user", "text": "hi"}})
            read.assert_called_once()
        for invalid in (dict(row, id=sid(2)), dict(row, cwd="wrong"), dict(row, agent="codex")):
            self.assertEqual(self.latest([invalid]), {})
        self.pi.unlink()
        self.assertEqual(self.latest([row]), {})

    def test_tail_reader_handles_broken_trailing_records_and_block_boundaries(self):
        write(self.pi, self.header, {"type": "message", "message": {"role": "user", "content": "start"}},
              {"type": "message", "message": {"role": "assistant", "content": "新答复" + "x" * 70000}})
        with self.pi.open("ab") as fp:
            fp.write(b'\n' + b'X' * (sessions.json_store.HEAD + 1) + b'\n{"type":')
        rows = self.rows()
        self.assertTrue(self.latest(rows)[rows[0]["key"]]["text"].startswith("新答复"))
        fp = BytesIO(b"x" * (5 * 1024 * 1024) + b"\nlast\n")
        with patch.object(fp, "read", wraps=fp.read) as read:
            self.assertEqual(next(sessions.json_store._tail_lines(fp, fp.getbuffer().nbytes)), b"last")
            read.assert_called_once_with(32768)
        with patch.object(sessions.json_store, "SCAN", 7):
            self.assertEqual(list(sessions.json_store._tail_lines(BytesIO(b"FIRST\nLAST"), 10)), [b"LAST"])

    def test_codex_sqlite_and_jsonl_fallback_ignore_progress_and_private_events(self):
        root = self.home / ".codex"
        path = root / "sessions" / f"rollout-{sid(1)}.jsonl"
        write(path, {"type": "session_meta", "payload": {"id": sid(1), "cwd": self.cwd}},
              {"type": "event_msg", "payload": {"type": "user_message", "message": "start"}},
              {"type": "event_msg", "payload": {"type": "agent_message", "message": "from JSONL"}},
              {"type": "event_msg", "payload": {"type": "agent_message", "phase": "commentary", "message": "private"}})
        with closing(sqlite3.connect(root / "state_5.sqlite")) as db:
            db.execute("CREATE TABLE threads(id TEXT,cwd TEXT,first_user_message TEXT,updated_at INTEGER)")
            db.execute("INSERT INTO threads VALUES (?,?, 'initial',123)", (sid(1), self.cwd))
            db.commit()
        rows = self.rows()
        self.assertEqual(self.latest(rows)[rows[0]["key"]]["text"], "from JSONL")
        path.unlink()
        self.assertEqual(self.latest(rows), {})
        with closing(sqlite3.connect(root / "thread_history_1.sqlite")) as db:
            db.executescript("""
              CREATE TABLE thread_items(thread_id,turn_id,item_id,rollout_ordinal,item_type,item_json);
              CREATE TABLE thread_turns(thread_id,turn_id,rollout_ordinal,final_agent_item_id);
            """)
            db.execute("INSERT INTO thread_turns VALUES (?,1,1,2)", (sid(1),))
            db.executemany("INSERT INTO thread_items VALUES (?,1,?,?,?,?)", [
                (sid(1), 1, 1, "userMessage", question("start")),
                (sid(1), 2, 2, "agentMessage", '{"text":"visible"}'),
                (sid(1), 3, 3, "agentMessage", '{"text":"internal"}'),
                (sid(1), 4, 4, "userMessage", question("<send_user_message_question_reply>")),
            ])
            db.commit()
        self.assertEqual(self.latest(rows)[rows[0]["key"]], {"role": "assistant", "text": "visible"})

    def test_agy_latest_answer_skips_tool_steps_and_blank_planner_text(self):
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
            steps = [user("question"), answer("done"), (132, answer("secret")[1]), answer("")]
            db.executemany("INSERT INTO steps VALUES (?,?,?)", [(i, *step) for i, step in enumerate(steps)])
            db.commit()
        rows = self.rows()
        self.assertEqual(self.latest(rows), {rows[0]["key"]: {"role": "assistant", "text": "done"}})
        self.assertEqual(list(path.parent.iterdir()), [path])
