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

    def page(self, **options):
        with patch.object(sys, "path", [str(MOD), *sys.path]):
            return sessions.request({"op": "list", "scope": "all", **options}, self.home)

    def rows(self):
        return self.page()["rows"]

    def latest(self, rows):
        with patch.object(sys, "path", [str(MOD), *sys.path]):
            return sessions.request({"op": "latest", "rows": rows}, self.home)["latest"]

    def conversations(self, count):
        for i in range(count):
            path = self.pi.with_name(sid(i) + ".jsonl")
            write(path, dict(self.header, id=sid(i)),
                  {"type": "message", "message": {"role": "user", "content": f"question {i}"}},
                  {"type": "message", "message": {"role": "assistant", "content": f"reply {i}"}})
            os.utime(path, (1700000000 + i,) * 2)

    def test_list_samples_only_requested_rows_without_changing_pagination(self):
        self.conversations(27)
        first = self.page(limit=25)
        with patch.object(sessions, "inventory", wraps=sessions.inventory) as inventory, \
                patch.object(sessions, "read", wraps=sessions.read) as read, \
                patch.object(sessions.latest, "monotonic", return_value=0):
            page = self.page(limit=25, latestLimit=24)
            inventory.assert_called_once()
            self.assertEqual(sum(bool(c.kwargs.get("latest")) for c in read.call_args_list), 24)
        self.assertEqual(page.pop("latest"), self.latest(first["rows"][:24]))
        self.assertEqual(page, first)
        rest = self.page(before=first["before"], latestLimit=1)
        self.assertEqual(len(rest["rows"]), 2)
        self.assertEqual(rest["latest"], self.latest(rest["rows"][:1]))

    def test_invalid_limits_unchanged_lists_and_body_hits_skip_latest_reads(self):
        self.conversations(2)
        with patch.object(sessions, "read", wraps=sessions.read) as read:
            bare = self.page()
            self.assertNotIn("latest", bare)
            for invalid in (None, True, 0, -1, 25, 2.0, "1", [1]):
                self.assertEqual(self.page(latestLimit=invalid), bare)
            same = self.page(since=bare["stamp"], latestLimit=1)
            self.assertEqual(same, {"unchanged": True, "stamp": bare["stamp"]})
            hits = self.page(query="reply", latestLimit=2)
            self.assertEqual(hits["latest"], {})
            self.assertEqual([r["match"] for r in hits["rows"]], ["reply 1", "reply 0"])
            self.assertFalse(any(call.kwargs.get("latest") for call in read.call_args_list))

    def test_project_sample_ignores_other_projects_and_changed_files(self):
        (Path(self.cwd) / ".git").mkdir(parents=True)
        self.conversations(3)
        sibling = self.pi.with_name(sid(3) + ".jsonl")
        write(sibling, dict(self.header, id=sid(3), cwd=self.cwd + " backup"),
              {"type": "message", "message": {"role": "user", "content": "outside"}})
        changed = self.pi.with_name(sid(2) + ".jsonl")
        read = sessions.read
        opened = []

        def race(agent, path, sql, **options):
            if options.get("latest"):
                opened.append(path.stem)
            elif path == changed:
                os.utime(path, (1700000100,) * 2)
            return read(agent, path, sql, **options)

        with patch.object(sessions, "read", side_effect=race), \
                patch.object(sessions.latest, "monotonic", return_value=0):
            page = self.page(scope="project", cwd=self.cwd, latestLimit=2)
        self.assertEqual([r["id"] for r in page["rows"]], [sid(2), sid(1), sid(0)])
        self.assertEqual(opened, [sid(1)])
        self.assertIsNone(page["latest"][page["rows"][0]["key"]])

    def test_sample_failures_do_not_discard_the_page_or_neighboring_messages(self):
        self.conversations(5)
        plain = self.page()
        read = sessions.read

        def broken(agent, path, sql, **options):
            if options.get("latest"):
                if path.stem == sid(4):
                    raise OSError("file is gone")
                if path.stem == sid(3):
                    return {"id": sid(3), "cwd": self.cwd, "messages": [{}]}
                if path.stem == sid(2):
                    return {"id": sid(2), "cwd": self.cwd + "/other", "messages": [{"role": "user", "text": "hidden"}]}
                if path.stem == sid(1):
                    return None
            return read(agent, path, sql, **options)

        with patch.object(sessions, "read", side_effect=broken), \
                patch.object(sessions.latest, "monotonic", return_value=0):
            page = self.page(latestLimit=5)
        keys = {r["id"]: r["key"] for r in page["rows"]}
        self.assertEqual(page.pop("latest"), {keys[sid(2)]: None, keys[sid(1)]: None,
                                             keys[sid(0)]: {"role": "assistant", "text": "reply 0"}})
        self.assertEqual(page, plain)

    def test_slow_optional_samples_can_be_filled_in_later(self):
        self.conversations(4)
        with patch.object(sessions.latest, "monotonic", side_effect=[0, 1]), \
                patch.object(sessions, "read", wraps=sessions.read) as read:
            page = self.page(latestLimit=4)
            self.assertEqual(sum(bool(c.kwargs.get("latest")) for c in read.call_args_list), 1)
        self.assertEqual(len(page["rows"]), 4)
        self.assertEqual(page["latest"], self.latest(page["rows"][:1]))
        self.assertEqual(len(self.latest(page["rows"][1:])), 3)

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
        with patch.object(sessions.latest, "monotonic", return_value=0):
            self.assertEqual(self.page(latestLimit=2)["latest"], result)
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

    def test_indexed_snippets_validate_the_current_file_without_walking_the_store(self):
        self.conversations(30)
        index = sessions.ListIndex()
        with patch.object(sys, "path", [str(MOD), *sys.path]):
            rows = sessions.scan({"agent": "pi", "limit": 24}, self.home, index=index)["rows"]
            expected = self.latest(rows)
            req = {"op": "latest", "rows": rows}
            with patch.object(sessions.json_store, "entries", side_effect=AssertionError("walked store")):
                self.assertEqual(sessions.snippets(req, self.home, index)["latest"], expected)
                row = rows[0]
                path = self.pi.with_name(row["id"] + ".jsonl")
                with path.open("ab") as f:
                    f.write(b'\n{"type":"message","message":{"role":"assistant","content":"new"}}')
                self.assertNotIn(row["key"], sessions.snippets(req, self.home, index)["latest"])
                for invalid in (dict(row, cwd="wrong"), dict(row, id="other")):
                    invalid["updated"] = path.stat().st_mtime_ns // 1_000_000
                    self.assertEqual(sessions.snippets({"rows": [invalid]}, self.home, index)["latest"], {})
            path.unlink()
            self.assertEqual(sessions.snippets(req, self.home, index)["latest"], self.latest(rows))
            index.until = 0
            self.assertEqual(sessions.snippets(req, self.home, index)["latest"], self.latest(rows))

    @unittest.skipIf(os.name == "nt", "Windows symlink creation needs extra permissions")
    def test_indexed_snippets_cannot_follow_a_replaced_project_directory(self):
        self.conversations(1)
        index = sessions.ListIndex()
        req = sessions.scan({"agent": "pi"}, self.home, index=index)
        moved = self.pi.parent.rename(self.home / "outside")
        self.pi.parent.symlink_to(moved, target_is_directory=True)
        with patch.object(sessions, "read", side_effect=AssertionError("followed symlink")):
            self.assertEqual(sessions.snippets(req, self.home, index), {"latest": {}})

    def test_indexed_codex_snippets_recheck_pairing_and_sql_metadata(self):
        store = self.home / ".codex"
        path = store / "sessions" / f"rollout-{sid(1)}.jsonl"
        write(path, {"type": "session_meta", "payload": {"id": sid(1), "cwd": self.cwd}},
              {"type": "event_msg", "payload": {"type": "user_message", "message": "first"}},
              {"type": "event_msg", "payload": {"type": "agent_message", "message": "reply"}})
        index = sessions.ListIndex()
        with patch.object(sys, "path", [str(MOD), *sys.path]), closing(sqlite3.connect(store / "state_5.sqlite")) as db:
            def check(page):
                actual = sessions.snippets(page, self.home, index)["latest"]
                self.assertEqual(actual, self.latest(page["rows"]))
                return actual

            bare = sessions.scan({"agent": "codex"}, self.home, index=index)
            self.assertTrue(check(bare))
            db.execute("CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,first_user_message TEXT,updated_at INTEGER)")
            db.execute("INSERT INTO threads VALUES (?,?,'initial',123)", (sid(1), self.cwd))
            db.commit()
            self.assertEqual(check(bare), {})
            paired = sessions.scan({"agent": "codex"}, self.home, index=index)
            self.assertTrue(check(paired))
            path.rename(path.with_name(f"moved-{sid(1)}.jsonl"))
            self.assertTrue(check(paired))
            db.execute("UPDATE threads SET cwd='different'")
            db.commit()
            self.assertEqual(check(paired), {})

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
        self.assertEqual(self.page(latestLimit=1)["latest"], self.latest(rows))
        path.unlink()
        self.assertEqual(self.latest(rows), {})
        self.assertEqual(self.page(latestLimit=1)["latest"], {rows[0]["key"]: None})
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
        self.assertEqual(self.page(latestLimit=1)["latest"], self.latest(rows))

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
        self.assertEqual(self.page(latestLimit=1)["latest"], self.latest(rows))
        self.assertEqual(list(path.parent.iterdir()), [path])
