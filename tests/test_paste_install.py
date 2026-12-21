"""Exercise the optional Windows clipboard helper without a compiler or real profile."""
import hashlib
import json
import os
import stat
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

from test_install import HerdrProfile, installer


class ClipboardInstallTests(HerdrProfile):
    def setUp(self):
        super().setUp()
        self.exe = self.app / installer.CLIPBOARD_EXE
        self.record = self.app / installer.MANIFEST
        self.src = self.app / "test-source.cs"
        self.src.write_bytes(b"original")

    def publish(self, build, upgrade=True):
        bundle = [(installer.CLIPBOARD_SOURCE, self.src, installer.fingerprint(self.src))]
        with patch.object(installer, "bundle", return_value=bundle), \
                patch.object(installer, "compile_clipboard", side_effect=build):
            installer.install(self.app, upgrade=upgrade)
        return json.loads(self.record.read_bytes())

    def test_reuse_known_build_and_recover_after_failed_upgrade(self):
        first = b"MZ\r\noriginal"
        m = self.publish([first], upgrade=False)
        self.assertEqual(m["clipboard"], installer.fingerprint(self.src))
        self.assertEqual(m["files"][installer.CLIPBOARD_EXE], hashlib.sha256(first).hexdigest())
        self.assertEqual(m, self.publish(AssertionError("unnecessary build")))

        self.src.write_bytes(b"next")
        failed = self.publish(subprocess.TimeoutExpired("compiler", 30))
        self.assertNotIn("clipboard", failed)
        self.assertEqual(self.exe.read_bytes(), first)
        self.assertEqual((self.app / installer.CLIPBOARD_SOURCE).read_bytes(), b"next")
        updated = self.publish([b"MZ next"])
        self.assertEqual(updated["clipboard"], installer.fingerprint(self.src))
        self.assertEqual(self.exe.read_bytes(), b"MZ next")
        self.exe.unlink()
        self.publish([b"MZ restored"])
        self.assertEqual(self.exe.read_bytes(), b"MZ restored")

    def test_no_compiler_then_user_file_is_never_enrolled_or_overwritten(self):
        m = self.publish(FileNotFoundError("compiler"), upgrade=False)
        self.assertEqual(set(m), {"version", "files"})
        self.assertNotIn(installer.CLIPBOARD_EXE, m["files"])
        self.assertFalse(self.exe.exists())
        self.exe.write_bytes(b"personal")
        self.assertEqual(m, self.publish(AssertionError("would overwrite")))
        self.assertEqual(self.exe.read_bytes(), b"personal")

    def test_local_binary_edit_disables_helper_without_touching_file(self):
        self.publish([b"MZ\r\n"], upgrade=False)
        self.exe.write_bytes(b"MZ\n")
        if os.name != "nt":
            self.exe.chmod(0o600)
        mode = self.exe.stat().st_mode
        m = self.publish(AssertionError("would overwrite"))
        self.assertNotIn("clipboard", m)
        self.assertNotIn(installer.CLIPBOARD_EXE, m["files"])
        self.assertEqual(self.exe.read_bytes(), b"MZ\n")
        self.assertEqual(self.exe.stat().st_mode, mode)

    @unittest.skipIf(os.name == "nt", "WSL file modes")
    def test_wsl_builds_and_repairs_only_the_verified_helper_in_staging(self):
        first = self.publish([b"MZ first"], upgrade=False)
        self.assertTrue(self.exe.stat().st_mode & stat.S_IXUSR)
        self.assertFalse((self.app / installer.CLIPBOARD_SOURCE).stat().st_mode & stat.S_IXUSR)
        self.exe.chmod(0o600)
        other = self.app / "original"
        os.link(self.exe, other)
        self.assertEqual(self.publish(AssertionError("unnecessary rebuild")), first)
        self.assertEqual(stat.S_IMODE(self.exe.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(other.stat().st_mode), 0o600)
        inode = self.exe.stat().st_ino
        self.assertEqual(self.publish(AssertionError("unnecessary rebuild")), first)
        self.assertEqual(self.exe.stat().st_ino, inode)
        self.src.write_bytes(b"next")
        self.publish([b"MZ next"])
        self.assertEqual(stat.S_IMODE(self.exe.stat().st_mode), 0o700)

    @unittest.skipIf(os.name == "nt", "WSL file modes")
    def test_wsl_permission_repair_rolls_back_on_interrupted_publish(self):
        self.publish([b"MZ first"], upgrade=False)
        self.exe.chmod(0o640)
        original = Path.replace

        def interrupted(src, dest):
            result = original(src, dest)
            if dest == self.exe and "new" in src.parts:
                self.assertEqual(stat.S_IMODE(dest.stat().st_mode), 0o740)
                raise OSError("interrupted")
            return result

        with patch.object(Path, "replace", interrupted), self.assertRaisesRegex(OSError, "interrupted"):
            self.publish(AssertionError("unnecessary rebuild"))
        self.assertEqual(stat.S_IMODE(self.exe.stat().st_mode), 0o640)
        self.assertEqual(self.exe.read_bytes(), b"MZ first")
        self.assertFalse(any(p.is_dir() for p in self.app.glob(".loopy-*")))

    def test_concurrent_file_creation_wins_and_install_rolls_back(self):
        owner, name = (Path, "rename") if os.name == "nt" else (os, "link")
        original = getattr(owner, name)

        def race(src, dest):
            if dest == self.exe:
                self.exe.write_bytes(b"personal")
            return original(src, dest)

        self.publish([None], upgrade=False)
        before = self.record.read_bytes()
        with patch.object(owner, name, race), self.assertRaises(FileExistsError):
            self.publish([b"MZ"])
        self.assertEqual(self.exe.read_bytes(), b"personal")
        self.assertEqual(self.record.read_bytes(), before)
        self.assertFalse(any(p.is_dir() for p in self.app.glob(".loopy-*")))
