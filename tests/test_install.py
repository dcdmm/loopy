"""Exercise Loopy installation without changing Herdr's Codex launch mode."""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from install import install


class CodexLaunchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.app = Path(folder.name)
        (self.app / "layouts").mkdir()
        (self.app / "keys.json").write_text("{}")
        self.path = self.app / "programs.json"

    def test_install_leaves_herdr_in_charge_of_the_default_codex_command(self):
        install(self.app)
        self.assertFalse(self.path.exists())
        self.assertTrue((self.app / "mods/loopy-timeline/main.js").is_file())

    def test_install_preserves_user_programs_byte_for_byte(self):
        old = {"programs": {"codex": {"name": "Work"}, "other": {"run": ["custom"]}},
               "shells": ["nu"]}
        original = json.dumps(old).encode("utf-8-sig")
        self.path.write_bytes(original)
        install(self.app)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertFalse((self.app / "programs.json.bak-loopy").exists())

    def test_install_preserves_a_custom_codex_command(self):
        original = {"programs": {"codex": {"run": ["codex", "--profile", "work"]}}}
        self.path.write_text(json.dumps(original))
        install(self.app)
        self.assertEqual(json.loads(self.path.read_bytes()), original)
