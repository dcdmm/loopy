# Private rcfile for local WSL launches. The first shell runs the user's normal
# installers. Only reuse paths whose effect we can reproduce on this machine.
# Store a fingerprint, never shell code, exported values, or a copy of .bashrc.
__loopy_cached() {
  local tool=$1 root=${XDG_CACHE_HOME:-"$HOME/.cache"} stamp selection extra
  shift
  __loopy_record= __loopy_selection=
  [[ $root == /* && -x /usr/bin/stat && -x /usr/bin/sha256sum &&
     ! -L $root/loopy && ! -L $root/loopy/wsl-bash ]] || return 1
  root=$root/loopy/wsl-bash
  if [[ ! -d $root ]]; then
    (umask 077; /usr/bin/mkdir -p -- "$root") 2>/dev/null || return 1
  fi
  [[ -O $root && ! -L $root && -w $root && ! -L $root/$tool &&
     $(/usr/bin/stat -c %a -- "$root" 2>/dev/null) == 700 ]] || return 1
  # Include nanosecond change times: a replacement can preserve size and mtime.
  # A missing dependency must never produce a reusable partial fingerprint.
  __loopy_stamp=$(
    set -o pipefail
    {
      # NVM's decision to reorder PATH depends on the incoming search order.
      # Feed it directly to the digest; do not put it in a file or command line.
      if [[ $tool == nvm-* ]]; then builtin printf '%s\0' "$PATH"; fi
      /usr/bin/stat -Lc '%n %d:%i:%s:%y:%z' -- "$HOME/.bashrc" "$@" 2>/dev/null
    } | /usr/bin/sha256sum
  ) || return 1
  __loopy_stamp=v2-${__loopy_stamp%% *}
  __loopy_record=$root/$tool
  [[ -f $__loopy_record && -O $__loopy_record ]] || return 1
  IFS=' ' read -r stamp selection extra < "$__loopy_record" || return 1
  [[ $stamp == "$__loopy_stamp" && ! $extra ]] || return 1
  __loopy_selection=$selection
}

__loopy_remember() (
  [[ -n $__loopy_record ]] || return 0
  local tmp
  umask 077
  tmp=$(/usr/bin/mktemp -- "$__loopy_record.XXXXXXXX") || return 0
  builtin printf '%s %s\n' "$__loopy_stamp" "$1" > "$tmp" &&
    /usr/bin/mv -Tf -- "$tmp" "$__loopy_record" || /usr/bin/unlink "$tmp"
) 2>/dev/null

# Cold check only. Detect unexpected exports without persisting any values.
__loopy_exports() (
  unset PATH PS1
  if [[ $1 == conda ]]; then
    unset CONDA_PREFIX CONDA_SHLVL CONDA_DEFAULT_ENV CONDA_PROMPT_MODIFIER
    unset GSETTINGS_SCHEMA_DIR GSETTINGS_SCHEMA_DIR_CONDA_BACKUP
  else
    unset NVM_BIN NVM_INC NVM_CD_FLAGS
  fi
  builtin export -p | /usr/bin/sha256sum
)

__loopy_conda_ready() {
  local dir="$HOME/$1" candidate
  __loopy_record=
  [[ -z ${!CONDA_@} && -z ${CONDARC+x} && -z ${_CE_CONDA-} && -z ${_CE_M-} &&
     -z ${GLOBIGNORE-} && $- != *[fau]* && ! -L $dir &&
     -x "$dir/bin/conda" && -x "$dir/bin/python" && -r "$dir/etc/profile.d/conda.sh" &&
     -f "$dir/conda-meta/history" && ! -e "$dir/conda-meta/state" &&
     ! -e "$dir/etc/conda/env_vars.d" ]] || return 1
  shopt -q failglob && return 1
  for candidate in /etc/conda /var/lib/conda "$dir" "${XDG_CONFIG_HOME:-$HOME/.config}/conda" \
      "$HOME/.config/conda" "$HOME/.conda" "$HOME"; do
    [[ ! -e "$candidate/.condarc" && ! -e "$candidate/condarc" && ! -e "$candidate/condarc.d" ]] || return 1
  done
  local builds=("$dir"/conda-meta/conda-[0-9]*.json)
  local libs=("$dir"/lib/python3.*/site-packages/conda/activate.py)
  [[ ${#builds[@]} == 1 && -f ${builds[0]} && ${#libs[@]} -gt 0 && -f ${libs[0]} ]] || return 1
  # Some distributions expose the same package via two Python directory names.
  for candidate in "${libs[@]}"; do
    [[ $candidate -ef ${libs[0]} ]] || return 1
  done
  local hooks="$dir/etc/conda/activate.d" tracked=()
  [[ ! -e $hooks || ( -d $hooks && -r $hooks && -x $hooks && ! -L $hooks ) ]] || return 1
  for candidate in "$hooks"/*.sh "$hooks"/.*.sh "$hooks"/.sh; do
    [[ -e $candidate || -L $candidate ]] || continue
    [[ $candidate == "$hooks/libglib_activate.sh" && -f $candidate &&
       -r $candidate && ! -L $candidate ]] || return 1
    tracked+=("$candidate")
  done
  [[ ! -d $dir/envs ]] || tracked+=("$dir/envs")
  [[ ! -f $HOME/.conda/environments.txt ]] || tracked+=("$HOME/.conda/environments.txt")
  __loopy_cached "$1" "$dir"/bin/{conda,python} "$dir"/conda-meta{,/history} "${builds[0]}" \
    "${libs[0]}" "${libs[0]%/*}"/base/context.py "${libs[0]%/conda/*}" \
    "$dir/etc/profile.d/conda.sh" "${tracked[@]}" && [[ $__loopy_selection == base ]]
}

# Only split an exact "installed conda.sh + activate base" hook. Execute
# the installed shell code once, and compare the *actual* activation effect.
__loopy_default_hook() {
  [[ -n $__loopy_record && $1 == "$(<"$HOME/$2/etc/profile.d/conda.sh")"$'\n\nconda activate base' ]]
}

__loopy_verify_conda() {
  local dir=$1
  [[ -n $__loopy_before && $CONDA_PREFIX == "$dir" && $CONDA_DEFAULT_ENV == base && $CONDA_SHLVL == 1 &&
     $CONDA_PROMPT_MODIFIER == '(base) ' && $PATH == "$dir/bin:$__loopy_path" &&
     $PS1 == "$__loopy_ps1" && $(__loopy_exports conda) == "$__loopy_before" ]] || return 0
  __loopy_remember base
}

# Let NVM resolve project-specific versions, npm prefixes and custom setups.
# No .nvmrc is parsed by Loopy, even if it contains shell metacharacters.
__loopy_nvm_ready() {
  local folder=$PWD alias node mode=default tracked=()
  __loopy_record=
  [[ $PWD == /* && $NVM_DIR == /* && -s $NVM_DIR/nvm.sh && ! -L $NVM_DIR &&
     ! -e $HOME/.npmrc && -z ${PREFIX-} && -z ${NPM_CONFIG_PREFIX-} &&
     -z ${npm_config_prefix-} && -z ${MANPATH-} && ${NVM_SYMLINK_CURRENT-} != true &&
     $- != *[fau]* && -z ${GLOBIGNORE-} && -d $NVM_DIR/versions/node ]] || return 1
  shopt -q failglob && return 1
  while [[ -n $folder ]]; do
    [[ ! -e $folder/.nvmrc && ! -e $folder/.npmrc ]] || return 1
    folder=${folder%/*}
  done
  node=$(type -P node) || node=
  if [[ $node ]]; then
    [[ $node == "$NVM_DIR"/versions/node/v*/bin/node && -x $node ]] || return 1
    mode=inherited
  fi
  # Login profiles often supply a different PATH. Keep both checks warm.
  if shopt -q login_shell; then mode+=-login; fi
  # default can refer to another alias, including lts/*. In-place edits
  # change the alias file but not its parent directory.
  for alias in "$NVM_DIR"/alias{,/*,/lts/*} "$NVM_DIR"/versions/node/v*/bin/node; do
    [[ ! -e $alias ]] || tracked+=("$alias")
  done
  __loopy_path=$PATH
  if __loopy_cached "nvm-$mode" "$NVM_DIR/nvm.sh" "$NVM_DIR/versions/node" "${tracked[@]}" &&
      [[ $__loopy_selection =~ ^(keep|prepend)-v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    __loopy_bin="$NVM_DIR/versions/node/${__loopy_selection#*-}/bin"
    [[ -x $__loopy_bin/node && ( ! $node || $node == "$__loopy_bin/node" ) ]] && return 0
  fi
  if [[ -n $__loopy_record ]]; then
    __loopy_before=$(__loopy_exports nvm)
  fi
  return 1
}

__loopy_verify_nvm() {
  [[ -n $__loopy_record && -n $__loopy_before && $NVM_BIN == "$NVM_DIR"/versions/node/*/bin ]] || return 0
  local version=${NVM_BIN%/bin} script
  version=${version##*/}
  [[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $NVM_BIN == "$NVM_DIR/versions/node/$version/bin" &&
     $NVM_INC == "${NVM_BIN%/bin}/include/node" && $(type -P node) == "$NVM_BIN/node" ]] || return 0
  declare -F nvm nvm_change_path nvm_process_parameters >/dev/null || return 0
  script=$(<"$NVM_DIR/nvm.sh")
  [[ $script == *'--no-use)'* && $script == *'nvm_process_parameters'* &&
     $(__loopy_exports nvm) == "$__loopy_before" ]] || return 0
  # Only replay the two simple transformations we actually observed.
  if [[ $PATH == "$__loopy_path" ]]; then
    __loopy_remember "keep-$version"
  elif [[ $PATH == "$NVM_BIN:$__loopy_path" ]]; then
    __loopy_remember "prepend-$version"
  fi
}

__loopy_prepare() {
  local src=$'\n'"$1" block repl distribution dir cold load declaration line
  [[ $BASH_VERSINFO -ge 5 && -e /dev/fd && ! -L "$HOME/.bashrc" ]] || return 1
  shopt -q nocasematch && return 1
  shopt -q failglob && return 1
  [[ $HOME =~ ^/[A-Za-z0-9_./-]+$ && $src != *BASH_SOURCE* &&
     ${src//' <<<'/} != *'<<'* && $src != *'__loopy_'* ]] || return 1
  for distribution in anaconda3 miniconda3 miniforge3 mambaforge; do
    dir=$HOME/$distribution
    [[ $src == *"$dir/bin/conda"* ]] || continue
    IFS= read -r -d '' block <<BLOCK || :
# >>> conda initialize >>>
# !! Contents within this block are managed by 'conda init' !!
__conda_setup="\$('$dir/bin/conda' 'shell.bash' 'hook' 2> /dev/null)"
if [ \$? -eq 0 ]; then
    eval "\$__conda_setup"
else
    if [ -f "$dir/etc/profile.d/conda.sh" ]; then
        . "$dir/etc/profile.d/conda.sh"
    else
        export PATH="$dir/bin:\$PATH"
    fi
fi
unset __conda_setup
# <<< conda initialize <<<
BLOCK
    if [[ $src == *$'\n'"$block"* ]]; then
      # Preserve the installer's original failure branch and eval for a
      # nonstandard hook. No second evaluation of the user's startup file.
      cold="if __loopy_default_hook \"\$__conda_setup\" $distribution; then
        . \"$dir/etc/profile.d/conda.sh\"
        __loopy_path=\$PATH
        __loopy_ps1=\$PS1
        [[ \$PS1 == *POWERLINE_COMMAND* ]] || __loopy_ps1=\"(base) \$PS1\"
        __loopy_before=\$(__loopy_exports conda)
        conda activate base && __loopy_verify_conda \"$dir\"
    else
        eval \"\$__conda_setup\"
    fi"
      line='eval "$__conda_setup"'
      cold=${block/"$line"/"$cold"}
      repl="if __loopy_conda_ready $distribution; then
    . \"$dir/etc/profile.d/conda.sh\"
    export CONDA_PREFIX=\"$dir\" CONDA_SHLVL=1 CONDA_DEFAULT_ENV=base CONDA_PROMPT_MODIFIER='(base) '
    export PATH=\"$dir/bin:\$PATH\"
    [[ \$PS1 == *POWERLINE_COMMAND* ]] || PS1=\"(base) \$PS1\"
    if [[ -f \"$dir/etc/conda/activate.d/libglib_activate.sh\" ]]; then
        . \"$dir/etc/conda/activate.d/libglib_activate.sh\"
    fi
    hash -r
    unset __conda_setup
else
${cold}fi
"
      src="${src/"$block"/"$repl"}"
    fi
  done

  load='^\[ -s "\$NVM_DIR/nvm\.sh" \] && \\?\. "\$NVM_DIR/nvm\.sh"([[:blank:]]+#.*)?[[:blank:]]*$'
  for declaration in 'export NVM_DIR="$HOME/.nvm"' \
    'export NVM_DIR="$([ -z "${XDG_CONFIG_HOME-}" ] && printf %s "${HOME}/.nvm" || printf %s "${XDG_CONFIG_HOME}/nvm")"'; do
    block=$'\n'"$declaration"$'\n'
    [[ $src == *"$block"* ]] || continue
    # Bash's shortest wildcard prefix removal scans every possible prefix.
    # Match the one following line in a single pass even on long profiles.
    [[ $src =~ "$block"([^$'\n']*) ]] || continue
    line=${BASH_REMATCH[1]}
    [[ $line =~ $load ]] || continue
    IFS= read -r -d '' repl <<'BLOCK' || :
if __loopy_nvm_ready; then
    \. "$NVM_DIR/nvm.sh" --no-use
    export NVM_BIN="$__loopy_bin" NVM_INC="${__loopy_bin%/bin}/include/node"
    [[ $__loopy_selection == keep-* ]] || export PATH="$NVM_BIN:$PATH"
    hash -r
else
    [ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh" && __loopy_verify_nvm
fi
BLOCK
    src=${src/"$block$line"$'\n'/"$block$repl"}
    break
  done
  src=${src#$'\n'}
  [[ $src != "$1" ]] || return 1
  __loopy_src=$src
}

# For an agent, Herdr normally uses a login shell. Preserve the system
# profile and the user's login-only exports. Only redirect the ordinary
# Ubuntu source line, otherwise let the real profile run as written.
if shopt -q login_shell; then
  [[ ! -r /etc/profile ]] || builtin source /etc/profile
  for __loopy_file in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
    [[ -f $__loopy_file && -r $__loopy_file ]] || continue
    __loopy_profile=$(<"$__loopy_file")
    __loopy_line=$'\n    . ~/.bashrc\n'
    if [[ $__loopy_file == "$HOME/.profile" && ! -L $__loopy_file && -r $HOME/.bashrc &&
          $__loopy_profile == *"$__loopy_line"* && $__loopy_profile != *BASH_SOURCE* &&
          $__loopy_profile != *'<<'* && $__loopy_profile != *__loopy_* ]] &&
        __loopy_prepare "$(<"$HOME/.bashrc")"$'\n'; then
      __loopy_inline=$'\n    builtin source <(builtin printf "%s" "$__loopy_src")\n'
      builtin source <(builtin printf '%s\n' "${__loopy_profile/"$__loopy_line"/"$__loopy_inline"}")
    else
      builtin source "$__loopy_file"
    fi
    break
  done
  unset __loopy_file __loopy_line __loopy_profile __loopy_inline
elif [[ -f $HOME/.bashrc && -r $HOME/.bashrc ]]; then
  if __loopy_prepare "$(<"$HOME/.bashrc")"$'\n'; then
    builtin source <(builtin printf '%s' "$__loopy_src")
  else
    builtin source "$HOME/.bashrc"
  fi
fi
unset __loopy_src
unset __loopy_record __loopy_selection __loopy_stamp __loopy_before __loopy_path __loopy_ps1 __loopy_bin
unset -f __loopy_cached __loopy_remember __loopy_exports __loopy_conda_ready __loopy_default_hook
unset -f __loopy_verify_conda __loopy_nvm_ready __loopy_verify_nvm __loopy_prepare
