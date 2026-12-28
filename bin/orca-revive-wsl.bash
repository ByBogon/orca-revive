#!/bin/bash
# Invoked explicitly by the selected WSL2 shell. Windows owns the state directory.
set -u
[[ -n ${WSL_DISTRO_NAME-} && -r /proc/sys/kernel/osrelease ]] || exit 1
kernel=$(</proc/sys/kernel/osrelease)
[[ $kernel == *[Mm]icrosoft*WSL2* ]] || exit 1

# Discovery returns only guest and managed block metadata. The complete
# profile crosses to the CLI only when the user selects an edit or preview.
if [[ $1 == --inspect || $1 == --probe || $1 == --update ]]; then
  set -eo pipefail
  export PATH=/usr/local/bin:/usr/bin:/bin
  home=$3
  if [[ $home == - ]]; then home=$HOME; fi
  [[ $home == /* && $home != / && -d $home && $(realpath -e -- "$home") == "$home" ]]
  profile() {
    case "$1" in
      bash) rc=$home/.bashrc ;;
      zsh) rc=${ZDOTDIR:-$home}/.zshrc ;;
      fish) rc=${XDG_CONFIG_HOME:-$home/.config}/fish/config.fish ;;
      *) return 1 ;;
    esac
    [[ $rc == "$home/"* && ! -L $rc && $(realpath -m -- "$rc") == "$rc" ]] || return 1
    [[ ! -e $rc || ( -f $rc && -O $rc && -r $rc && -w $rc ) ]]
  }
  if [[ $1 != --update ]]; then
    node=-
    connection=missing_node
    if [[ $4 != - ]]; then
      node=$(wslpath -u "$4") || node=-
      connection=interop
      if [[ -x $node && -n ${WSL_INTEROP-} ]]; then
        version=$("$node" -p 'process.platform + "/" + process.versions.node' 2>/dev/null) || version=''
        if [[ $version =~ ^win32/([0-9]+)\.([0-9]+)\. ]]; then
          connection=old_node
          if (( BASH_REMATCH[1] > 22 || BASH_REMATCH[1] == 22 && BASH_REMATCH[2] >= 15 )); then connection=ready; fi
        fi
      fi
    fi
    if ! type -P stty >/dev/null; then connection=no_stty; fi
  fi
  if [[ $1 == --inspect ]]; then
    login=$(getent passwd "$UID" 2>/dev/null) || login=''
    printf '%s\0' "$WSL_DISTRO_NAME" "$UID" "${login##*/}" "$connection" "$node" "$0"
    for shell in bash zsh fish; do
      available=0
      if type -P "$shell" >/dev/null; then available=1; fi
      rc='' hash='' install='' block='' state=blocked
      if profile "$shell"; then
        file=$rc
        if [[ ! -e $file ]]; then file=/dev/null; fi
        hash=$(sha256sum < "$file")
        hash=${hash%% *}
        if grep -qE '# (>>> orca-revive-wsl >>>|<<< orca-revive-wsl <<<|orca-revive-wsl-)' "$file"; then
          if [[ $(grep -cFx '# >>> orca-revive-wsl >>>' "$file") == 1 &&
                $(grep -cFx '# <<< orca-revive-wsl <<<' "$file") == 1 &&
                $(grep -cF '# orca-revive-wsl-' "$file") == 1 ]]; then
            install=$(sed -n '/^# >>> orca-revive-wsl >>>$/{n;s/^# orca-revive-wsl-v1 \([0-9a-f]\{32\}\)$/\1/p;}' "$file")
            if [[ $install =~ ^[0-9a-f]{32}$ ]]; then
              state=managed
              block=$(sed -n '/^# >>> orca-revive-wsl >>>$/,/^# <<< orca-revive-wsl <<<$/{p;}' "$file" | sha256sum)
              block=${block%% *}
            fi
          fi
        elif ! grep -qF '# >>> orca-revive >>>' "$file" && ! grep -q $'\r' "$file"; then
          state=missing
        fi
      fi
      printf '%s\0' "$shell" "$available" "$rc" "$state" "$hash" "$install" "$block"
    done
    exit 0
  fi
  profile "$2"
  if [[ $1 == --probe ]]; then
    if [[ $5 == install ]]; then
      [[ $connection == ready ]]
      type -P "$2" >/dev/null
    fi
    printf '%s\0' "$WSL_DISTRO_NAME" "$UID" "$rc" "$node" "$0"
    if [[ -f $rc ]]; then cat -- "$rc"; fi
    exit 0
  fi
  [[ $UID == "$4" && $rc == "$5" ]]
  umask 077
  dir=${rc%/*}
  mkdir -p -- "$dir"
  tmp=$(mktemp -- "$dir/.orca-revive.XXXXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  cat > "$tmp"
  [[ $(sha256sum < "$tmp") == "$7  -" ]]
  if [[ -f $rc ]]; then
    [[ $(sha256sum < "$rc") == "$6  -" ]]
    chmod --reference="$rc" "$tmp"
  else
    [[ $(sha256sum < /dev/null) == "$6  -" ]]
  fi
  mv -fT -- "$tmp" "$rc"
  exit 0
fi

[[ $# -ge 10 && -n ${ORCA_TERMINAL_HANDLE-} && $WSL_DISTRO_NAME == "$3" && $UID == "$4" ]] || exit 0
shell=$1 install=$2 node=$5 cli=$6 config=$7 state=$8 data=$9
shift 9
phase=$1
shift
[[ -x $node && -n ${WSL_INTEROP-} ]] || exit 0
# Boot UUID covers the VM. PID 1 start ticks also distinguish distro restarts.
stat=$(</proc/1/stat) || exit 0
read -ra fields <<< "${stat##*) }"
boot=$(</proc/sys/kernel/random/boot_id):${fields[19]}
# A canonical tty reports no readable data until Enter. Temporarily expose
# partial lines to a non-consuming poll and restore all original tty flags.
empty_prompt() (
  [[ -t 0 && -t 1 ]] || exit 1
  saved=$(stty -g) || exit 1
  trap 'stty "$saved" || exit 1' EXIT
  trap 'exit 1' HUP INT TERM
  stty -icanon min 1 time 0 || exit 1
  ! read -rt 0
)
bridge() {
  local mode=$1 code=$2
  shift 2
  {
    printf '%s\0' "$WSL_DISTRO_NAME" "$UID" "$shell" "$install" "$kernel" "$boot" \
      "$ORCA_TERMINAL_HANDLE" "${ORCA_PANE_KEY-}" "${ORCA_WORKTREE_ID-}" "${ORCA_PTY_ID-}" "$(pwd -P)" "$code" \
      "${CLAUDE_CONFIG_DIR-}" "${CODEX_HOME-}" "${OPENCODE_CONFIG_DIR-}" "${MIMOCODE_CONFIG_DIR-}" "${PI_CODING_AGENT_DIR-}"
    if (( $# )); then printf '%s\0' "$@"; fi
  } | "$node" "$cli" --config-dir "$config" --state-dir "$state" wsl-hook --wsl-user-data "$data" --phase "$mode"
}
skip_prompt() {
  bridge skip "$1" >/dev/null 2>&1 || :
  exit 0
}
case "$phase" in
  start)
    IFS= read -r -d '' line || exit 0
    bridge start '' "$line"
    ;;
  end) bridge end "${1:-0}" ;;
  prompt)
    [[ -t 0 && -t 1 ]] || skip_prompt no_tty
    empty_prompt || skip_prompt typing
    reply=$(bridge prompt '') || skip_prompt worker
    [[ -n $reply ]] || exit 0
    mapfile -t plan <<< "$reply"
    [[ ${#plan[@]} -ge 6 && ${plan[0]} == revive-wsl-v1 && ${plan[-1]} == end ]] || skip_prompt worker
    unset 'plan[-1]'
    builtin cd -P -- "${plan[1]}" && [[ $PWD == "${plan[1]}" ]] || skip_prompt cwd
    case ${plan[2]} in
      -) ;;
      CLAUDE_CONFIG_DIR|CODEX_HOME|OPENCODE_CONFIG_DIR|MIMOCODE_CONFIG_DIR|PI_CODING_AGENT_DIR)
        export "${plan[2]}=${plan[3]}" ;;
      *) exit 0 ;;
    esac
    exe=$(type -P -- "${plan[4]}") || skip_prompt executable
    [[ $exe == /* && -f $exe && -x $exe ]] || skip_prompt executable
    empty_prompt || skip_prompt typing
    bridge launch '' "${plan[@]:4}" >/dev/null || exit 0
    if ! empty_prompt; then bridge end 0; skip_prompt typing; fi
    "$exe" "${plan[@]:5}"
    bridge finished "$?"
    ;;
esac
exit 0
