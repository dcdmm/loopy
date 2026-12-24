"""Exercise Loopy installation in isolated Herdr profiles."""
import filecmp
import json
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import install as installer


class HerdrProfile(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.app = Path(folder.name)
        (self.app / "layouts").mkdir()
        (self.app / "keys.json").write_text("{}")

    def four_tool_layout(self):
        old = json.loads((installer.ROOT / "layouts/loopy.json").read_bytes())
        old.pop("resizable")
        sidebar = next(n for n in old["children"] if n["id"] == "sidebar")
        sidebar["children"] = next(n for n in sidebar["children"] if n["id"] == "sidebar-content")["children"]
        sidebar.update(type="column", min=260)
        body = next(n for n in sidebar["children"] if n["id"] == "panel-body")
        body["children"] = [n for n in body["children"] if n["id"] != "sessions"]
        work = next(n for n in old["children"] if n["id"] == "work")
        work["children"] = [n for n in work["children"] if n["id"] != "session-names"]
        return old


class FilesSettingsTests(HerdrProfile):
    def setUp(self):
        super().setUp()
        self.config = self.app / "loopy" / "settings.json"

    def test_new_settings_match_the_dialog_defaults_and_are_not_managed_assets(self):
        installer.install(self.app)
        dialog = (installer.ROOT / "mods/file-explorer/exclude.js").read_text(encoding="utf-8")
        literals = re.search(r"DEFAULT_EXCLUDES = Object\.freeze\((\{.*?\})\)", dialog, re.S).group(1)
        defaults = json.loads(re.sub(r",\s*}", "}", literals))
        store = (installer.ROOT / "mods/file-explorer/exclude-store.js").read_text(encoding="utf-8")
        policy = json.loads(re.search(r"TRASH_DEFAULTS = Object\.freeze\((\{.*?\})\)", store, re.S).group(1))
        self.assertEqual(json.loads(self.config.read_bytes()), {"files.exclude": defaults, "files.trash": policy})
        manifest = json.loads((self.app / installer.MANIFEST).read_bytes())
        self.assertNotIn("loopy/settings.json", manifest["files"])

    def test_upgrade_migrates_only_exclusions_and_preserves_empty_rules_and_disabled_state(self):
        installer.install(self.app)
        settings = self.app / "settings.json"
        shared = self.app / "shared.json"
        original = b'{"layouts":{"loopy":{"files_exclude":false}}}'
        settings.write_bytes(original)
        for rules in ({"**/缓存": True, "**/out": False}, {}):
            self.config.unlink()  # Before this version, preferences lived only in Herdr.
            data = json.dumps({"files.exclude": rules, "other": 3}).encode("utf-8-sig")
            shared.write_bytes(data)
            installer.install(self.app, upgrade=True)
            self.assertEqual(json.loads(self.config.read_bytes()),
                             {"files.exclude": rules, "files.excludeEnabled": False, "files.trash": installer.DEFAULT_TRASH})
            self.assertEqual(shared.read_bytes(), data)
            self.assertEqual(settings.read_bytes(), original)

    def test_preserve_existing_config_even_when_in_the_middle_of_an_edit(self):
        self.config.parent.mkdir()
        self.config.write_bytes(b'{"files.exclude": {\r\n')
        before = self.config.stat().st_mtime_ns
        for upgrade in (False, True):
            installer.install(self.app, upgrade=upgrade)
            self.assertEqual(self.config.read_bytes(), b'{"files.exclude": {\r\n')
            self.assertEqual(self.config.stat().st_mtime_ns, before)

    def test_settings_created_concurrently_win_before_atomic_publish(self):
        self.config.parent.mkdir()
        link = os.link

        def create_first(src, dest):
            if dest == self.config:
                self.config.write_text("concurrent")
            link(src, dest)

        with patch.object(os, "link", create_first), self.assertRaises(FileExistsError):
            installer.install(self.app)
        self.assertEqual(self.config.read_text(), "concurrent")
        self.assertFalse((self.app / installer.MANIFEST).exists())
        self.assertFalse((self.app / "mods").exists())

    @unittest.skipIf(os.name == "nt", "Windows symlinks need additional permissions")
    def test_refuse_linked_settings_directory_or_file(self):
        with tempfile.TemporaryDirectory() as other:
            self.config.parent.symlink_to(other, target_is_directory=True)
            with self.assertRaisesRegex(SystemExit, "路径类型"):
                installer.install(self.app)
            self.config.parent.unlink()
            self.config.parent.mkdir()
            self.config.symlink_to(Path(other) / "file")
            with self.assertRaisesRegex(SystemExit, "路径类型"):
                installer.install(self.app)
            self.assertEqual(list(Path(other).iterdir()), [])


class SessionsInstallTests(HerdrProfile):
    def test_upgrade_adds_history_to_an_existing_layout_without_replacing_preferences(self):
        layout = "layouts/loopy.json"
        original = json.dumps(self.four_tool_layout()).encode()
        bundle = installer.bundle

        def previous():
            for name, src, digest in bundle():
                if name == layout:
                    yield name, original, installer.digest(Path(name), original)
                elif not name.startswith("mods/loopy-sessions/") and name != "mods/loopy-timeline/node.sh":
                    yield name, src, digest

        with patch.object(installer, "bundle", previous):
            installer.install(self.app)
        (self.app / "layouts/.state").mkdir(exist_ok=True)
        settings = {"settings.json": b'{"wsl":"Ubuntu"}', "keys.json": b'{"global":{}}',
                    "layouts/.state/loopy.json": b'{"nodes":{"sidebar":{"size":{"px":351}}}}',
                    "loopy/settings.json": b'{"files.exclude":{"**/out":false}}'}
        for path, content in settings.items():
            (self.app / path).write_bytes(content)
        installer.install(self.app, upgrade=True)
        self.assertEqual(json.loads((self.app / layout).read_bytes()), json.loads((installer.ROOT / layout).read_bytes()))
        manifest = json.loads((self.app / installer.MANIFEST).read_bytes())["files"]
        for name in ("main.js", "reader.js", "names.js", "message.js", "mod.json", "sessions.py", "peers.py", "json_store.py",
                     "codex_store.py", "live_sessions.py", "agy_store.py", "latest.py", "peer_result.py",
                     "delegate.js", "delegations.js", "relay.js", "draft.js", "source.js", "session_ref.py", "transcript.py"):
            path = "mods/loopy-sessions/" + name
            self.assertEqual(installer.fingerprint(self.app / path), manifest[path])
        for path in ("mods/git-diff/agent-context.js", "mods/loopy-timeline/node.sh"):
            self.assertEqual(installer.fingerprint(self.app / path), manifest[path])
        self.assertEqual({path: (self.app / path).read_bytes() for path in settings}, settings)


class CodexLaunchTests(HerdrProfile):
    def setUp(self):
        super().setUp()
        self.path = self.app / "programs.json"

    def test_install_leaves_herdr_in_charge_of_the_default_codex_command(self):
        installer.install(self.app)
        self.assertFalse(self.path.exists())
        self.assertFalse((self.app / "settings.json").exists())
        self.assertTrue((self.app / "mods/loopy-timeline/main.js").is_file())

    def test_install_preserves_user_programs_byte_for_byte(self):
        old = {"programs": {"codex": {"name": "Work"}, "other": {"run": ["custom"]}},
               "shells": ["nu"]}
        original = json.dumps(old).encode("utf-8-sig")
        self.path.write_bytes(original)
        installer.install(self.app)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertFalse((self.app / "programs.json.bak-loopy").exists())

    def test_install_preserves_a_custom_codex_command(self):
        original = {"programs": {"codex": {"run": ["codex", "--profile", "work"]}}}
        self.path.write_text(json.dumps(original))
        installer.install(self.app)
        self.assertEqual(json.loads(self.path.read_bytes()), original)


class FontInstallTests(HerdrProfile):
    def setUp(self):
        super().setUp()
        self.layout = self.app / "layouts/loopy.json"
        self.fonts = self.app / "fonts"

    def assert_fonts_installed(self):
        for suffix in ("Regular.ttf", "Bold.ttf", "OFL.txt"):
            name = "LoopyLarkPlusSC-" + suffix
            self.assertTrue(filecmp.cmp(installer.ROOT / "fonts" / name,
                                        self.fonts / name, shallow=False), name)
        layout = json.loads(self.layout.read_text(encoding="utf-8-sig"))
        option = layout["options"]["loopy_font"]
        self.assertIs(option["default"], True)
        self.assertEqual(option["set"]["on"]["root"]["font"], "Loopy Lark Plus SC")

    def test_install_scopes_fonts_to_loopy(self):
        self.fonts.mkdir()
        existing = {
            self.app / "settings.json": '{"font":"Custom"}'.encode("utf-8-sig"),
            self.app / "layouts/main.json": b'{"id":"root","font":"Other"}',
            self.fonts / "Custom.ttf": b"user font",
        }
        for path, data in existing.items():
            path.write_bytes(data)
        installer.install(self.app)
        self.assert_fonts_installed()
        for path, data in existing.items():
            self.assertEqual(path.read_bytes(), data)

    def test_font_upgrade_only_adds_the_option_and_reuses_existing_files(self):
        old = {"id": "root", "theme": "ink", "options": {
            "compact": {"kind": "switch", "label": "Compact", "default": False}}}
        self.layout.write_text(json.dumps(old))
        self.fonts.mkdir()
        regular = self.fonts / "LoopyLarkPlusSC-Regular.ttf"
        shutil.copyfile(installer.ROOT / "fonts" / regular.name, regular)
        modified = regular.stat().st_mtime_ns
        installer.install_font(self.app)
        self.assert_fonts_installed()
        source = json.loads((installer.ROOT / "layouts/loopy.json").read_text(encoding="utf-8"))
        old["options"]["loopy_font"] = source["options"]["loopy_font"]
        self.assertEqual(json.loads(self.layout.read_text(encoding="utf-8-sig")), old)
        upgraded = self.layout.read_bytes()
        installer.install_font(self.app)
        self.assertEqual(self.layout.read_bytes(), upgraded)
        self.assertEqual(regular.stat().st_mtime_ns, modified)
        self.assertFalse((self.app / "mods").exists())
        self.assertFalse((self.app / "settings.json").exists())

    def assert_font_upgrade_refused(self):
        def snapshot():
            return {p: p.read_bytes() if p.is_file() else None for p in self.app.rglob("*")}
        before = snapshot()
        with self.assertRaises(SystemExit):
            installer.install_font(self.app)
        self.assertEqual(snapshot(), before)

    def test_font_upgrade_refuses_conflicting_font(self):
        self.layout.write_text('{"id":"root"}')
        self.fonts.mkdir()
        (self.fonts / "LoopyLarkPlusSC-Bold.ttf").write_bytes(b"user font")
        self.assert_font_upgrade_refused()

    def test_font_upgrade_refuses_custom_option(self):
        self.layout.write_text('{"id":"root","options":{"loopy_font":{"kind":"switch",'
                               '"label":"My font","default":false}}}')
        self.assert_font_upgrade_refused()

    def test_font_upgrade_refuses_incomplete_bundle(self):
        self.layout.write_text('{"id":"root"}')
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "layouts").mkdir()
            shutil.copyfile(installer.ROOT / "layouts/loopy.json", root / "layouts/loopy.json")
            (root / "fonts").mkdir()
            for name in ("fonts/LoopyLarkPlusSC-OFL.txt", "fonts/LoopyLarkPlusSC-Bold.ttf"):
                shutil.copyfile(installer.ROOT / name, root / name)
            with patch.object(installer, "ROOT", root):
                self.assert_font_upgrade_refused()
                (root / "fonts/LoopyLarkPlusSC-Regular.ttf").write_bytes(b"truncated")
                self.assert_font_upgrade_refused()
