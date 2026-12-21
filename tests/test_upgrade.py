"""Exercise installation and upgrades without looking up a real Herdr user."""
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from test_install import HerdrProfile, installer


class UpgradeTests(HerdrProfile):
    def setUp(self):
        super().setUp()
        self.keys = self.app / "keys.json"
        self.keys.write_bytes(b'{"global":{"ctrl-p":"keep"}}')
        self.backup = self.app / "keys.json.bak-loopy"
        self.record = self.app / installer.MANIFEST
        self.git = self.app / "mods/git-diff/main.js"
        self.timeline = self.app / "mods/loopy-timeline/turns.js"

    def upgrade(self):
        installer.install(self.app, upgrade=True)

    def snapshot(self):
        return {p.relative_to(self.app): hashlib.sha256(p.read_bytes()).digest() if p.is_file() else None
                for p in self.app.rglob("*")}

    def seed(self):
        installer.install(self.app)
        data = json.loads(self.record.read_bytes())
        for file in [self.git, self.timeline, self.app / "mods/loopy-projects/launch.js"]:
            file.write_text("older version")
            data["files"][file.relative_to(self.app).as_posix()] = installer.fingerprint(file)
        self.record.write_text(json.dumps(data))

    def test_incremental_upgrade_preserves_shortcuts_extras_and_all_user_settings(self):
        self.seed()
        self.keys.write_bytes(b'{"global":{"ctrl-shift-g":"custom"}}')
        self.assertEqual(self.backup.read_bytes(), b'{"global":{"ctrl-p":"keep"}}')
        untouched = [self.keys, self.backup, self.git.with_name("ops.js")]
        for name in ["settings.json", "programs.json", "mods/git-diff/notes.txt",
                     "mods/git-diff/gpui-kit.d.ts", "mods/loopy-projects/jsconfig.json", "fonts/Custom.ttf"]:
            path = self.app / name
            path.write_bytes(b"local")
            untouched.append(path)
        before = [(p.read_bytes(), p.stat().st_mtime_ns) for p in untouched]
        self.upgrade()
        self.assertEqual([(p.read_bytes(), p.stat().st_mtime_ns) for p in untouched], before)
        table = json.loads(self.record.read_bytes())["files"]
        for name, source, digest in installer.bundle():
            self.assertEqual(table[name], digest)
            self.assertEqual(installer.fingerprint(self.app / name), digest)
        for p in untouched[:2] + untouched[3:]:
            self.assertNotIn(p.relative_to(self.app).as_posix(), table)
        with patch.object(Path, "replace", side_effect=AssertionError("already up to date")):
            self.upgrade()
        with self.assertRaises(SystemExit):
            installer.install(self.app)

    def pre_scroll_layout(self):
        installer.install(self.app)
        self.record.unlink()
        layout = self.app / "layouts/loopy.json"
        # Reproduce the old four-tool layout, pane veil and compact link_handlers array.
        current = layout.read_text(encoding="utf-8").replace('"veil": 0,', '"veil": 0.2,')
        start = current.index('            {\n              "id": "sessions",')
        end = current.index('            {\n              "id": "files",', start)
        current = current[:start] + current[end:]
        start = current.index('        {\n          "id": "session-names",')
        end = current.index('        {\n          "id": "search-keys",', start)
        current = current[:start] + current[end:]
        start = current.index('    "loopy_scroll":')
        end = current.index('    "pane_gaps":', start)
        layout.write_text(current[:start] + current[end:], encoding="utf-8")
        return layout

    def test_scroll_upgrade_keeps_global_speed_and_existing_layout_options(self):
        layout = self.pre_scroll_layout()
        settings = self.app / "settings.json"
        original = b'{"terminal_scroll_speed":1.4,"layouts":{"loopy":{"loopy_font":false}}}'
        settings.write_bytes(original)
        self.upgrade()
        self.assertEqual(settings.read_bytes(), original)
        self.assertIn("loopy_scroll", json.loads(layout.read_bytes())["options"])
        self.assertEqual(installer.fingerprint(layout), installer.fingerprint(installer.ROOT / "layouts/loopy.json"))

    def test_legacy_layout_and_font_only_upgrade_migrate_without_a_manifest(self):
        layout = self.pre_scroll_layout()
        data = json.loads(layout.read_bytes())
        data["options"].pop("loopy_font")
        layout.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        installer.install_font(self.app)
        # --font appends its option to the end of the older layout.
        self.assertNotEqual(installer.fingerprint(layout), installer.fingerprint(installer.ROOT / "layouts/loopy.json"))
        self.upgrade()
        self.assertEqual(installer.fingerprint(layout), installer.fingerprint(installer.ROOT / "layouts/loopy.json"))
        self.assertTrue(self.record.exists())

    def test_custom_and_unknown_files_refuse_the_entire_upgrade(self):
        self.seed()
        self.timeline.write_text("hand edited")
        for legacy in (False, True):
            if legacy:
                self.record.unlink()
            before = self.snapshot()
            with self.assertRaisesRegex(SystemExit, "turns.js"):
                self.upgrade()
            self.assertEqual(before, self.snapshot())

    def test_invalid_install_record_and_missing_install_do_not_fall_back_to_overwriting(self):
        with self.assertRaises(SystemExit):
            self.upgrade()
        installer.install(self.app)
        for content in [b'', b'[]', b'{"version":2,"files":{}}', b'{broken']:
            self.record.write_bytes(content)
            with self.assertRaises((SystemExit, ValueError)):
                self.upgrade()
            self.assertEqual(self.record.read_bytes(), content)

    def test_first_install_failure_rolls_back_fonts_keys_modules_and_directories(self):
        before = self.snapshot()
        self.fail_at_manifest(lambda: installer.install(self.app))
        self.assertEqual(before, self.snapshot())
        installer.install(self.app)
        self.assertTrue(self.git.is_file())

    def fail_at_manifest(self, action):
        replace = Path.replace

        def interrupt(src, target):
            if target == self.record:
                raise PermissionError("Simulated locked manifest")
            return replace(src, target)

        with patch.object(Path, "replace", interrupt), self.assertRaisesRegex(PermissionError, "locked manifest"):
            action()

    def test_upgrade_rollback_allows_retry_and_removes_only_its_own_new_files(self):
        self.seed()
        self.timeline.unlink()
        before = self.snapshot()
        self.fail_at_manifest(self.upgrade)
        self.assertEqual(before, self.snapshot())
        self.upgrade()
        self.assertTrue(self.timeline.is_file())
        self.assertNotEqual(self.git.read_bytes(), b"older version")

    def test_interrupt_immediately_after_atomic_replacement_restores_previous_version(self):
        self.seed()
        before = self.snapshot()
        replace = Path.replace

        def interrupt(src, target):
            result = replace(src, target)
            if target == self.git and "new" in src.parts:
                raise KeyboardInterrupt()
            return result

        with patch.object(Path, "replace", interrupt), self.assertRaises(KeyboardInterrupt):
            self.upgrade()
        self.assertEqual(before, self.snapshot())
        self.upgrade()

    def test_interrupt_during_rollback_never_discards_the_last_copy(self):
        self.seed()
        replace = Path.replace

        def interrupt(src, target):
            if target == self.timeline:
                raise PermissionError("locked")
            if target == self.git and "before" in src.parts:
                raise KeyboardInterrupt()
            return replace(src, target)

        with patch.object(Path, "replace", interrupt), self.assertRaises((KeyboardInterrupt, SystemExit)):
            self.upgrade()
        saved, = self.app.glob(".loopy-*/before/mods/git-diff/main.js")
        self.assertEqual(saved.read_bytes(), b"older version")

    def test_interrupted_upgrade_preserves_an_edit_during_rollback_and_its_backup(self):
        self.seed()
        replace = Path.replace

        def interrupt(src, target):
            if target == self.timeline:
                self.git.write_bytes(b"concurrent edit")
                raise KeyboardInterrupt()
            return replace(src, target)

        with patch.object(Path, "replace", interrupt), self.assertRaisesRegex(SystemExit, "备份目录"):
            self.upgrade()
        self.assertEqual(self.git.read_bytes(), b"concurrent edit")
        saved, = self.app.glob(".loopy-*/before/mods/git-diff/main.js")
        self.assertEqual(saved.read_bytes(), b"older version")

    def test_concurrent_shortcut_edit_stops_install_without_overwriting_the_edit(self):
        replace = Path.replace

        def change_keys(src, target):
            if target == self.backup:
                self.keys.write_bytes(b'{"global":{"ctrl-k":"added"}}')
            return replace(src, target)

        with patch.object(Path, "replace", change_keys), self.assertRaisesRegex(SystemExit, "keys.json"):
            installer.install(self.app)
        self.assertFalse(self.git.exists())
        self.assertFalse(self.backup.exists())
        self.assertEqual(self.keys.read_bytes(), b'{"global":{"ctrl-k":"added"}}')

    @unittest.skipIf(os.name == "nt", "Windows symlinks need additional permissions")
    def test_nested_link_cannot_redirect_the_upgrade_to_another_app(self):
        self.seed()
        with tempfile.TemporaryDirectory() as folder:
            outside = Path(folder) / "original"
            self.git.parent.rename(outside)
            self.git.parent.symlink_to(outside, target_is_directory=True)
            with self.assertRaisesRegex(SystemExit, "路径类型"):
                self.upgrade()
            self.assertEqual((outside / "main.js").read_text(), "older version")
