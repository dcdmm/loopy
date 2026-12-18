"""Codex timeline tests with isolated SQLite files. No running Codex required."""
from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest


SPEC = importlib.util.spec_from_file_location(
    "timeline_reader", Path(__file__).resolve().parents[1] / "mods/loopy-timeline/codex.py")
reader = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reader)
THREAD = "aaaad100-0001-4432-b121-123456780000"
OTHER = "bbbbd200-0001-4432-b121-123456780000"


def fixture(home, cwd, count=124):
    with closing(sqlite3.connect(home / "state_5.sqlite")) as db, db:
        db.execute("CREATE TABLE threads(id, cwd, archived)")
        db.executemany("INSERT INTO threads VALUES(?,?,0)", [(t, cwd) for t in [THREAD, OTHER]])
    with closing(sqlite3.connect(home / "thread_history_1.sqlite")) as db, db:
        db.execute("CREATE TABLE thread_items(thread_id, rollout_ordinal, turn_id, item_id, item_type, item_json)")
        db.execute("CREATE TABLE thread_turns(thread_id, turn_id, final_agent_item_id)")

        def add(thread, i, step, kind, body):
            db.execute("INSERT INTO thread_items VALUES(?,?,?,?,?,?)",
                       (thread, i * 10 + step, i, step, kind, json.dumps(body)))

        def user(text):
            return dict(content=[dict(type="text", text=text)])

        for i in range(count):
            add(THREAD, i, 1, "userMessage", user("继续" if i in (3, 4) else f"问题 {i + 1} 🐧"))
            add(THREAD, i, 2, "agentMessage", {"text": "working"})
            add(THREAD, i, 3, "agentMessage", {"text": f"第 **{i + 1}** 轮的回复。\n\n- 第一步\n- 第二步"})
            add(THREAD, i, 4, "commandExecution", {"text": "irrelevant"})
            db.execute("INSERT INTO thread_turns VALUES(?,?,?)", (THREAD, i, 3 if i != count - 1 else None))
        add(THREAD, count, 1, "userMessage", user("<send_user_message_question_reply>[]"))
        add(OTHER, 0, 1, "userMessage", user("private other prompt"))
        add(OTHER, 0, 3, "agentMessage", {"text": "private other answer"})
        db.execute("INSERT INTO thread_turns VALUES(?,?,?)", (OTHER, 0, 3))


