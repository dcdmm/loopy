# Loopy Herdr timeline. Only interactive Herdr shells change the default UI.
# .bashrc may put ~/.local/bin on PATH after loading .bash_aliases.
if [[ $- == *i* && -n ${HC_TERMINAL_ID:-} && -n ${HC_TERMINAL_SOCKET:-} &&
      ( $(type -t codex) == file || ( -x ~/.local/bin/codex && -z $(type -t codex) ) ) ]]; then
    function codex() {
        if [[ $# == 0 || $1 == resume || $1 == fork ]]; then
            local arg
            for arg in "$@"; do
                if [[ $arg == --no-alt-screen ]]; then
                    command codex "$@"
                    return
                fi
            done
            set -- --no-alt-screen "$@"
        fi
        command codex "$@"
    }
fi
