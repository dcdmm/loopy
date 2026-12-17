"""Exercise menu and shell setup in disposable profiles."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from install import codex_menu, install, install_codex_shell


class CodexLaunchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.app = Path(folder.name)
        self.path = self.app / "programs.json"

    def test_menu_uses_scrollback_and_retains_herdr_isolation(self):
        data = json.loads(codex_menu(self.path))
        self.assertEqual(data["programs"]["codex"]["run"],
                         ["codex", "--no-daemon", "--no-alt-screen"])
        self.path.write_text(json.dumps(data))
        self.assertIsNone(codex_menu(self.path))

    def test_custom_launcher_and_explicit_disable_are_preserved(self):
        for run in (["my-wrapper", "codex"], ["codex", "--profile", "work"], None):
            self.path.write_text(json.dumps({"programs": {"codex": {"run": run}}}))
            self.assertIsNone(codex_menu(self.path))
        self.path.write_text('{"programs":{"codex":null}}')
        self.assertIsNone(codex_menu(self.path))

    def test_install_preserves_existing_programs_and_backs_up_the_original(self):
        (self.app / "layouts").mkdir()
        (self.app / "keys.json").write_text("{}")
        old = {"programs": {"codex": {"name": "Work"}, "other": {"run": ["custom"]}},
               "shells": ["nu"]}
        original = json.dumps(old).encode("utf-8-sig")
        self.path.write_bytes(original)
        install(self.app)
        self.assertEqual((self.app / "programs.json.bak-loopy").read_bytes(), original)
        result = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertIn("--no-alt-screen", result["programs"]["codex"].pop("run"))
        self.assertEqual(result, old)

    def test_shell_install_is_repeatable_and_preserves_unrelated_settings(self):
        dest = self.app / ("Microsoft.PowerShell_profile.ps1" if os.name == "nt" else ".bash_aliases")
        (self.app / ".bashrc").write_text(". ~/.bash_aliases\n")
        with patch.object(Path, "home", return_value=self.app), \
                patch.object(subprocess, "check_output", return_value=str(dest)):
            install_codex_shell()
            install_codex_shell()
            self.assertEqual(dest.read_bytes().count(b"HC_TERMINAL_ID"), 1)
            dest.write_text("# My profile\n")
            with self.assertRaises(SystemExit):
                install_codex_shell()
            self.assertEqual(dest.read_text(), "# My profile\n")

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "requires Bash")
    def test_bash_changes_only_interactive_herdr_launches(self):
        (self.app / ".bashrc").write_text(". ~/.bash_aliases\n")
        with patch.object(Path, "home", return_value=self.app):
            install_codex_shell()
        fake = self.app / "codex"
        fake.write_text('#!/bin/sh\nprintf "[%s]" "$@"\necho\n')
        fake.chmod(0o700)
        for interactive, terminal, socket in [(True, "", "test"), (True, "t1", ""),
                                               (False, "t1", "test"), (True, "t1", "test")]:
            output = subprocess.run(
                ["bash", "--noprofile", "--norc", "-ic" if interactive else "-c",
                 '. ~/.bash_aliases; codex; codex resume --last; codex resume --no-alt-screen; '
                 'codex exec "two words"; codex --version'],
                env={"HOME": str(self.app), "PATH": str(self.app) + ":/bin",
                     "HC_TERMINAL_ID": terminal, "HC_TERMINAL_SOCKET": socket},
                check=True, capture_output=True, text=True,
            ).stdout.splitlines()
            flag = "[--no-alt-screen]" if interactive and terminal and socket else ""
            self.assertEqual(output, [flag or "[]", flag + "[resume][--last]",
                                      "[resume][--no-alt-screen]", "[exec][two words]", "[--version]"])