class CodexReader(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.cwd = str(self.home / "示例 项目")
        fixture(self.home, self.cwd)

    def timings(self):
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            db.execute("ALTER TABLE thread_turns ADD COLUMN duration_ms INTEGER")
            db.execute("ALTER TABLE thread_turns ADD COLUMN completed_at INTEGER")
            db.execute("ALTER TABLE thread_turns ADD COLUMN status TEXT")
            db.execute("UPDATE thread_turns SET duration_ms=80625, completed_at=1796883530, status='completed'")
            db.execute("UPDATE thread_turns SET status='inProgress' WHERE final_agent_item_id IS NULL")
            db.execute("DELETE FROM thread_items WHERE turn_id=1 AND item_id IN (2,4)")
            db.execute("UPDATE thread_items SET item_json=? WHERE turn_id=0 AND item_id=4",
                       (json.dumps(dict(command="/bin/bash -lc 'echo test'", aggregatedOutput="output", exitCode=0)),))
            db.executemany("INSERT INTO thread_items VALUES(?,?,?,?,?,?)", [
                (THREAD, 5, 0, 5, "reasoning", '{"content":"private"}'),
                (THREAD, 6, 0, 6, "mcpToolCall", '{"server":"test","tool":"list","arguments":"private"}'),
                (THREAD, 7, 0, 7, "fileChange", '{"changes":[{"path":"folder/a.js","diff":"+change"}]}'),
                (THREAD, 15, 1, 5, "reasoning", '{"content":"private"}'),
                (THREAD, 16, 1, 6, "agentMessage", '{"phase":"final_answer","text":"obsolete"}'),
                (THREAD, 17, 1, 7, "agentMessage", '{"phase":"commentary","text":""}'),
            ])

    def test_only_turns_with_visible_activity_get_an_arrow(self):
        self.timings()
        items = reader.read(self.home, THREAD, self.cwd, True)
        self.assertTrue(items[0]["work"]["label"].startswith("Worked for 1m 20s • "))
        self.assertTrue(items[0]["work"]["expandable"])
        self.assertFalse(items[1]["work"]["expandable"])
        self.assertNotIn("work", items[-1])
        self.assertNotRegex(str(items), "echo test|output|change|working|private")
        self.assertNotIn("work", reader.read(self.home, THREAD, self.cwd)[0])
        prompts = reader.read(self.home, THREAD, self.cwd, inline=True)
        self.assertTrue(prompts[0]["foldable"])
        self.assertFalse(prompts[1]["foldable"])
        self.assertNotRegex(str(prompts), "echo test|output|working|private|回复")

    def test_resumed_history_keeps_whole_turns_across_many_native_item_pages(self):
        self.timings()
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            db.executemany("INSERT INTO thread_items VALUES (?,?,?,?,?,?)", [
                (THREAD, 5000 + i, 122, "cmd" + str(i), "commandExecution",
                 json.dumps({"command": "private command", "aggregatedOutput": "private output"}))
                for i in range(1400)])
        items = reader.read(self.home, THREAD, self.cwd, transcript=True)
        self.assertEqual(len(items), 124)
        self.assertEqual(items[-2]["text"], "问题 123 🐧")
        self.assertTrue(items[-2]["work"]["expandable"])
        self.assertTrue(items[-2]["answer"].startswith("第 **123**"))
        self.assertTrue(items[0]["work"]["expandable"])
        self.assertNotRegex(str(items), "working|private|echo test|send_user_message")
        self.assertNotIn("work", items[-1])
        self.assertIn("Worked for <1s", reader.timing("completed", 500, 1796883530))

    def test_work_and_tool_output_are_loaded_one_level_at_a_time(self):
        self.timings()
        def expand(ordinal, detail=None):
            return reader.read(self.home, THREAD, self.cwd, ordinal=ordinal, detail=detail)
        rows = expand(1)
        self.assertEqual([r["text"] for r in rows], ["working", "Ran echo test", "Called test.list", "Edited a.js"])
        self.assertNotRegex(str(rows), "private|output|change|回复")
        self.assertEqual(expand(1, rows[1]["detail"]), "output\nExit code 0")
        self.assertEqual(expand(1, rows[3]["detail"]), "folder/a.js\n+change")
        self.assertIsNone(expand(11, 4))
        self.assertIsNone(expand(1, 5))
        self.assertIsNone(expand(1, 6))
        self.assertIsNone(reader.read(self.home, THREAD, self.cwd + "-other", ordinal=1))
        self.assertEqual(expand(2), [])

    def test_list_is_thread_scoped_and_omits_responses_and_control_messages(self):
        prompts = reader.read(self.home, THREAD, self.cwd)
        self.assertEqual(len(prompts), 124)
        self.assertEqual(prompts[0], {"ordinal": 1, "text": "问题 1 🐧"})
        self.assertEqual(prompts[-1]["text"], "问题 124 🐧")
        self.assertEqual(prompts[3]["text"], prompts[4]["text"])
        self.assertNotEqual(prompts[3]["ordinal"], prompts[4]["ordinal"])

    def test_continuous_history_keeps_order_and_only_final_replies(self):
        items = reader.read(self.home, THREAD, self.cwd, transcript=True)
        self.assertEqual([p["ordinal"] for p in items], [10 * i + 1 for i in range(124)])
        for i in [3, 4]:
            self.assertEqual(items[i]["text"], "继续")
            self.assertTrue(items[i]["answer"].startswith(f"第 **{i + 1}**"))
        self.assertEqual(items[-1]["answer"], "")
        self.assertNotRegex(str(items), "irrelevant|working|private other|send_user_message")
        self.assertIsNone(reader.read(self.home, THREAD, self.cwd + "-other", transcript=True))

    def test_steering_keeps_both_prompts_but_only_one_final_reply(self):
        self.timings()
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            db.execute("INSERT INTO thread_items VALUES(?,?,?,?,?,?)",
                       (THREAD, 2, 0, 9, "userMessage", json.dumps({"content": [{"type": "text", "text": "补充"}]})))
        items = reader.read(self.home, THREAD, self.cwd, transcript=True)
        self.assertEqual(items[0]["answer"], "")
        self.assertNotIn("work", items[0])
        self.assertTrue(items[1]["work"]["expandable"])
        self.assertEqual(items[1]["text"], "补充")
        self.assertTrue(items[1]["answer"].startswith("第 **1**"))

    def test_wrong_project_missing_database_and_invalid_id(self):
        self.assertIsNone(reader.read(self.home, THREAD, self.cwd + "-other"))
        self.assertIsNone(reader.read(self.home, "not-a-thread", self.cwd))
        empty = self.home / "uninitialized"
        empty.mkdir()
        with self.assertRaises(sqlite3.OperationalError):
            reader.read(empty, THREAD, self.cwd)
        self.assertEqual(list(empty.iterdir()), [])

    def test_fullscreen_project_match_preserves_directory_boundaries(self):
        if os.name != "nt":
            self.assertIsNone(reader.read(self.home, THREAD, self.cwd.swapcase()))
            return
        for stored, shown in [
            (r"\\?\C:\Work\示例", "c:/work/示例/"),
            (r"\\?\UNC\server\share\Work", r"\\server\share\work"),
        ]:
            with closing(sqlite3.connect(self.home / "state_5.sqlite")) as db, db:
                db.execute("UPDATE threads SET cwd=? WHERE id=?", (stored, THREAD))
            self.assertEqual(len(reader.read(self.home, THREAD, shown)), 124)
            self.assertIsNone(reader.read(self.home, THREAD, shown + "-other"))
