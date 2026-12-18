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
alias mycommand && complete -p nvm && type -t conda && type -t nvm || exit 1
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
        # Redirect system profile and Conda configuration checks into the fixture too.
        script = re.sub(r"(?<!\S)/(etc/profile|etc/conda|var/lib/conda)(?=\s)",
                        r'"$HOME/\1"', STARTUP.read_text(encoding="utf-8"))
        self.startup = self.write("plugin/startup.bash", script)
        self.write("etc/profile", "trace+=system\n")
        self.write(".profile", "trace+=login\n    . ~/.bashrc\ntrace+=end\n")
        self.prefix = self.home / "miniconda3"
        self.rc = self.write(".bashrc", BASHRC.replace("@DIR@", str(self.prefix)))
        self.write("miniconda3/bin/conda", """#!/bin/bash
printf '%s\\n' 'hook=normal; . "$HOME/miniconda3/etc/profile.d/conda.sh"; conda activate base'
""", True)
        self.write("miniconda3/bin/python", "#!/bin/bash\nexit 1\n", True)
        self.write("miniconda3/conda-meta/conda-24.11.3-test.json", "{}")
        self.write("miniconda3/conda-meta/history", "")
        # Mark a full activation separately from sourcing conda.sh. Calling
        # activate on the fast path would reintroduce the Python startup cost.
        template = r'''export CONDA_SHLVL=0 PATH="$HOME/miniconda3/condabin:$PATH"
conda() {
    if [[ $1 == activate && $2 == base ]]; then
        [[ -n $hook ]] || hook=unexpected-activation
        export CONDA_PREFIX="$HOME/miniconda3" CONDA_SHLVL=1 CONDA_DEFAULT_ENV=base
        export CONDA_PROMPT_MODIFIER="(base) " PATH="$CONDA_PREFIX/bin:$PATH"
        [[ $PS1 == *POWERLINE_COMMAND* ]] || PS1="$CONDA_PROMPT_MODIFIER$PS1"
        for f in "$CONDA_PREFIX"/etc/conda/activate.d/*.sh; do
            [[ ! -f $f ]] || . "$f"
        done
    fi
}
'''
        self.write("miniconda3/lib/python3.11/site-packages/conda/shell/etc/profile.d/conda.sh", template)
        self.write("miniconda3/etc/profile.d/conda.sh",
                   f"export CONDA_EXE='{self.prefix}/bin/conda'\nexport _CE_M=''\nexport _CE_CONDA=''\n"
                   f"export CONDA_PYTHON_EXE='{self.prefix}/bin/python'\n\n" + template)
        self.node = self.write(".nvm/versions/node/v20.1.0/bin/node", "#!/bin/bash\nexit 1\n", True)
        self.write(".nvm/bash_completion", "complete -W use nvm\n")
        self.write(".nvm/nvm.sh", r'''nvm() { nvm_echo '0.40.3'; }
nvm_change_path() { printf '%s' "$1"; }
if [[ $1 == --no-use ]]; then
    nvm_mode=fast
else
    export NVM_BIN="$NVM_DIR/versions/node/v20.1.0/bin" NVM_INC="$NVM_DIR/versions/node/v20.1.0/include/node"
fi
''')

    def check_startup(self, expected, profile=None, **overrides):
        env = dict(HOME=str(self.home), HISTFILE="/dev/null", PATH=f"{self.node.parent}:/usr/bin:/bin")
        env.update(overrides)

        def snapshot():
            return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.home.rglob("*") if p.is_file()}

        def shell(rc):
            args = ["/bin/bash", "--noprofile"]
            if profile:
                args += ["-lic", 'builtin source "$1"\n' + PROBE, "/bin/bash", str(rc)]
            else:
                args += ["--rcfile", str(rc), "-ic", PROBE]
            result = subprocess.run(args, env=env, cwd=self.home, stdin=subprocess.DEVNULL,
                                    capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stdout.splitlines()

        rc = self.write("reference", f'. "$HOME/etc/profile"\n. "$HOME/{profile}"\n') if profile else self.rc
        before = snapshot()
        reference, actual = shell(rc), shell(self.startup)
        self.assertEqual(snapshot(), before)
        self.assertEqual(reference[0], "normal normal")
        self.assertEqual(actual[0], expected)
        self.assertEqual(actual[1:], reference[1:])

    def test_standard_blocks_preserve_inherited_node_path_aliases_and_completion(self):
        self.check_startup("fast fast", NVM_BIN=str(self.node.parent))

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
        self.check_startup("fast normal", PATH="/usr/bin:/bin")
        self.check_startup("fast normal", NPM_CONFIG_PREFIX="/custom")
        self.write(".condarc", "auto_activate_base: false\n")
        self.write(".npmrc", "prefix=/custom\n")
        self.check_startup("normal normal")

    def test_unknown_versions_use_the_original_hooks(self):
        (self.prefix / "conda-meta/conda-24.11.3-test.json").rename(self.prefix / "conda-meta/conda-99.0.0-test.json")
        self.write(".nvm/nvm.sh", (self.home / ".nvm/nvm.sh").read_text().replace("0.40.3", "0.41.0"))
        self.check_startup("normal normal")

    def test_custom_installer_blocks_are_preserved(self):
        self.write(".bashrc", self.rc.read_text().replace("unset __conda_setup", "unset __conda_setup; trace+=own")
                   .replace("# This loads nvm", "# customized"))
        self.check_startup("normal normal")

    def test_bash_source_is_the_original_file(self):
        self.write(".bashrc", self.rc.read_text() + 'trace+=$BASH_SOURCE\n')
        self.check_startup("normal normal")

    def test_login_shell_preserves_profile_order_and_custom_profile_priority(self):
        self.check_startup("fast fast", profile=".profile")
        self.write(".bash_profile", 'trace+=custom\n. "$HOME/.bashrc"\n')
        self.check_startup("normal normal", profile=".bash_profile")
