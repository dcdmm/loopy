"""Pi extension lifecycle in temporary profiles, without a real Pi or Herdr."""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from test_install import installer


class PiInstallTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.win, self.wsl = self.root / "win user", self.root / "wsl"
        self.app = self.win / ".config/herdr-app"
        self.source = installer.PI_EXTENSION.read_bytes().replace(b"\r\n", b"\n")
        self.new = self.root / "next.js"
        self.new.write_bytes(self.source + b"\n// next release\n")

    def extension(self, home, content=None):
        path = home / ".pi/agent/extensions/loopy-timeline.js"
        path.parent.mkdir(parents=True, exist_ok=True)
        if content is not None:
            path.write_bytes(content)
        return path

    def test_shipped_version_can_be_recognized_by_future_upgrades(self):
        self.assertIn(installer.fingerprint(installer.PI_EXTENSION), installer.PI_RELEASES,
                      "Append the new Pi version to PI_RELEASES without removing older versions")

    def test_first_install_and_upgrade_sync_both_profiles_even_if_herdr_is_current(self):
        targets = [self.extension(home) for home in (self.win, self.wsl)]
        (self.app / "layouts").mkdir(parents=True)
        (self.app / "keys.json").write_bytes(b"{}")
        # Exercise real CLI publishing without recopying the unrelated icon/font bundle.
        name = "mods/loopy-timeline/main.js"
        file = installer.ROOT / name
        bundle = [(name, file, installer.fingerprint(file))]
        with patch.object(installer, "herdr_home", return_value=self.app), \
                patch.object(installer, "check_dependencies", return_value=False), \
                patch.object(installer, "bundle", return_value=bundle), \
                patch.object(installer, "pi_profiles", return_value=[self.win, self.wsl]):
            installer.main([])
            for target in targets:
                self.assertEqual(target.read_bytes(), installer.PI_EXTENSION.read_bytes())
            record = self.app / installer.MANIFEST
            before = record.read_bytes()
            crlf = self.source.replace(b"\n", b"\r\n")
            targets[0].write_bytes(crlf)
            installer.main(["--upgrade"])
            self.assertEqual(targets[0].read_bytes(), crlf)
            targets[1].unlink()
            with patch.object(installer, "PI_EXTENSION", self.new):
                installer.main(["--upgrade"])
                for target in targets:
                    self.assertEqual(target.read_bytes(), self.new.read_bytes())
                with patch.object(installer, "publish", wraps=installer.publish) as publish:
                    installer.main(["--upgrade"])
                    publish.assert_called_once_with(self.app, {})
            self.assertEqual(record.read_bytes(), before)

    def test_custom_windows_extension_is_untouched_and_does_not_block_wsl(self):
        local = self.extension(self.win, b"my extension")
        target = self.extension(self.wsl)
        with patch.object(installer, "pi_profiles", return_value=[self.win, self.wsl]):
            installer.sync_pi_profiles(self.app)
        self.assertEqual(local.read_bytes(), b"my extension")
        self.assertEqual(target.read_bytes(), installer.PI_EXTENSION.read_bytes())

    def test_pi_command_only_targets_current_profile_and_never_creates_pi(self):
        with patch.object(Path, "home", return_value=self.wsl), \
                patch.object(installer, "herdr_home", side_effect=AssertionError("unexpected Herdr lookup")):
            with self.assertRaisesRegex(SystemExit, "启动一次 Pi"):
                installer.main(["--pi"])
            self.assertFalse(self.wsl.exists())
            agent = self.wsl / ".pi/agent"
            agent.mkdir(parents=True)
            installer.main(["--pi"])
            target = agent / installer.PI_TARGET
            self.assertEqual(target.read_bytes(), installer.PI_EXTENSION.read_bytes())
            with patch.object(installer, "PI_EXTENSION", self.new):
                installer.main(["--pi"])
                self.assertEqual(target.read_bytes(), self.new.read_bytes())
            target.write_bytes(b"custom")
            with self.assertRaisesRegex(SystemExit, "已保留"):
                installer.main(["--pi"])
            self.assertEqual(target.read_bytes(), b"custom")

    def test_no_pi_updates_if_herdr_installation_fails(self):
        with patch.object(installer, "herdr_home", return_value=self.app), \
                patch.object(installer, "sync_pi_profiles") as sync, self.assertRaises(SystemExit):
            installer.main(["--upgrade"])
        sync.assert_not_called()

    def test_wsl_discovery_failure_does_not_undo_windows_install(self):
        target = self.extension(self.win)

        def profiles(app):
            yield app.parent.parent
            raise subprocess.TimeoutExpired("wsl.exe", 15)

        with patch.object(installer, "pi_profiles", profiles):
            installer.sync_pi_profiles(self.app)
        self.assertEqual(target.read_bytes(), installer.PI_EXTENSION.read_bytes())

    def test_concurrent_creation_wins_and_staging_is_cleaned_up(self):
        target = self.extension(self.win)
        owner, attr = (Path, "rename") if os.name == "nt" else (os, "link")
        original = getattr(owner, attr)

        def race(src, dest):
            target.write_bytes(b"created elsewhere")
            return original(src, dest)

        with patch.object(owner, attr, race), self.assertRaises(FileExistsError):
            installer.install_pi(self.win)
        self.assertEqual(target.read_bytes(), b"created elsewhere")
        self.assertFalse(list(target.parents[1].glob(".loopy-*")))

    def test_failed_update_preserves_previous_extension(self):
        target = self.extension(self.win, self.source)
        with patch.object(installer, "PI_EXTENSION", self.new), \
                patch.object(Path, "replace", side_effect=OSError("locked")), self.assertRaises(OSError):
            installer.install_pi(self.win)
        self.assertEqual(target.read_bytes(), self.source)
        self.assertFalse(list(target.parents[1].glob(".loopy-*")))

    @unittest.skipIf(os.name == "nt", "Windows symlinks need additional permissions")
    def test_no_redirects_through_linked_files_or_directories(self):
        target = self.extension(self.win)
        outside = self.extension(self.wsl, self.source)
        target.symlink_to(outside)
        with patch.object(installer, "PI_EXTENSION", self.new):
            with self.assertRaisesRegex(SystemExit, "路径类型"):
                installer.install_pi(self.win)
            target.unlink()
            target.parent.rmdir()
            target.parent.symlink_to(outside.parent, target_is_directory=True)
            with self.assertRaisesRegex(SystemExit, "路径类型"):
                installer.install_pi(self.win)
        self.assertEqual(outside.read_bytes(), self.source)
