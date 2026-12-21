"""WSL Files must never use the real home trash in tests."""
import errno
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.parse import unquote


SCRIPT = Path(__file__).resolve().parents[1] / "mods/file-explorer/trash.py"
spec = importlib.util.spec_from_file_location("explorer_trash", SCRIPT)
trash = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trash)


@unittest.skipUnless(sys.platform == "linux", "WSL helper uses Linux renameat2")
class WslTrashTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.project = self.root / "project"
        self.project.mkdir()
        self.file = self.project / ".env"
        self.file.write_bytes(b"private")
        self.data = self.root / "user data"
        self.bin = self.data / "Trash"
        self.info = self.bin / "info"
        self.files = self.bin / "files"
        env = patch.dict(os.environ, HOME=str(self.root), XDG_DATA_HOME=str(self.data))
        env.start()
        self.addCleanup(env.stop)

    def cli(self, *args):
        result = subprocess.run([sys.executable, "-I", "-B", "-S", "-c", SCRIPT.read_text(), *args],
                                 text=True, check=True, capture_output=True, timeout=5)
        return json.loads(result.stdout)

    def move(self, path):
        return trash.recycle("trash", str(path))["trashed"]

    def test_cli_recovers_exact_name_and_metadata_even_with_newlines_and_long_unicode(self):
        file = self.project / ("资料 %23\n" + "文" * 79)
        self.file.rename(file)
        ticket = self.cli("trash", file)["trashed"]
        self.assertFalse(file.exists())
        item, = self.files.iterdir()
        record, = self.info.iterdir()
        self.assertEqual(record.name, item.name + ".trashinfo")
        header, path, date = record.read_text().splitlines()
        self.assertEqual(header, "[Trash Info]")
        self.assertEqual(unquote(path), "Path=" + str(file))
        self.assertRegex(date, r"^DeletionDate=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$")
        for d in (self.bin, self.files, self.info, record):
            self.assertEqual(d.stat().st_mode & 0o077, 0)
        self.assertEqual(self.cli("restore", file, ticket), {})
        self.assertEqual(file.read_bytes(), b"private")
        self.assertFalse(item.exists())
        self.assertFalse(record.exists())

    def test_default_location_and_no_collision_or_overwrite(self):
        del os.environ["XDG_DATA_HOME"]
        first = self.move(self.file)
        self.file.write_bytes(b"another")
        second = self.move(self.file)
        path = self.root / ".local/share/Trash/files"
        self.assertEqual(len(list(path.iterdir())), 2)
        self.assertEqual(self.cli("restore", self.file, second), {})
        self.assertIn("error", self.cli("restore", self.file, first))
        self.assertEqual(self.file.read_bytes(), b"another")
        self.file.rename(self.project / "saved")
        self.assertEqual(self.cli("restore", self.file, first), {})
        self.assertEqual(self.file.read_bytes(), b"private")

    def test_directory_and_links_move_without_dereferencing(self):
        for dest in [self.project, self.root / "missing"]:
            link = self.root / "link"
            link.symlink_to(dest)
            ticket = self.move(link)
            self.assertFalse(link.is_symlink())
            self.assertEqual(self.file.read_bytes(), b"private")
            trash.recycle("restore", str(link), ticket)
            self.assertEqual(os.readlink(link), str(dest))
            link.unlink()
        ticket = self.move(self.project)
        self.project.mkdir()
        with self.assertRaises(FileExistsError):
            trash.recycle("restore", str(self.project), ticket)
        self.project.rmdir()
        trash.recycle("restore", str(self.project), ticket)
        self.assertEqual(self.file.read_bytes(), b"private")

    def test_refuse_redirected_parents_traversal_and_trash_itself(self):
        linked = self.root / "link"
        linked.symlink_to(self.project)
        for path in ("relative", "/", str(self.root) + "/../other", linked / ".env",
                     self.root, self.data, self.bin, self.files / "entry"):
            with self.subTest(path=path), self.assertRaises((ValueError, OSError)):
                self.move(path)
        self.assertFalse(self.bin.exists())
        self.assertTrue(self.file.exists())

    def test_unsafe_or_linked_trash_untouched(self):
        self.bin.mkdir(mode=0o755, parents=True)
        self.bin.chmod(0o755)
        with self.assertRaises(ValueError):
            self.move(self.file)
        self.bin.chmod(0o700)
        self.files.symlink_to(self.project)
        with self.assertRaises(OSError):
            self.move(self.file)
        self.assertEqual(list(self.project.iterdir()), [self.file])

    def test_replaced_parent_and_invalid_receipts_cannot_redirect_undo(self):
        ticket = self.move(self.file)
        self.project.rename(self.root / "old")
        self.project.mkdir()
        for target, receipt in [(self.file, ticket), (self.root / "old/.env", ticket),
                                (self.file, "../entry"), (self.file, ticket + "0")]:
            with self.assertRaises(ValueError):
                trash.recycle("restore", str(target), receipt)
        self.assertFalse(self.file.exists())
        self.assertFalse((self.root / "old/.env").exists())
        self.assertEqual(next(self.files.iterdir()).read_bytes(), b"private")

    def test_replaced_trashed_item_or_linked_info_cannot_be_restored(self):
        ticket = self.move(self.file)
        item, = self.files.iterdir()
        item.rename(self.root / "saved")
        item.write_bytes(b"replacement")
        with self.assertRaises(ValueError):
            trash.recycle("restore", str(self.file), ticket)
        record, = self.info.iterdir()
        record.rename(self.root / "record")
        record.symlink_to(self.root / "record")
        with self.assertRaises(OSError):
            trash.recycle("restore", str(self.file), ticket)
        self.assertFalse(self.file.exists())
        self.assertEqual((self.root / "saved").read_bytes(), b"private")

    def test_metadata_failure_and_cross_mount_refusal_leave_original_intact(self):
        for obj, method, code in [(os, "fsync", errno.ENOSPC), (trash, "move", errno.EXDEV)]:
            with patch.object(obj, method, side_effect=OSError(code, "failed")), self.assertRaises(OSError):
                self.move(self.file)
            self.assertEqual(self.file.read_bytes(), b"private")
            self.assertFalse(list(self.info.iterdir()))
            self.assertFalse(list(self.files.iterdir()))
