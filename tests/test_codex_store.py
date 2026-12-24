"""Codex index and projected messages in temporary databases only."""
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1] / "mods/loopy-sessions"), *sys.path]):
    import codex_store as store

ID = "a0001111-2222-3333-4444-555566667777"
OTHER = "b0001111-2222-3333-4444-555566667777"


def question(text):
    return json.dumps({"type": "userMessage", "content": [{"type": "text", "text": text}]})


class CodexStore(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        clean = patch.dict(os.environ, {"CODEX_HOME": ""})
        clean.start()
        self.addCleanup(clean.stop)
        self.home = Path(temp.name).resolve()
        self.root = self.home / ".codex"
        self.root.mkdir()
        self.state = self.root / "state_5.sqlite"
        self.history = self.root / "thread_history_1.sqlite"
        self.cwd = str(self.home / "测试项目")

    def index(self):
        db = sqlite3.connect(self.state)
        self.addCleanup(db.close)
        db.execute("""CREATE TABLE threads(id TEXT, cwd TEXT, first_user_message TEXT, name TEXT,
                      updated_at_ms INTEGER, updated_at INTEGER, archived INTEGER, source TEXT, thread_source TEXT)""")
        return db

    def seed(self):
        db = self.index()
        db.execute("INSERT INTO threads VALUES (?,?, 'what?', 'example',12345,12,0,'vscode','user')",
                   (ID, self.cwd))
        db.commit()
        return next(store.records(self.home))

    def transcript(self):
        db = sqlite3.connect(self.history)
        self.addCleanup(db.close)
        db.executescript("""
            CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
                item_type TEXT, item_json TEXT);
            CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, final_agent_item_id TEXT);
        """)
        return db

    def test_filter_roots_and_keep_original_title_without_opening_history(self):
        db = self.index()
        db.executemany("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?)", [
            (ID, self.cwd, "first\nquestion", "用户标题", 12345, 12, 0, "vscode", "user"),
            (OTHER, self.cwd, "another\n  question", None, None, 15, 0, "cli", None),
            ("c" + ID[1:], self.cwd, "private", None, 12345, 12, 0, "cli", "guardian_review"),
            ("d" + ID[1:], self.cwd, "task", None, 12345, 12, 0, '{"subagent":"fork"}', None),
            ("e" + ID[1:], self.cwd, "old", None, 12345, 12, 1, "cli", "user"),
            ("f" + ID[1:], self.cwd, "", "unused", 12345, 12, 0, "cli", "user"),
        ])
        db.commit()
        rows = {s["id"]: s for s in store.records(self.home)}
        self.assertEqual(set(rows), {ID, OTHER})
        self.assertEqual(rows[ID]["title"], "用户标题")
        self.assertEqual(rows[ID]["updated"], 12345)
        self.assertEqual(store.read(rows[ID])["messages"][0]["text"], "first\nquestion")
        self.assertEqual(rows[OTHER]["title"], "another question")
        self.assertEqual(rows[OTHER]["updated"], 15000)
        self.assertIsNone(store.read(rows[ID], full=True))
        self.assertEqual(list(self.root.iterdir()), [self.state])

    def test_exact_thread_steering_and_final_replies_without_tools_or_hidden_packets(self):
        item = self.seed()
        db = self.transcript()
        db.executemany("INSERT INTO thread_turns VALUES (?,?,?,?)",
                       [(ID, "a", 1, "answer"), (ID, "b", 8, "last"), (OTHER, "a", 1, "answer")])
        db.executemany("INSERT INTO thread_items VALUES (?,?,?,?,?,?)", [
            (ID, "a", "one", 1, "userMessage", question("first")),
            (ID, "a", "progress", 2, "agentMessage", '{"text":"progress"}'),
            (ID, "a", "two", 3, "userMessage", question("补充")),
            (ID, "a", "tool", 4, "commandExecution", '{"text":"secret"}'),
            (ID, "a", "hidden", 5, "userMessage", question("<send_user_message_question_reply>")),
            (ID, "a", "answer", 6, "agentMessage", '{"text":"reply","phase":"final_answer"}'),
            (OTHER, "a", "answer", 6, "agentMessage", '{"text":"unrelated"}'),
            (ID, "b", "bad", 7, "userMessage", "{"),
            (ID, "b", "three", 8, "userMessage", question("next")),
            (ID, "b", "last", 9, "agentMessage", '{"text":"commentary","phase":"commentary"}'),
        ])
        db.commit()
        result = store.read(item, True)
        self.assertEqual(store.read(item, True, consume=list), result)
        self.assertEqual(store.read(item, True, latest="reply")["messages"], [{"role": "assistant", "text": "reply"}])
        self.assertEqual([(m["role"], m["text"]) for m in result["messages"]],
                         [("user", "first"), ("user", "补充"), ("assistant", "reply"), ("user", "next")])
        self.assertNotIn("_db", result)
        self.assertEqual(set(self.root.iterdir()), {self.state, self.history})

    def test_overflow_retains_latest_window(self):
        item = self.seed()
        db = self.transcript()
        db.executemany("INSERT INTO thread_items VALUES (?,?,?,?,?,?)",
                       ((ID, "a", str(i), i, "userMessage", question(str(i))) for i in range(4099)))
        db.commit()
        messages = store.read(item, True)["messages"]
        self.assertEqual(len(messages), 4096)
        self.assertEqual(store.read(item, True, consume=lambda it: next(it))["messages"]["text"], "0")
        self.assertEqual((messages[0]["text"], messages[-1]["text"]), ("3", "4098"))

    def test_codex_home_and_live_wal_use_committed_rows_only(self):
        os.environ["CODEX_HOME"] = str(self.root)
        db = self.index()
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("INSERT INTO threads VALUES (?,?,?, 'public',12345,12,0,'vscode','user')",
                   (ID, self.cwd, "<send_user_message_question_reply>"))
        db.commit()
        db.execute("UPDATE threads SET name='pending'")
        row = next(store.records(self.home / "other"))
        self.assertEqual(row["title"], "public")
        self.assertEqual(store.read(row)["messages"], [])
        db.rollback()
        db.close()
        before = self.state.read_bytes()
        self.assertEqual(len(list(store.records(self.home))), 1)
        self.assertEqual(before, self.state.read_bytes())
        self.assertEqual(list(self.root.iterdir()), [self.state])

    def test_missing_corrupt_and_unsupported_stores_are_skipped(self):
        self.assertEqual(list(store.records(self.home)), [])
        self.state.write_bytes(b"not SQLite")
        self.assertEqual(list(store.records(self.home)), [])
        self.state.unlink()
        db = sqlite3.connect(self.state)
        db.execute("CREATE TABLE threads (id TEXT)")
        db.close()
        self.assertEqual(list(store.records(self.home)), [])

    @unittest.skipIf(os.name == "nt", "requires symlink permission")
    def test_rejects_redirected_database_and_journals(self):
        self.seed()
        wal = self.root / "state_5.sqlite-wal"
        wal.symlink_to(self.home / "external")
        self.assertEqual(list(store.records(self.home)), [])
        wal.unlink()
        self.state.rename(self.home / "other")
        self.state.symlink_to(self.home / "other")
        self.assertEqual(list(store.records(self.home)), [])
