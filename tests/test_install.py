"""Exercise Loopy installation in isolated Herdr profiles."""
import filecmp
import json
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
