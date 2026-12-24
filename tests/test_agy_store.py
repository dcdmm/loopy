"""Synthetic Antigravity CLI databases only. Nothing accesses a real agent."""

import importlib.util
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path


MODULE = Path(__file__).resolve().parents[1] / "mods" / "loopy-sessions" / "agy_store.py"
spec = importlib.util.spec_from_file_location("agy_store", MODULE)
agy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agy)
ID = "328c713b-1111-4444-9999-bbbbbbbbbbbb"


def varint(value):
    data = bytearray()
    while value >= 128:
        data.append((value & 127) + 128)
        value >>= 7
    return bytes(data) + bytes([value])


def field(key, data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    return varint(8 * key + 2) + varint(len(data)) + data


def user(text):
    return 14, b"\x08\x0e\x20\x03" + field(19, field(2, text) + field(3, "context"))


def answer(text):
    return 15, field(20, field(3, "hidden thoughts") + field(7, "tool input") + field(1, text))


class AgyStoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "Test # 用户"
        self.folder = self.home / ".gemini" / "antigravity-cli" / "conversations"
        self.folder.mkdir(parents=True)
        self.path = self.folder / (ID + ".db")

    def make(self, steps, meta=None, cascade=ID):
        if meta is None:
            meta = field(1, field(1, "file:///workspace")) + field(7, "file:///workspace/sub%20dir")
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript("""
                CREATE TABLE trajectory_meta (cascade_id text);
                CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY, data blob);
                CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, step_payload blob);
            """)
            db.execute("INSERT INTO trajectory_meta VALUES (?)", (cascade,))
            db.execute("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", (meta,))
            db.executemany("INSERT INTO steps VALUES (?,?,?)",
                           [(i, *step) for i, step in enumerate(steps)])
            db.commit()

    def test_candidates_ignore_sidecars_unrelated_files_and_the_desktop_store(self):
        self.assertEqual(list(agy.candidates(self.home / "missing")), [])
        self.make([user("hello")])
        for name in ("other.db", ID + ".db-wal", ID + ".db-shm", ID + ".pb"):
            (self.folder / name).touch()
        desktop = self.home / ".gemini" / "antigravity" / "conversations"
        desktop.mkdir(parents=True)
        (desktop / self.path.name).touch()
        self.assertEqual(list(agy.candidates(self.home)), [self.path])

    def test_list_reads_only_first_prompt_and_preview_selects_visible_messages(self):
        reply = "结果已准备好。\n" + "a" * 240
        self.make([(101, field(19, field(2, "internal"))), user("  第一个\n 问题  "),
                   (132, field(20, field(1, "tool output"))), answer(""), answer(reply),
                   user("第二个问题"), answer("done")])
        before = self.path.read_bytes()
        result = agy.read(self.path)
        self.assertEqual(result["id"], ID)
        self.assertEqual(result["title"], "第一个 问题")
        self.assertEqual(result["cwd"], "/workspace/sub dir")
        self.assertEqual(result["messages"], [{"role": "user", "text": "第一个\n 问题"}])
        full = agy.read(self.path, full=True)
        self.assertEqual(agy.read(self.path, full=True, consume=list), full)
        self.assertEqual(agy.read(self.path, full=True, latest="reply")["messages"], full["messages"][-1:])
        self.assertEqual(full["messages"], result["messages"] + [
            {"role": "assistant", "text": reply},
            {"role": "user", "text": "第二个问题"},
            {"role": "assistant", "text": "done"},
        ])
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(list(self.folder.iterdir()), [self.path])

    def test_windows_workspace_decodes_unicode_and_ignores_parent_repo(self):
        self.make([user("hello")], field(1, field(1, "file:///D:/Dev/%E4%BB%A3%E7%A0%81%20dir")
                                         + field(2, "file:///D:/Dev")))
        self.assertEqual(agy.read(self.path)["cwd"], "D:\\Dev\\代码 dir")

    def test_damaged_steps_and_oversize_payloads_do_not_hide_other_messages(self):
        self.make([(14, b"\x9a\x01\x0a\x01"), (14, b"\x80" * 32), (14, b"\x0b"),
                   (14, field(19, field(2, b"\xff"))), user("ok"),
                   answer("x" * agy._MAX_STEP), answer("visible")])
        result = agy.read(self.path, full=True)
        self.assertEqual([m["text"] for m in result["messages"]], ["ok", "visible"])

    def test_no_launch_identity_from_empty_foreign_or_malformed_db(self):
        self.assertIsNone(agy.read(self.path))
        self.assertFalse(self.path.exists())
        self.path.write_bytes(b"not a database")
        self.assertIsNone(agy.read(self.path))
        self.path.unlink()
        self.make([])
        self.assertIsNone(agy.read(self.path))
        self.path.unlink()
        self.make([user("hello")], cascade="different")
        self.assertIsNone(agy.read(self.path))

    def test_nonlocal_or_invalid_folders_are_rejected(self):
        for value in ("https://example.org", "file://other/share", "file:relative",
                      "file:///dir%00", "file:///dir%0A", "file:////server/share"):
            with self.subTest(value=value):
                self.make([user("hello")], field(7, value))
                self.assertIsNone(agy.read(self.path))
                self.path.unlink()

    def test_symlinked_file_is_skipped(self):
        target = self.home / "other.db"
        target.touch()
        try:
            self.path.symlink_to(target)
        except OSError:
            self.skipTest("symlinks unavailable")
        self.assertEqual(list(agy.candidates(self.home)), [])
        self.assertIsNone(agy.read(self.path))

    def test_large_threads_preserve_first_title_and_preview_latest_steps(self):
        self.make([user("first"), *[answer(str(i)) for i in range(4200)]])
        data = agy.read(self.path, full=True)
        self.assertEqual(data["title"], "first")
        self.assertEqual(data["messages"][-1]["text"], "4199")
        self.assertLessEqual(len(data["messages"]), 4096)
