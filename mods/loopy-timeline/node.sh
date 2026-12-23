# Shared by the WSL installer probe and Pi's first request. Leave the
# executable in loopy_node without sourcing a profile, nvm.sh or .nvmrc.
loopy_nvm_node() {
    case ${NVM_BIN-} in
        /*) if [ -f "$NVM_BIN/node" ] && [ -x "$NVM_BIN/node" ]; then
                printf '%s\n' "$NVM_BIN/node"
                return
            fi ;;
    esac
    for root in "${NVM_DIR-}" "${XDG_CONFIG_HOME:+$XDG_CONFIG_HOME/nvm}" "${HOME:+$HOME/.nvm}"; do
        case $root in /*) ;; *) continue ;; esac
        [ -d "$root/versions/node" ] || continue
        # Prefer a numeric default (24, 24.15 or v24.15.0). Never evaluate
        # an alias as shell code or use its contents to construct a path.
        default=
        if [ -f "$root/alias/default" ] && [ -r "$root/alias/default" ]; then
            IFS= read -r default < "$root/alias/default"
        fi
        default=${default#v}
        versions= matches=
        for exe in "$root"/versions/node/v[0-9]*.[0-9]*.[0-9]*/bin/node; do
            [ -f "$exe" ] && [ -x "$exe" ] || continue
            v=${exe%/bin/node}
            v=${v##*/v}
            case $v in *[!0-9.]*|*.*.*.*) continue ;; esac
            versions="$versions $v"
            case "$v." in "$default".*) matches="$matches $v" ;; esac
        done
        # Only numeric version strings are split. A single match needs no sort.
        set -- ${matches:-$versions}
        [ "$#" -gt 0 ] || continue
        v=$1
        if [ "$#" -gt 1 ]; then
            v=$(printf '%s\n' "$@" | sort -Vr | head -n 1)
        fi
        [ -n "$v" ] || continue
        printf '%s\n' "$root/versions/node/v$v/bin/node"
        return
    done
    return 1
}
loopy_node=$(
    case ":$PATH:" in
        *:/mnt/[a-z]/*)
            # A miss across the Windows PATH can cost more than starting
            # Node. Search native directories first, even after a mount.
            IFS=:
            set -f
            set -- $PATH
            set +f
            unset IFS
            native=
            for dir do
                case $dir in
                    /mnt/[a-z]/*) ;;
                    /*) native="${native:+$native:}$dir" ;;
                esac
            done
            if [ -n "$native" ] && PATH=$native command -v node; then exit 0; fi
            loopy_nvm_node || command -v node ;;
        *) command -v node || loopy_nvm_node ;;
    esac
)
