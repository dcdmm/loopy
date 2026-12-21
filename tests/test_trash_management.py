"""Exercise the WSL trash policy with disposable data and a controlled clock."""
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch
from urllib.parse import quote


SCRIPT = Path(__file__).resolve().parents[1] / "mods/file-explorer/trash.py"
spec = importlib.util.spec_from_file_location("managed_trash", SCRIPT)
trash = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trash)
DAY = 86400
GB = 2 ** 30
POLICY = dict(autoClean=True, retentionDays=30, maxSizeGB=5, intervalDays=1)


@unittest.skipUnless(sys.platform == "linux", "WSL trash uses Linux renameat2")
class TrashManagementTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        data = self.root / "user data"
        self.files = data / "Trash/files"
        self.info = data / "Trash/info"
        env = patch.dict(os.environ, HOME=str(self.root), XDG_DATA_HOME=str(data),
                         XDG_STATE_HOME=str(self.root / "state"), XDG_CACHE_HOME=str(self.root / "cache"))
        env.start()
        self.addCleanup(env.stop)
        self.start = int(time.time())

    def cli(self, *args):
        output = subprocess.check_output(
            [sys.executable, "-I", "-B", "-S", "-c", SCRIPT.read_text(), *args], timeout=5)
        return json.loads(output)

    def add(self, name, size=3, after=0):
        path = self.root / name
        with path.open("wb") as f:
            f.truncate(size)  # Sparse even for the quota tests.
        with patch.object(trash.time, "time", return_value=self.start + after):
            return trash.recycle("trash", str(path))["trashed"]

    def clean(self, after, **options):
        with patch.object(trash.time, "time", return_value=self.start + after):
            return trash.manage("cleanup", json.dumps({**POLICY, **options}))["removed"]

    def test_listing_provides_a_persistent_restore_receipt_without_overwriting(self):
        self.assertEqual(self.cli("list")["items"], [])
        path = self.root / "资料 #1\n%.md"
        path.write_bytes(b"original")
        ticket = self.cli("trash", path)["trashed"]
        listing = self.cli("list")
        self.assertEqual((listing["totalCount"], listing["totalBytes"]), (1, 8))
        item, = listing["items"]
        self.assertEqual((item["ticket"], item["path"], item["size"]), (ticket, str(path), 8))
        self.assertLessEqual(self.start, item["deletedAt"])
        self.assertLessEqual(item["deletedAt"], time.time())
        path.write_bytes(b"new")
        self.assertIn("error", self.cli("restore", path, item["ticket"]))
        self.assertEqual(path.read_bytes(), b"new")
        path.rename(self.root / "saved")
        self.assertEqual(self.cli("restore", path, item["ticket"]), {})
        self.assertEqual(path.read_bytes(), b"original")
        self.assertEqual(self.cli("list")["totalBytes"], 0)

    def test_previous_version_and_foreign_items_are_never_counted_or_purged(self):
        self.add("owned")
        for name in ("other", "legacy." + "a" * 24):
            (self.files / name).write_bytes(b"other app")
            path = quote(str(self.root / name.split(".")[0]))
            info = self.info / (name + ".trashinfo")
            info.write_text(f"[Trash Info]\nPath={path}\nDeletionDate=2000-01-01T00:00:00\n")
            info.chmod(0o600)
        listing = trash.manage("list")
        self.assertEqual((listing["totalCount"], listing["totalBytes"]), (1, 3))
        self.assertEqual(self.clean(31 * DAY), 1)
        self.add("another")
        confirm = json.dumps({"snapshot": trash.manage("list")["snapshot"]})
        self.assertEqual(self.cli("empty", confirm)["removed"], 1)
        self.assertEqual([p.read_bytes() for p in self.files.iterdir()], [b"other app"] * 2)
        self.assertEqual(len(list(self.info.iterdir())), 2)

    def test_pages_share_the_same_snapshot_and_cover_the_entire_selection(self):
        tickets = [self.add("same name", after=i) for i in range(41)]
        first = self.cli("list")
        last = self.cli("list", '{"page":99}')
        self.assertEqual((first["page"], first["pages"], len(first["items"])), (1, 2, 40))
        self.assertEqual((last["page"], last["totalCount"], last["totalBytes"]), (2, 41, 123))
        self.assertEqual([i["ticket"] for i in first["items"] + last["items"]], tickets[::-1])
        self.assertEqual(first["snapshot"], last["snapshot"])
        confirm = json.dumps({"snapshot": last["snapshot"]})
        self.assertEqual(self.cli("empty", confirm)["removed"], 41)
        self.assertFalse(list(self.files.iterdir()))

    def test_empty_requires_a_current_snapshot_and_never_follows_directory_links(self):
        outside = self.root / "other"
        outside.mkdir()
        target = outside / "keep"
        target.write_bytes(b"x" * 8192)
        folder = self.root / "folder"
        folder.mkdir()
        (folder / "child").write_bytes(b"abc")
        (folder / "link").symlink_to(outside)
        trash.recycle("trash", str(folder))
        listing = trash.manage("list")
        self.assertGreaterEqual(listing["totalBytes"], 3)
        self.assertLess(listing["totalBytes"], 8192)
        self.add("arrived after confirmation")
        for stale in ({}, {"snapshot": "../other"}, {"snapshot": listing["snapshot"]}):
            self.assertIn("error", self.cli("empty", json.dumps(stale)))
            self.assertEqual(trash.manage("list")["totalCount"], 2)
        confirm = json.dumps({"snapshot": trash.manage("list")["snapshot"]})
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: self.cli("empty", confirm), range(2)))
        self.assertEqual(sum(r.get("removed", 0) for r in results), 2)
        self.assertFalse(list(self.files.iterdir()))
        self.assertFalse(list(self.info.iterdir()))
        self.assertEqual(target.read_bytes(), b"x" * 8192)

    def test_replaced_contents_and_metadata_are_skipped_by_manual_and_scheduled_cleanup(self):
        self.add("changed")
        item, = self.files.iterdir()
        self.add("redirected")
        record, = self.info.glob("redirected.*.trashinfo")
        self.add("valid")
        confirm = json.dumps({"snapshot": trash.manage("list")["snapshot"]})
        item.rename(self.root / "original")
        item.write_bytes(b"replacement")
        record.rename(self.root / "displaced")
        record.symlink_to(self.root / "displaced")
        self.assertIn("error", self.cli("empty", confirm))
        self.assertEqual(self.clean(31 * DAY), 1)
        self.assertEqual(item.read_bytes(), b"replacement")
        self.assertTrue(record.is_symlink())
        self.assertTrue((self.root / "displaced").exists())
        self.assertEqual(len(list(self.files.iterdir())), 2)

    def test_disabled_or_invalid_policy_does_not_delete_even_over_quota(self):
        self.add("keep", 2 * GB)
        self.assertEqual(self.clean(31 * DAY, autoClean=False, maxSizeGB=1), 0)
        for invalid in ({"autoClean": 1}, {"retentionDays": 0}, {"maxSizeGB": 1.5},
                        {"intervalDays": -1}, {"retentionDays": True}):
            with self.subTest(invalid=invalid):
                self.assertIn("error", self.cli("cleanup", json.dumps({**POLICY, **invalid})))
        self.assertEqual(trash.manage("list")["totalBytes"], 2 * GB)

    def test_expiration_uses_deletion_time_and_respects_the_check_interval(self):
        path = self.root / "ancient content"
        path.write_bytes(b"old")
        os.utime(path, (1, 1))
        trash.recycle("trash", str(path))
        self.assertEqual(self.clean(29 * DAY, intervalDays=2), 0)
        self.assertEqual(self.clean(30 * DAY + 600, intervalDays=2), 0)
        self.assertEqual(self.clean(31 * DAY + 600, intervalDays=2), 1)
        self.assertEqual(trash.manage("list")["totalCount"], 0)

    def test_quota_removes_oldest_first_and_protects_the_undo_window(self):
        self.add("older", GB // 2 + 1)
        latest = self.add("newer", GB // 2, after=600)
        self.assertEqual(self.clean(1200, maxSizeGB=1), 1)
        self.assertEqual([item["ticket"] for item in trash.manage("list")["items"]], [latest])
        fresh = self.add("too large", GB + 1, after=2 * DAY)
        self.assertEqual(self.clean(2 * DAY + 299, maxSizeGB=1), 1)
        self.assertEqual([item["ticket"] for item in trash.manage("list")["items"]], [fresh])
        self.assertEqual(self.clean(4 * DAY, maxSizeGB=1), 1)

    def test_replacement_after_revalidation_is_never_removed(self):
        self.add("selected")
        snapshot = trash.manage("list")["snapshot"]
        real = trash.managed
        calls = 0

        def replace(*args):
            nonlocal calls
            calls += 1
            result = real(*args)
            if calls == 2:
                item, = self.files.iterdir()
                item.rename(self.root / "saved")
                item.write_text("replacement")
            return result

        with patch.object(trash, "managed", side_effect=replace), self.assertRaises(ValueError):
            trash.manage("empty", json.dumps({"snapshot": snapshot}))
        self.assertEqual(next(self.files.iterdir()).read_text(), "replacement")

    def test_changed_nested_files_and_untrusted_mounts_invalidate_empty(self):
        folder = self.root / "folder"
        (folder / "child").mkdir(parents=True)
        (folder / "child/file").write_text("abc")
        trash.recycle("trash", str(folder))
        snapshot = trash.manage("list")["snapshot"]
        nested = next(self.files.iterdir()) / "child/file"
        nested.rename(self.root / "saved")
        nested.write_text("xyz")
        self.assertIn("error", trash.manage("empty", json.dumps({"snapshot": snapshot})))
        with patch.object(trash, "mount_id", side_effect=[1, 1, 2]):
            self.assertEqual(trash.manage("list")["totalCount"], 0)
        self.assertEqual(nested.read_text(), "xyz")

    def test_filesystems_without_attributes_keep_standard_undo_and_skip_management(self):
        with patch.object(os, "setxattr", side_effect=OSError("unsupported")):
            ticket = self.add("file")
        self.assertEqual(trash.manage("list")["totalCount"], 0)
        self.assertEqual(self.clean(31 * DAY), 0)
        self.assertEqual(trash.recycle("restore", str(self.root / "file"), ticket), {})
