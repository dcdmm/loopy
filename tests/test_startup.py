"""Compare Loopy and ordinary startup in an isolated Bash home, without real agents."""
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

STARTUP = Path(__file__).resolve().parents[1] / "mods/loopy-projects/startup.bash"
BASHRC = r'''trace+=before
alias mycommand='echo local'
# >>> conda initialize >>>
# !! Contents within this block are managed by 'conda init' !!
__conda_setup="$('@DIR@/bin/conda' 'shell.bash' 'hook' 2> /dev/null)"
if [ $? -eq 0 ]; then
    eval "$__conda_setup"
else
    if [ -f "@DIR@/etc/profile.d/conda.sh" ]; then
        . "@DIR@/etc/profile.d/conda.sh"
    else
        export PATH="@DIR@/bin:$PATH"
    fi
fi
unset __conda_setup
# <<< conda initialize <<<

export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"  # This loads nvm
[ -s "$NVM_DIR/bash_completion" ] && \. "$NVM_DIR/bash_completion"  # This loads nvm bash_completion
trace+=after
export PATH="$HOME/local/bin:$PATH"
'''
PROBE = r'''printf '%s %s\n' "${hook:-fast}" "${nvm_mode:-normal}"
printf '%s\n' "$PS1" "$CONDA_PREFIX" "$CONDA_SHLVL" "$CONDA_PROMPT_MODIFIER" "$CONDA_EXE" "$CONDA_PYTHON_EXE"
printf '%s\n' "$GSETTINGS_SCHEMA_DIR" "$GSETTINGS_SCHEMA_DIR_CONDA_BACKUP"
printf '%s\n' "$trace" "$PATH" "$CONDA_DEFAULT_ENV" "$NVM_BIN" "$NVM_INC" "$(type -P node)"
alias mycommand || exit 1
if type -t nvm; then complete -p nvm || exit 1; fi
type -t conda || :
printf '%s\n' "$CUSTOM_SETTING"
if compgen -A function __loopy_ || compgen -A variable __loopy_; then exit 1; fi
'''


