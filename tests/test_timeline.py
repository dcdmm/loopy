"""Codex timeline tests with isolated SQLite files. No running Codex required."""
from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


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

    @unittest.skipUnless(sys.platform == "linux", "Linux terminal sessions")
    def test_resume_requires_the_same_live_tty_group_binary_directory_and_thread(self):
        proc = self.home / "proc"
        shell, child = proc / "120", proc / "140"
        shell.mkdir(parents=True)
        child.mkdir()
        # A process name may itself contain a closing parenthesis.
        (shell / "stat").write_text("120 (b) ash) S 1 120 120 22 140 0")
        (child / "stat").write_text("140 (codex) R 120 140 120 22 140 0")
        (child / "exe").symlink_to("/bin/codex")
        (child / "cwd").symlink_to(self.cwd)
        def check(*args):
            (child / "cmdline").write_bytes(b"codex\0" + "\0".join(args).encode() + b"\0")
            return reader.resume_pid(120, THREAD, self.cwd, proc)

        self.assertEqual(check("resume", THREAD), 140)
        self.assertEqual(check("--no-daemon", "resume", THREAD), 140)
        for args in [("resume", OTHER), ("resume", "--last"), ("resume", THREAD, "draft"),
                     ("--no-alt-screen", "resume", THREAD), ("exec", "resume", THREAD)]:
            self.assertIsNone(check(*args))
        self.assertIsNone(reader.resume_pid(121, THREAD, self.cwd, proc))
        self.assertEqual(check("resume", THREAD), 140)
        self.assertIsNone(reader.resume_pid(120, THREAD, self.cwd + "-other", proc))
        for stat in ["140 (codex) R 120 140 120 23 140", "140 (codex) R 120 140 121 22 140",
                     "140 (codex) R 120 140 120 22 141", ""]:
            (child / "stat").write_text(stat)
            self.assertIsNone(check("resume", THREAD))
        (child / "stat").write_text("140 (codex) R 120 140 120 22 140")
        (child / "exe").unlink()
        (child / "exe").symlink_to("/bin/bash")
        self.assertIsNone(check("resume", THREAD))

    def test_resume_shares_the_snapshot_and_falls_back_if_verification_is_unavailable(self):
        page = reader.request(self.home, THREAD, self.cwd, "snapshot", "5")
        with patch.object(reader, "resume_pid", return_value=140) as verify:
            self.assertIsNone(reader.request(self.home, THREAD, self.cwd + "-other", "resume", "5", "120"))
            verify.assert_not_called()
            result = reader.request(self.home, THREAD, self.cwd, "resume", "5", "120")
            verify.assert_called_once_with(120, THREAD, self.cwd)
            self.assertEqual(result, {**page, "foregroundPid": 140})
            verify.return_value = None
            self.assertEqual(reader.request(self.home, THREAD, self.cwd, "resume", "5", "120"), page)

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

    def test_work_page_carries_only_bounded_patches_for_the_selected_completed_turn(self):
        self.timings()
        args = (self.home, THREAD, self.cwd)
        raw = json.dumps({"changes": [{"path": "big.txt", "diff": "x" * 20000}]})
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            db.execute("INSERT INTO thread_items VALUES(?,?,?,?,?,?)", (THREAD, 8, 0, 8, "fileChange", raw))
        page = reader.request(*args, "work-page", "1")
        self.assertEqual(page[3]["patch"], reader.request(*args, "work", "1", "7"))
        self.assertNotIn("patch", page[4])
        self.assertEqual(page[4]["detail"], 8)
        self.assertTrue(reader.request(*args, "work", "1", "8").endswith("\n…"))
        self.assertNotRegex(str(page), "private|output|回复")
        self.assertEqual(json.loads(reader.encode(page, limit=100)), reader.request(*args, "work", "1"))
        self.assertIsNone(reader.request(self.home, THREAD, "/different", "work-page", "1"))
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            db.execute("UPDATE thread_turns SET final_agent_item_id=NULL WHERE turn_id=0")
        self.assertNotIn("patch", reader.request(*args, "work-page", "1")[3])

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

    def test_window_and_ranges_match_full_history_across_steering_and_controls(self):
        self.timings()
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            for pos, text in [(8, "<send_user_message_question_reply>[]"), (9, "补充" * 240),
                              (10, "<send_user_message_question_reply>[]")]:
                db.execute("INSERT INTO thread_items VALUES(?,?,?,?,?,?)", (
                    THREAD, pos, 0, pos, "userMessage", json.dumps({"content": [{"type": "text", "text": text}]})))
        prompts = reader.read(self.home, THREAD, self.cwd)
        items = reader.read(self.home, THREAD, self.cwd, transcript=True)
        self.assertEqual(len(prompts[1]["text"]), 384)
        self.assertEqual(items[1]["text"], "补充" * 240)
        self.assertTrue(items[1]["answer"])
        self.assertNotIn("work", items[0])
        for count in (1, 12, 124, 1000):
            page = reader.request(self.home, THREAD, self.cwd, "window", str(count))
            self.assertEqual(page, {"prompts": prompts, "items": items[-count:]})
            snapshot = reader.request(self.home, THREAD, self.cwd, "snapshot", str(count))
            self.assertEqual(snapshot, {**page, "cache": items[:-count], "native": False})
            self.assertNotRegex(str(snapshot), "echo test|output|change|working|private|send_user_message")
        for first, last in [(0, 0), (1, 1), (0, 1), (1, 12), (7, 124)]:
            page = reader.request(self.home, THREAD, self.cwd, "range",
                                  str(items[first]["ordinal"]), str(items[last]["ordinal"]))
            self.assertEqual(page, items[first:last + 1])

    def test_pages_do_not_load_replies_outside_requested_ordinals(self):
        # Old stores can have missing timing columns and unreadable older answers.
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            db.execute("UPDATE thread_items SET item_json='broken' WHERE turn_id=10 AND item_id=3")
        page = reader.read(self.home, THREAD, self.cwd, window=2)
        self.assertEqual(len(page["prompts"]), 124)
        self.assertEqual([item["ordinal"] for item in page["items"]], [1221, 1231])
        self.assertEqual(reader.read(self.home, THREAD, self.cwd, span=(1, 11))[0]["ordinal"], 1)
        with self.assertRaises(json.JSONDecodeError):
            reader.read(self.home, THREAD, self.cwd, span=(101, 101))
        snapshot = reader.request(self.home, THREAD, self.cwd, "snapshot", "2")
        self.assertEqual(snapshot["items"], page["items"])
        self.assertEqual(snapshot["cache"][0]["ordinal"], 111)
        self.assertFalse(snapshot["native"])

    def test_snapshot_bounds_cache_by_question_count_and_text_without_gaps(self):
        home = self.home / "long"
        home.mkdir()
        fixture(home, self.cwd, 540)
        with closing(sqlite3.connect(home / "thread_history_1.sqlite")) as db, db:
            db.execute("UPDATE thread_items SET item_json=? WHERE thread_id=? AND item_id=3",
                       (json.dumps({"text": "a" * 1024}), THREAD))
        page = reader.request(home, THREAD, self.cwd, "snapshot", "12")
        self.assertEqual(len(page["prompts"]), 540)
        self.assertEqual(len(page["items"]), 12)
        self.assertEqual(len(page["cache"]), reader.CACHE_ITEMS)
        self.assertEqual([p["ordinal"] for p in page["cache"]], [i * 10 + 1 for i in range(16, 528)])
        with closing(sqlite3.connect(home / "thread_history_1.sqlite")) as db, db:
            db.execute("UPDATE thread_items SET item_json=? WHERE turn_id=524 AND item_id=3",
                       (json.dumps({"text": "z" * reader.CACHE_CHARS}),))
        limited = reader.request(home, THREAD, self.cwd, "snapshot", "12")
        self.assertEqual(limited["cache"], page["cache"][-3:])
        self.assertEqual(limited["items"], page["items"])

    def short_thread(self):
        self.timings()
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            for table in ("thread_items", "thread_turns"):
                db.execute(f"DELETE FROM {table} WHERE thread_id=? AND turn_id NOT IN (3,4)", (THREAD,))

    def test_snapshot_native_requires_at_most_one_hundred_events_total(self):
        self.short_thread()

        def snapshot():
            return reader.request(self.home, THREAD, self.cwd, "snapshot", "1")

        self.assertEqual(snapshot()["eventCount"], 8)
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            db.executemany("INSERT INTO thread_items VALUES(?,?,?,?,?,?)", [
                (THREAD, 50 + i, 3, 100 + i, "commandExecution", '{"aggregatedOutput":"private"}')
                for i in range(92)])
        page = snapshot()
        self.assertTrue(page["native"])
        self.assertEqual(page["eventCount"], 100)
        self.assertNotIn("private", str(page))
        reduced = json.loads(reader.encode(page, len(reader.encode(page)) - 1))
        self.assertEqual(reduced, {"prompts": page["prompts"], "items": page["items"], "cache": [], "native": False})
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            db.execute("INSERT INTO thread_items VALUES(?,?,?,?,?,?)", (THREAD, 150, 4, 9, "reasoning", "{}"))
        page.pop("eventCount")
        self.assertEqual(snapshot(), {**page, "native": False})

    def test_snapshot_uncertain_restores_never_choose_native(self):
        self.short_thread()
        path = self.home / "thread_history_1.sqlite"
        original = path.read_bytes()
        for sql in [
            "UPDATE thread_turns SET status='failed' WHERE turn_id=3",
            "UPDATE thread_turns SET status='inProgress' WHERE turn_id=3",
            "UPDATE thread_turns SET final_agent_item_id=NULL WHERE turn_id=3",
            "UPDATE thread_turns SET duration_ms=NULL WHERE turn_id=3",
            "UPDATE thread_items SET item_json='{}' WHERE turn_id=3 AND item_id=3",
            "UPDATE thread_items SET turn_id=3 WHERE turn_id=4 AND item_id=1",
            """INSERT INTO thread_items SELECT thread_id, 35, turn_id, 9, item_type, item_json
               FROM thread_items WHERE rollout_ordinal=31""",
            "INSERT INTO thread_items VALUES(?, 35, 3, 9, 'userMessage', '{}')",
        ]:
            with self.subTest(sql=sql):
                path.write_bytes(original)
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute(sql, (THREAD,) if "?" in sql else ())
                result = reader.request(self.home, THREAD, self.cwd, "snapshot", "1")
                self.assertFalse(result["native"])
                self.assertNotIn("eventCount", result)

    def test_page_arguments_identity_and_empty_thread(self):
        for args in [("window",), ("window", "0"), ("window", "1", "2"), ("range", "0"),
                     ("snapshot",), ("snapshot", "-1"), ("snapshot", "0"), ("snapshot", "1", "2"),
                     ("range", "-1", "1"), ("range", "2", "1"), ("range", "1", "1e3"),
                     ("range", "0", str(2**53)), ("range", "1", "2", "3")]:
            self.assertIsNone(reader.request(self.home, THREAD, self.cwd, *args), args)
        with closing(sqlite3.connect(self.home / "thread_history_1.sqlite")) as db, db:
            db.execute("DELETE FROM thread_items WHERE thread_id=?", (THREAD,))
        for args, expected in [(("window", "2"), {"prompts": [], "items": []}), (("range", "0", "1"), []),
                               (("snapshot", "2"), {"prompts": [], "items": [], "cache": [], "native": False})]:
            self.assertIsNone(reader.request(self.home, THREAD, self.cwd + "-other", *args))
            self.assertIsNone(reader.request(self.home, "invalid", self.cwd, *args))
            self.assertEqual(reader.request(self.home, THREAD, self.cwd, *args), expected)

    def test_python_launcher_accepts_both_page_commands(self):
        source = Path(reader.__file__).read_text(encoding="utf-8")

        def launch(*args):
            raw = subprocess.check_output(
                [sys.executable, "-I", "-B", "-S", "-c", source, THREAD, self.cwd, *args],
                env={**os.environ, "CODEX_HOME": str(self.home)})
            return json.loads(raw)

        page = launch("window", "2")
        self.assertEqual(page["items"], launch("range", "1221", "1231"))
        self.assertEqual(page["prompts"], reader.read(self.home, THREAD, self.cwd))
        snapshot = launch("snapshot", "2")
        self.assertEqual(snapshot["items"], page["items"])
        self.assertEqual(snapshot["cache"] + snapshot["items"], launch("transcript"))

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
