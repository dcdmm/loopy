"""Installer checks in temporary profiles, without starting Windows or WSL."""
import io
import os
import shutil
import subprocess
import sys
import unittest
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch

from test_install import HerdrProfile, installer


WINDOWS = ("python 3.12\ngit git version 2.48.1.windows.1\nsh\nrg ripgrep 14.1.0\n"
           "node v22.4.0\nmutool\ncsc\ndone\n")
WSL = ("python3 Python 3.10.12\ngit git version 2.34.1\nrg ripgrep 13.0.0\n"
       "node v20.0.0\nffmpeg\nffprobe\npdfinfo\npdftoppm\ndone\n")


@unittest.skipUnless(sys.platform.startswith("linux"), "WSL shell")
class NodeProbeTests(HerdrProfile):
    def setUp(self):
        super().setUp()
        self.bin = self.app / "bin"
        self.bin.mkdir()
        for program in ("head", "sort"):
            (self.bin / program).symlink_to(shutil.which(program))
        self.nvm = self.app / ".nvm"
        (self.nvm / "alias").mkdir(parents=True)
        self.alias = self.nvm / "alias/default"
        env = patch.dict(os.environ, {"HOME": str(self.app), "PATH": str(self.bin)}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def node(self, version, folder=None):
        exe = (folder or self.nvm / "versions/node" / ("v" + version) / "bin") / "node"
        exe.parent.mkdir(parents=True, exist_ok=True)
        exe.write_text(f'#!/bin/sh\n[ "$1" = --version ] || exit 1\necho v{version}\n')
        exe.chmod(0o755)
        return exe

    def probe(self):
        script = installer.NODE_SELECTOR.read_text(encoding="utf-8") + installer.WSL_TOOLS
        return installer.probe_tools(["/bin/sh", "-c", script]).get("node")

    def test_path_precedes_nvm_and_numeric_defaults_use_version_order(self):
        self.node("24.9.0")
        self.node("24.15.0")
        self.node("25.0.0")
        self.alias.write_text("24\n")
        self.assertEqual(self.probe(), "24.15.0")
        self.alias.write_text("v24.9.0")
        self.assertEqual(self.probe(), "24.9.0")
        self.node("22.1.0", self.bin)
        self.assertEqual(self.probe(), "22.1.0")

    def test_custom_nvm_path_and_pi_only_install_without_shell_profiles(self):
        folder = self.app / "custom nvm"
        self.node("24.15.0", folder / "versions/node/v24.15.0/bin")
        self.assertIsNone(self.probe())
        self.assertFalse(installer.local_node_available())
        os.environ["NVM_DIR"] = str(folder)
        self.assertEqual(self.probe(), "24.15.0")
        self.assertTrue(installer.local_node_available())
        os.environ["NVM_BIN"] = str(self.node("20.1.0").parent)
        self.assertEqual(self.probe(), "20.1.0")

    def test_native_path_after_a_windows_mount_wins_and_original_path_is_preserved(self):
        folder = self.app / "native tools [test]"
        self.node("20.1.0", folder)
        self.node("24.15.0")
        path = f"/mnt/c/Windows/Program Files/not-here:{folder}:{self.bin}"
        os.environ["PATH"] = path
        self.assertEqual(self.probe(), "20.1.0")
        (folder / "node").unlink()
        self.assertEqual(self.probe(), "24.15.0")
        script = installer.NODE_SELECTOR.read_text(encoding="utf-8") + '\nprintf "%s" "$PATH"'
        self.assertEqual(subprocess.check_output(["/bin/sh", "-c", script], text=True), path)

    def test_skips_invalid_versions_and_does_not_execute_aliases_or_profiles(self):
        for path in (self.alias, self.app / ".bashrc", self.nvm / "nvm.sh"):
            path.write_text('$(echo unexpected > "$HOME/loaded")\n')
        self.node("24.1.0")
        self.node("25.0.1").chmod(0o644)
        self.node("99.9.9", self.nvm / "versions/node/v99.9.9-invalid/bin")
        self.assertEqual(self.probe(), "24.1.0")
        self.assertFalse((self.app / "loaded").exists())


class DependencyTests(HerdrProfile):
    def setUp(self):
        super().setUp()
        stack = ExitStack()
        self.addCleanup(stack.close)
        enter = stack.enter_context
        self.output = io.StringIO()
        enter(redirect_stdout(self.output))
        enter(patch.object(installer, "herdr_home", return_value=self.app))
        enter(patch.object(installer, "os", SimpleNamespace(name="nt", environ={})))
        self.commands = enter(patch.object(subprocess, "check_output", return_value=WINDOWS))
        self.install = enter(patch.object(installer, "install"))
        self.sync = enter(patch.object(installer, "sync_pi_profiles"))
        self.stdin = enter(patch.object(installer.sys, "stdin"))
        self.stdin.isatty.return_value = True
        self.prompt = enter(patch("builtins.input", side_effect=AssertionError("unexpected prompt")))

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
        self.commands.side_effect = ["csc\ndone\n", WSL]
        installer.main(["--check"])
        host, guest = self.output.getvalue().split("WSL · Ubuntu Dev")
        self.assertIn("当前模式 WSL（Ubuntu Dev）", host)
        self.assertIn("Windows PowerShell", host)
        self.assertIn("csc.exe", host)
        for unrelated in ("全文搜索", "winget", "Git", "Node.js", "LibreOffice", "会话历史"):
            self.assertNotIn(unrelated, host)
        script = self.commands.call_args_list[0].args[0][-1]
        self.assertIn("csc.exe", script)
        for command in ("git", "rg.exe", "node", "python.exe", "soffice"):
            self.assertNotIn(command, script)
        self.assertIn("ripgrep (rg) 13.0.0", guest)
        self.assertNotIn("sudo apt", guest)
        cmd = self.commands.call_args.args[0]
        self.assertEqual(cmd[:6], ["wsl.exe", "--distribution", "Ubuntu Dev", "--exec", "sh", "-c"])
        self.assertNotIn("Ubuntu Dev", cmd[-1])
        self.assertGreater(self.commands.call_args.kwargs["timeout"], 0)
        self.prompt.assert_not_called()
        self.install.assert_not_called()
        self.sync.assert_not_called()

    def test_from_wsl_native_mode_only_checks_windows(self):
        installer.os.name = "posix"
        installer.os.environ = {"WSL_DISTRO_NAME": "Current"}
        (self.app / "settings.json").write_text('{"wsl":null}')
        self.commands.return_value = WINDOWS.replace("rg ripgrep 14.1.0\n", "")
        installer.main(["--upgrade"])
        self.assertEqual(self.commands.call_count, 1)
        self.assertEqual(self.commands.call_args.args[0][0], "powershell.exe")
        self.assertIn("当前模式 Windows", self.output.getvalue())
        self.assertIn("winget install BurntSushi.ripgrep.MSVC", self.output.getvalue())
        self.assertNotIn("WSL ·", self.output.getvalue())
        self.install.assert_called_once_with(self.app, upgrade=True)

    def test_from_wsl_targets_the_configured_distro_even_if_different(self):
        installer.os.name = "posix"
        installer.os.environ = {"WSL_DISTRO_NAME": "Current"}
        (self.app / "settings.json").write_text('{"wsl":"Other"}')
        self.commands.side_effect = ["csc\ndone\n", WSL]
        installer.main([])
        cmd = self.commands.call_args.args[0]
        self.assertEqual(cmd[:4], ["wsl.exe", "--distribution", "Other", "--exec"])
        self.assertIn("WSL · Other", self.output.getvalue())
        self.install.assert_called_once_with(self.app, upgrade=False)

    def test_matching_wsl_uses_the_same_path_as_a_windows_launch(self):
        installer.os.name = "posix"
        installer.os.environ = {"WSL_DISTRO_NAME": "Ubuntu"}
        (self.app / "settings.json").write_text('{"wsl":"ubuntu"}')
        self.commands.side_effect = ["done\n", WSL.replace("rg ripgrep 13.0.0\n", "")]
        installer.main(["--check"])
        self.assertEqual(self.commands.call_args.args[0][:4], ["wsl.exe", "--distribution", "ubuntu", "--exec"])
        text = self.output.getvalue()
        self.assertIn("剪贴板", text)
        self.assertIn("sudo apt install ripgrep", text)
        self.assertNotIn("winget", text)

    def test_local_shell_fallback_is_limited_to_the_selected_distribution(self):
        installer.os.name = "posix"
        installer.os.environ = {"WSL_DISTRO_NAME": "Ubuntu"}
        (self.app / "settings.json").write_text('{"wsl":"ubuntu"}')
        self.commands.side_effect = ["csc\ndone\n", FileNotFoundError("wsl.exe"), WSL]
        installer.main(["--check"])
        self.assertEqual(self.commands.call_args.args[0][0], "sh")
        self.assertIn("当前终端的 PATH", self.output.getvalue())
        self.assertIn("ripgrep (rg) 13.0.0", self.output.getvalue())

        (self.app / "settings.json").write_text('{"wsl":"Other"}')
        self.commands.side_effect = ["csc\ndone\n", FileNotFoundError("wsl.exe")]
        installer.main(["--check"])
        self.assertEqual(self.commands.call_args.args[0][:3], ["wsl.exe", "--distribution", "Other"])
        self.assertIn("[未检查]", self.output.getvalue())

    def test_check_all_in_native_mode_uses_current_wsl_and_reports_separate_tools(self):
        installer.os.name = "posix"
        installer.os.environ = {"WSL_DISTRO_NAME": "Current"}
        self.commands.side_effect = ["python 3.8\nsh\ndone\n", "python3 Python 3.9.0\nffmpeg\npdfinfo\ndone\n"]
        installer.main(["--check", "--all"])
        host, guest = self.output.getvalue().split("WSL · Current")
        self.assertIn("Python 3.8", host)
        self.assertIn("Python 3.9+", host)
        self.assertIn("winget install Git.Git", host)
        self.assertIn("Pi 时间轴", host)
        self.assertIn("PowerShell", host)
        self.assertIn("[OK] Python 3.9.0", guest)
        self.assertIn("ffprobe", guest)
        self.assertIn("sudo apt install git ripgrep nodejs ffmpeg", guest)
        self.assertIn("内置 PDFium", host)
        self.assertNotIn("poppler-utils", guest)
        self.assertNotIn("PDF 分页预览不可用", guest)
        self.assertNotIn("office", self.output.getvalue().lower())
        for call in self.commands.call_args_list:
            self.assertNotIn("office", call.args[0][-1].lower())
        self.assertNotIn("winget", guest)
        self.assertEqual(self.commands.call_args.args[0][:3], ["wsl.exe", "--distribution", "Current"])
        self.install.assert_not_called()
        self.sync.assert_not_called()

    def test_check_all_from_windows_checks_default_wsl_if_none_selected(self):
        self.commands.side_effect = [WINDOWS, FileNotFoundError("wsl.exe")]
        installer.main(["--check", "--all"])
        self.assertEqual(self.commands.call_args.args[0][:4], ["wsl.exe", "--exec", "sh", "-c"])
        self.assertIn("[未检查]", self.output.getvalue())
        self.assertNotIn("sudo apt", self.output.getvalue())
        self.install.assert_not_called()
        self.sync.assert_not_called()

    def test_check_all_in_wsl_mode_checks_both_windows_tools_and_selected_distro(self):
        (self.app / "settings.json").write_text('{"wsl":"Ubuntu"}')
        self.commands.side_effect = [WINDOWS.replace("rg ripgrep 14.1.0\n", ""), WSL]
        installer.main(["--check", "--all"])
        self.assertIn("git.exe", self.commands.call_args_list[0].args[0][-1])
        self.assertEqual(self.commands.call_args.args[0][:3], ["wsl.exe", "--distribution", "Ubuntu"])
        host, guest = self.output.getvalue().split("WSL · Ubuntu")
        self.assertIn("winget install BurntSushi.ripgrep.MSVC", host)
        self.assertIn("ripgrep (rg) 13.0.0", guest)
        self.install.assert_not_called()
        self.sync.assert_not_called()

    def test_all_alone_or_with_write_modes_never_starts_installation(self):
        for mode in ([], ["--upgrade"], ["--font"], ["--pi"]):
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as exit_code:
                installer.main([*mode, "--all"])
            self.assertEqual(exit_code.exception.code, 2)
        self.commands.assert_not_called()
        self.install.assert_not_called()
        self.sync.assert_not_called()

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

    def test_invalid_settings_do_not_guess_mode_or_block_install(self):
        (self.app / "settings.json").write_text('{"wsl":')
        installer.main([])
        self.assertIn("[未检查]", self.output.getvalue())
        self.assertNotIn("当前模式 Windows", self.output.getvalue())
        self.commands.assert_not_called()
        self.install.assert_called_once()

    def test_warnings_never_prompt_even_on_an_interactive_terminal(self):
        self.commands.return_value = "done\n"
        installer.main(["--upgrade"])
        self.install.assert_called_once_with(self.app, upgrade=True)
        installer.main(["-y"])
        installer.main([])
        self.prompt.assert_not_called()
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