@unittest.skipUnless(sys.platform.startswith("linux"), "WSL Bash")
class StartupTests(unittest.TestCase):
    def write(self, name, data, executable=False):
        path = self.home / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data, encoding="utf-8")
        if executable:
            path.chmod(0o700)
        return path

    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.cache = self.home / ".cache/loopy/wsl-bash"
        # Redirect system profile and Conda configuration checks into the fixture too.
        script = re.sub(r"(?<!\S)/(etc/profile|etc/conda|var/lib/conda)(?=\s)",
                        r'"$HOME/\1"', STARTUP.read_text(encoding="utf-8"))
        self.startup = self.write("plugin/startup.bash", script)
        self.write("etc/profile", "trace+=system\n")
        self.write(".profile", "trace+=login\n    . ~/.bashrc\ntrace+=end\n")
        self.prefix = self.home / "miniconda3"
        self.rc = self.write(".bashrc", BASHRC.replace("@DIR@", str(self.prefix)))
        self.write("miniconda3/bin/conda", r"""#!/bin/bash
/bin/cat "$HOME/miniconda3/etc/profile.d/conda.sh"
printf '\nconda activate base\n'
""", True)
        self.write("miniconda3/bin/python", "#!/bin/bash\nexit 1\n", True)
        self.write("miniconda3/conda-meta/conda-24.11.3-test.json", "{}")
        self.write("miniconda3/conda-meta/history", "")
        # Mark a full activation separately from sourcing conda.sh. Calling
        # activate on the fast path would reintroduce the Python startup cost.
        template = r'''export CONDA_SHLVL=0 PATH="$HOME/miniconda3/condabin:$PATH"
conda() {
    if [[ $1 == activate && $2 == base ]]; then
        hook=normal
        export CONDA_PREFIX="$HOME/miniconda3" CONDA_SHLVL=1 CONDA_DEFAULT_ENV=base
        export CONDA_PROMPT_MODIFIER="(base) " PATH="$CONDA_PREFIX/bin:$PATH"
        [[ $PS1 == *POWERLINE_COMMAND* ]] || PS1="$CONDA_PROMPT_MODIFIER$PS1"
        for f in "$CONDA_PREFIX"/etc/conda/activate.d/*.sh; do
            [[ ! -f $f ]] || . "$f"
        done
    fi
}
'''
        self.write("miniconda3/lib/python3.11/site-packages/conda/activate.py", "")
        self.write("miniconda3/lib/python3.11/site-packages/conda/base/context.py", "")
        self.write("miniconda3/etc/profile.d/conda.sh",
                   f"export CONDA_EXE='{self.prefix}/bin/conda'\nexport _CE_M=''\nexport _CE_CONDA=''\n"
                   f"export CONDA_PYTHON_EXE='{self.prefix}/bin/python'\n\n" + template)
        self.node = self.write(".nvm/versions/node/v20.1.0/bin/node", "#!/bin/bash\nexit 1\n", True)
        self.write(".nvm/bash_completion", "complete -W use nvm\n")
        self.write(".nvm/nvm.sh", r'''nvm() { nvm_echo '0.40.3'; }
nvm_change_path() {
    if [[ :$1: == *":$3/bin:"* ]]; then printf '%s' "$1"; else printf '%s' "$3/bin:$1"; fi
}
nvm_process_parameters() {
    case "$1" in
        --no-use) nvm_mode=fast ;;
        *)
            export NVM_BIN="$NVM_DIR/versions/node/v20.1.0/bin" NVM_INC="$NVM_DIR/versions/node/v20.1.0/include/node"
            PATH=$(nvm_change_path "$PATH" /bin "${NVM_BIN%/bin}")
            ;;
    esac
}
nvm_process_parameters "$@"
''')

    def check_startup(self, expected, profile=None, first=None, cwd=None, **overrides):
        env = dict(HOME=str(self.home), HISTFILE="/dev/null", PATH=f"{self.node.parent}:/usr/bin:/bin")
        env.update(overrides)

        def snapshot():
            return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.home.rglob("*")
                    if p.is_file() and self.cache not in p.parents}

        def shell(rc):
            args = ["/bin/bash", "--noprofile"]
            if profile:
                args += ["-lic", 'builtin source "$1"\n' + PROBE, "/bin/bash", str(rc)]
            else:
                args += ["--rcfile", str(rc), "-ic", PROBE]
            result = subprocess.run(args, env=env, cwd=cwd or self.home, stdin=subprocess.DEVNULL,
                                    capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse([line for line in result.stderr.splitlines()
                              if "terminal process group" not in line and "job control" not in line])
            return result.stdout.splitlines()

        rc = self.write("reference", f'. "$HOME/etc/profile"\n. "$HOME/{profile}"\n') if profile else self.rc
        before = snapshot()
        reference, initial, actual = shell(rc), shell(self.startup), shell(self.startup)
        self.assertEqual(snapshot(), before)
        if first is not None:
            self.assertEqual(initial[0], first)
        self.assertEqual(actual[0], expected)
        self.assertEqual(initial[1:], reference[1:])
        self.assertEqual(actual[1:], reference[1:])

    def test_standard_blocks_preserve_inherited_node_path_aliases_and_completion(self):
        self.check_startup("fast fast", first="normal normal", NVM_BIN=str(self.node.parent))
        self.check_startup("fast fast", first="fast normal", PATH=f"{self.node.parent}:/usr/bin:/bin:/another")
        for record in self.cache.iterdir():
            self.assertRegex(record.read_text(), r"^v\d+-[0-9a-f]{64} (base|keep-v20\.1\.0)\n$")
            self.assertEqual(record.stat().st_mode & 0o777, 0o600)

    def test_only_conda_starts_at_the_first_line(self):
        block = self.rc.read_text().split("export NVM_DIR")[0]
        self.write(".bashrc", block[block.index("# >>>"):] + "alias mycommand=true\n")
        self.check_startup("fast normal", first="normal normal")
        self.assertEqual([p.name for p in self.cache.iterdir()], ["miniconda3"])

    def test_only_nvm_with_xdg_and_no_installer_comments(self):
        block = self.rc.read_text().split('export NVM_DIR="$HOME/.nvm"')[1]
        declaration = ('export NVM_DIR="$([ -z "${XDG_CONFIG_HOME-}" ] && '
                       'printf %s "${HOME}/.nvm" || printf %s "${XDG_CONFIG_HOME}/nvm")"')
        self.write(".bashrc", declaration + block.replace("  # This loads nvm\n", "\n")
                   .replace(r'\. "$NVM_DIR/nvm.sh"', '. "$NVM_DIR/nvm.sh"') + "alias mycommand=true\n")
        self.check_startup("fast fast", first="fast normal")
        self.assertEqual([p.name for p in self.cache.iterdir()], ["nvm-inherited"])

    def test_neither_and_custom_startup_need_no_cache(self):
        self.write(".bashrc", "alias mycommand=true\ntrace+=own\n")
        self.check_startup("fast normal")
        self.assertFalse(self.cache.exists())

    def test_nvm_delegates_project_selection_and_rechecks_changed_aliases(self):
        self.write(".nvm/alias/default", "team\n")
        alias = self.write(".nvm/alias/team", "20\n")
        self.check_startup("fast fast")
        alias.write_text("21\n")
        self.check_startup("fast fast", first="fast normal")
        project = self.home / "repo/sub"
        project.mkdir(parents=True)
        self.write("repo/.nvmrc", "v20.1.0\n")
        self.check_startup("fast normal", first="fast normal", cwd=project)
        self.check_startup("fast fast", first="fast fast")

    def test_changed_activation_semantics_never_get_a_fast_path(self):
        script = self.prefix / "etc/profile.d/conda.sh"
        original = script.read_text()
        for change in ('export CUSTOM_SETTING=extra', 'PS1="custom $PS1"', 'export PATH="/custom:$PATH"'):
            script.write_text(original.replace("    fi\n}", "        " + change + "\n    fi\n}"))
            self.check_startup("normal fast")
            self.assertFalse((self.cache / "miniconda3").exists())

    def test_nonstandard_hook_and_unsupported_nvm_remain_native(self):
        command = self.prefix / "bin/conda"
        command.write_text(command.read_text() + "echo 'export CUSTOM_SETTING=kept'\n")
        nvm = self.home / ".nvm/nvm.sh"
        nvm.write_text(nvm.read_text().replace("--no-use)", "--unsupported)"))
        self.check_startup("normal normal")
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_cache_is_data_only_and_replaced_if_corrupted(self):
        self.check_startup("fast fast")
        for record in self.cache.iterdir():
            record.write_text('touch "$HOME/cache-executed"\n')
        self.check_startup("fast fast", first="normal normal")
        self.assertFalse((self.home / "cache-executed").exists())
        self.check_startup("fast fast", first="fast fast")

    def test_cache_symlink_or_unavailable_cache_does_not_break_startup(self):
        other = self.write("other", "untouched\n")
        self.cache.mkdir(parents=True, mode=0o700)
        (self.cache / "miniconda3").symlink_to(other)
        self.check_startup("normal fast")
        self.assertEqual(other.read_text(), "untouched\n")
        self.check_startup("normal normal", XDG_CACHE_HOME=str(other))

    def test_base_runs_the_glib_hook_once_and_preserves_powerline(self):
        self.write("miniconda3/etc/conda/activate.d/libglib_activate.sh", '''trace+=glib
export GSETTINGS_SCHEMA_DIR_CONDA_BACKUP="${GSETTINGS_SCHEMA_DIR:-}"
export GSETTINGS_SCHEMA_DIR="$CONDA_PREFIX/share/glib-2.0/schemas"
''')
        self.check_startup("fast fast", GSETTINGS_SCHEMA_DIR="/other")
        self.write(".bashrc", "PS1='POWERLINE_COMMAND'\n" + self.rc.read_text())
        self.check_startup("fast fast")

    def test_custom_activation_and_nested_environments_use_conda_itself(self):
        self.check_startup("normal fast", CONDA_PREFIX="/other", CONDA_SHLVL="1")
        self.write("miniconda3/etc/conda/activate.d/custom.sh", "trace+=custom\n")
        self.check_startup("normal fast")

    def test_environment_variables_from_conda_metadata_use_the_original_hook(self):
        self.write("miniconda3/conda-meta/state", '{"env_vars":{"MY_SETTING":"on"}}')
        self.check_startup("normal fast")

    def test_custom_settings_use_the_original_hooks(self):
        self.check_startup("normal fast", CONDA_AUTO_ACTIVATE_BASE="false")
        self.write("empty/groups", "#!/bin/bash\nexit 0\n", True)
        self.check_startup("fast fast", PATH=str(self.home / "empty"), first="normal normal")
        self.check_startup("fast normal", NPM_CONFIG_PREFIX="/custom")
        self.write(".condarc", "auto_activate_base: false\n")
        self.write(".npmrc", "prefix=/custom\n")
        self.check_startup("normal normal")

    def test_compatible_upgrades_are_revalidated_independently(self):
        self.check_startup("fast fast")
        (self.prefix / "conda-meta/conda-24.11.3-test.json").rename(self.prefix / "conda-meta/conda-99.0.0-test.json")
        self.check_startup("fast fast", first="normal fast")
        self.write(".nvm/nvm.sh", (self.home / ".nvm/nvm.sh").read_text().replace("0.40.3", "0.41.0"))
        self.check_startup("fast fast", first="fast normal")
        self.write("miniconda3/conda-meta/history", "upgraded")
        self.check_startup("fast fast", first="normal fast")
        (self.prefix / "envs/test").mkdir(parents=True)
        self.check_startup("fast fast", first="normal fast")

    def test_custom_installer_blocks_are_preserved(self):
        self.write(".bashrc", self.rc.read_text().replace("unset __conda_setup", "unset __conda_setup; trace+=own")
                   .replace("# This loads nvm", "; trace+=custom", 1))
        self.check_startup("normal normal")

    def test_bash_source_is_the_original_file(self):
        self.write(".bashrc", self.rc.read_text() + 'trace+=$BASH_SOURCE\n')
        self.check_startup("normal normal")

    def test_login_shell_preserves_profile_order_and_custom_profile_priority(self):
        self.check_startup("fast fast", profile=".profile")
        self.write(".bash_profile", 'trace+=custom\n. "$HOME/.bashrc"\n')
        self.check_startup("normal normal", profile=".bash_profile")
