# For /bin/bash --rcfile ... -i. Keep the user's complete interactive startup file.
# Only substitute canonical installers. Never interpolate project text into shell source.
__loopy_conda_fast() {
  local dir="$HOME/$1" candidate
  [[ -z ${!CONDA_@} && -z ${CONDARC+x} && -z ${_CE_CONDA-} && -z ${_CE_M-} &&
     -z ${GLOBIGNORE-} && $- != *f* && ! -L $dir &&
     -x "$dir/bin/conda" && -x "$dir/bin/python" && -r "$dir/etc/profile.d/conda.sh" &&
     -f "$dir/conda-meta/history" && ! -e "$dir/conda-meta/state" &&
     ! -e "$dir/etc/conda/env_vars.d" ]] || return 1
  shopt -q failglob && return 1
  for candidate in /etc/conda /var/lib/conda "$dir" "${XDG_CONFIG_HOME:-$HOME/.config}/conda" \
      "$HOME/.config/conda" "$HOME/.conda" "$HOME"; do
    [[ ! -e "$candidate/.condarc" && ! -e "$candidate/condarc" && ! -e "$candidate/condarc.d" ]] || return 1
  done
  # Validated against the default base hook in conda 24.11.3.
  local builds=("$dir"/conda-meta/conda-[0-9]*.json)
  [[ ${#builds[@]} == 1 && ${builds[0]} == "$dir"/conda-meta/conda-24.11.3-*.json &&
     -f ${builds[0]} ]] || return 1
  local templates=("$dir"/lib/python3.??/site-packages/conda/shell/etc/profile.d/conda.sh)
  [[ ${#templates[@]} == 1 && -r ${templates[0]} ]] || return 1
  # Check before sourcing conda.sh, which already changes PATH. Leave
  # nonstandard activation hooks and their execution order to Conda.
  local hooks="$dir/etc/conda/activate.d"
  [[ ! -e $hooks || ( -d $hooks && -r $hooks && -x $hooks && ! -L $hooks ) ]] || return 1
  for candidate in "$hooks"/*.sh "$hooks"/.*.sh "$hooks"/.sh; do
    [[ -e $candidate || -L $candidate ]] || continue
    [[ $candidate == "$hooks/libglib_activate.sh" && -f $candidate &&
       -r $candidate && ! -L $candidate ]] || return 1
  done
  local prefix="export CONDA_EXE='$dir/bin/conda'
export _CE_M=''
export _CE_CONDA=''
export CONDA_PYTHON_EXE='$dir/bin/python'

"
  [[ $(<"$dir/etc/profile.d/conda.sh") == "$prefix$(<"${templates[0]}")" ]]
}

# Herdr may already have inherited a Node selected by NVM. Load its
# functions and apply the same PATH ordering without resolving it again.
__loopy_node_ready() {
  local node version
  [[ $NVM_DIR == "$HOME/.nvm" && -s $NVM_DIR/nvm.sh && ! -e $HOME/.npmrc &&
     -z ${PREFIX-} && -z ${NPM_CONFIG_PREFIX-} && -z ${npm_config_prefix-} &&
     -z ${MANPATH-} && ${NVM_SYMLINK_CURRENT-} != true &&
     $(<"$NVM_DIR/nvm.sh") == *"nvm_echo '0.40.3'"* ]] || return 1
  node=$(type -P node) || return 1
  version=${node#"$NVM_DIR"/versions/node/}
  version=${version%/bin/node}
  [[ $version =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $node == "$NVM_DIR/versions/node/$version/bin/node" && -x $node ]]
}

__loopy_prepare() {
  local src="${1}" block repl distribution dir
  [[ $BASH_VERSINFO -ge 5 && -e /dev/fd && ! -L "$HOME/.bashrc" ]] || return 1
  shopt -q nocasematch && return 1
  shopt -q failglob && return 1
  [[ $HOME =~ ^/[A-Za-z0-9_./-]+$ && $src != *BASH_SOURCE* &&
     ${src//' <<<'/} != *'<<'* && $src != *'__loopy_'* ]] || return 1
  for distribution in anaconda3 miniconda3; do
    dir=$HOME/$distribution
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
      # Equivalent to the first default 'shell.posix activate base' for
      # this version. conda.sh supplies condabin and the real conda function
      # for every subsequent activate/deactivate. Never cache a user's PATH.
      repl="if __loopy_conda_fast $distribution; then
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
${block}fi
"
      src="${src/"$block"/"$repl"}"
    fi
  done
  IFS= read -r -d '' block <<'BLOCK' || :
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"  # This loads nvm
[ -s "$NVM_DIR/bash_completion" ] && \. "$NVM_DIR/bash_completion"  # This loads nvm bash_completion
BLOCK
  if [[ $src == *$'\n'"$block"* ]]; then
    IFS= read -r -d '' repl <<'BLOCK' || :
export NVM_DIR="$HOME/.nvm"
if __loopy_node_ready; then
    \. "$NVM_DIR/nvm.sh" --no-use
    NVM_BIN=$(type -P node)
    export NVM_BIN=${NVM_BIN%/node}
    export NVM_INC="${NVM_BIN%/bin}/include/node"
    PATH=$(nvm_change_path "$PATH" "/bin" "${NVM_BIN%/bin}")
    export PATH
    hash -r
else
    [ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"  # This loads nvm
fi
[ -s "$NVM_DIR/bash_completion" ] && \. "$NVM_DIR/bash_completion"  # This loads nvm bash_completion
BLOCK
    src="${src/"$block"/"$repl"}"
  fi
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
unset -f __loopy_conda_fast __loopy_node_ready __loopy_prepare
