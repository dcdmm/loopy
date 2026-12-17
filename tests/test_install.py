import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import install


class IconUpdateTests(unittest.TestCase):
    def test_update_only_replaces_the_two_portraits(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp)
            relative = Path("mods/loopy-projects")
            target = app / relative
            target.mkdir(parents=True)
            (target / "mod.json").write_text("{}")
            (target / "header.js").write_text("custom")
            names = ("loopy.png", "loopy.ico")
            for name in names:
                (target / name).write_bytes(b"old")
            install.update_icons(app)
            self.assertEqual((target / "header.js").read_text(), "custom")
            self.assertEqual((target / "mod.json").read_text(), "{}")
            for name in names:
                self.assertEqual((target / name).read_bytes(), (install.ROOT / relative / name).read_bytes())
                os.utime(target / name, (1000000000, 1000000000))
            install.update_icons(app)
            for name in names:
                self.assertEqual((target / name).stat().st_mtime, 1000000000)

    def test_incomplete_pair_keeps_previous_icons(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp)
            target = app / "mods/loopy-projects"
            target.mkdir(parents=True)
            (target / "mod.json").write_text("{}")
            (target / "loopy.png").write_bytes(b"old")
            (target / "loopy.ico").write_bytes(b"old")
            src = app / "checkout/mods/loopy-projects"
            src.mkdir(parents=True)
            (src / "loopy.png").write_bytes(b"new")
            with patch.object(install, "ROOT", app / "checkout"), self.assertRaises(FileNotFoundError):
                install.update_icons(app)
            for name in ("loopy.png", "loopy.ico"):
                self.assertEqual((target / name).read_bytes(), b"old")
