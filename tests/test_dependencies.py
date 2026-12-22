"""Installer checks in temporary profiles, without starting Windows or WSL."""
import io
import subprocess
from contextlib import ExitStack, redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch

from test_install import HerdrProfile, installer


WINDOWS = ("python 3.12\ngit git version 2.48.1.windows.1\nsh\nrg ripgrep 14.1.0\n"
           "node v22.4.0\nsoffice\nmutool\ncsc\ndone\n")
WSL = ("python3 Python 3.10.12\ngit git version 2.34.1\nrg ripgrep 13.0.0\n"
       "node v20.0.0\nffmpeg\nffprobe\nlibreoffice\npdfinfo\npdftoppm\ndone\n")


class DependencyTests(HerdrProfile):
    def setUp(self):
        super().setUp()
        stack = ExitStack()
        self.addCleanup(stack.close)
        enter = stack.enter_context
        self.output = io.StringIO()
        enter(redirect_stdout(self.output))
        enter(patch.object(installer, "herdr_home", return_value=self.app))
        enter(patch.object(installer, "os", SimpleNamespace(name="nt")))
        self.commands = enter(patch.object(subprocess, "check_output", return_value=WINDOWS))
        self.install = enter(patch.object(installer, "install"))
        self.sync = enter(patch.object(installer, "sync_pi_profiles"))
        self.stdin = enter(patch.object(installer.sys, "stdin"))
        self.stdin.isatty.return_value = True
        self.prompt = enter(patch("builtins.input", return_value=""))

    def test_windows_only_does_not_start_an_unselected_wsl_or_prompt_when_complete(self):
        installer.main([])
        self.assertEqual(self.commands.call_count, 1)
        self.assertEqual(self.commands.call_args.args[0][0], "powershell.exe")
        self.assertIn("-NoProfile", self.commands.call_args.args[0])
        text = self.output.getvalue()
        for expected in ("Herdr Desktop", "Python 3.12", "Git 2.48.1", "ripgrep (rg) 14.1.0", "Node.js 22.4.0"):
            self.assertIn(expected, text)
        self.assertNotIn("sudo apt", text)
        self.prompt.assert_not_called()
        self.install.assert_called_once_with(self.app, upgrade=False)

    def test_check_uses_selected_distro_and_never_installs_or_prompts(self):
        (self.app / "settings.json").write_text('{"wsl":"Ubuntu Dev"}', encoding="utf-8-sig")
        self.commands.side_effect = [WINDOWS.replace("rg ripgrep 14.1.0\n", ""), WSL]
        installer.main(["--check"])
        host, guest = self.output.getvalue().split("WSL · Ubuntu Dev")
        self.assertIn("全文搜索", host)
        self.assertIn("winget install BurntSushi.ripgrep.MSVC", host)
        self.assertIn("ripgrep (rg) 13.0.0", guest)
        self.assertNotIn("sudo apt", guest)
        cmd = self.commands.call_args.args[0]
        self.assertEqual(cmd[:6], ["wsl.exe", "--distribution", "Ubuntu Dev", "--exec", "sh", "-c"])
        self.assertNotIn("Ubuntu Dev", cmd[-1])
        self.assertGreater(self.commands.call_args.kwargs["timeout"], 0)
        self.prompt.assert_not_called()
        self.install.assert_not_called()
        self.sync.assert_not_called()

    def test_current_wsl_and_windows_report_separate_missing_tools(self):
        installer.os.name = "posix"
        installer.os.environ = {"WSL_DISTRO_NAME": "Current"}
        (self.app / "settings.json").write_text('{"wsl":"Other"}')
        self.commands.side_effect = ["python 3.8\nsh\ndone\n", "python3 Python 3.9.0\nffmpeg\npdfinfo\nsoffice\ndone\n"]
        installer.main(["--check"])
        host, guest = self.output.getvalue().split("WSL · Current")
        self.assertIn("Python 3.8", host)
        self.assertIn("Python 3.9+", host)
        self.assertIn("winget install Git.Git", host)
        self.assertIn("Pi 时间轴", host)
        self.assertIn("PowerShell", host)
        self.assertIn("[OK] Python 3.9.0", guest)
        self.assertIn("ffprobe", guest)
        self.assertIn("sudo apt install git ripgrep nodejs ffmpeg poppler-utils", guest)
        self.assertNotIn("winget", guest)
        self.assertEqual(self.commands.call_args.args[0][0], "sh")

    def test_missing_required_items_stop_even_with_yes(self):
        with patch.object(installer.sys, "version_info", (3, 8, 10)), self.assertRaisesRegex(SystemExit, "3.9"):
            installer.main(["--yes"])
        (self.app / "keys.json").unlink()
        with self.assertRaisesRegex(SystemExit, "启动一次 Herdr"):
            installer.main(["--upgrade", "-y"])
        self.commands.assert_not_called()
        self.prompt.assert_not_called()
        self.install.assert_not_called()
        self.sync.assert_not_called()

    def test_no_or_interrupted_input_stops_before_herdr_and_pi_writes(self):
        self.commands.return_value = "done\n"
        self.prompt.side_effect = ["N", EOFError, KeyboardInterrupt]
        for _ in range(3):
            with self.assertRaisesRegex(SystemExit, "已取消"):
                installer.main([])
        self.install.assert_not_called()
        self.sync.assert_not_called()

    def test_default_accepts_warnings_and_unattended_modes_do_not_prompt(self):
        self.commands.return_value = "done\n"
        installer.main(["--upgrade"])
        self.install.assert_called_once_with(self.app, upgrade=True)
        installer.main(["-y"])
        self.stdin.isatty.return_value = False
        installer.main([])
        self.prompt.assert_called_once()
        self.assertEqual(self.commands.call_count, 3)
        self.assertEqual(self.sync.call_count, 3)

    def test_unavailable_probe_is_not_reported_as_missing_software(self):
        (self.app / "settings.json").write_text('{"wsl":"Ubuntu"}')
        self.commands.side_effect = ["truncated", subprocess.TimeoutExpired("wsl.exe", 12)]
        installer.main(["--yes"])
        text = self.output.getvalue()
        self.assertEqual(text.count("[未检查]"), 2)
        self.assertNotIn("winget install", text)
        self.assertNotIn("sudo apt", text)
        self.install.assert_called_once()

    def test_specialized_installs_skip_unrelated_checks(self):
        with patch.object(installer, "install_font") as font, patch.object(installer, "install_pi") as pi, \
                patch.object(installer.shutil, "which", return_value=None):
            installer.main(["--font"])
            installer.main(["--pi"])
        font.assert_called_once_with(self.app)
        pi.assert_called_once()
        self.assertIn("Node.js", self.output.getvalue())
        self.commands.assert_not_called()
        self.prompt.assert_not_called()
