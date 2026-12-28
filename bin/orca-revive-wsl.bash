#!/bin/bash
# Invoked explicitly by the selected WSL2 shell. Windows owns the state directory.
set -u
[[ -n ${WSL_DISTRO_NAME-} && -r /proc/sys/kernel/osrelease ]] || exit 1
kernel=$(</proc/sys/kernel/osrelease)
[[ $kernel == *[Mm]icrosoft*WSL2* ]] || exit 1

# Probe and commit run only during an explicit Windows install/uninstall. Verify
# the profile in the guest filesystem, where symlinks and permissions are known.
if [[ $1 == --probe || $1 == --update ]]; then
  set -eo pipefail
  export PATH=/usr/bin:/bin
  home=$3
  if [[ $home == - ]]; then home=$HOME; fi
  [[ $home == /* && $home != / && -d $home && $(realpath -e -- "$home") == "$home" ]]
  case "$2" in
    bash) rc=$home/.bashrc ;;
    zsh) rc=${ZDOTDIR:-$home}/.zshrc ;;
    fish) rc=${XDG_CONFIG_HOME:-$home/.config}/fish/config.fish ;;
    *) exit 1 ;;
  esac
  [[ $rc == "$home/"* && ! -L $rc && $(realpath -m -- "$rc") == "$rc" ]]
  [[ ! -e $rc || ( -f $rc && -O $rc && -r $rc && -w $rc ) ]]
  if [[ $1 == --probe ]]; then
    node=$(wslpath -u "$4")
    if [[ $5 == install ]]; then
      [[ -x $node && -n ${WSL_INTEROP-} ]]
      type -P "$2" >/dev/null
      type -P stty >/dev/null
      "$node" -e 'process.exit(process.platform === "win32" ? 0 : 1)'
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
case "$phase" in
  start)
    IFS= read -r -d '' line || exit 0
    bridge start '' "$line"
    ;;
  end) bridge end "${1:-0}" ;;
  prompt)
    empty_prompt || exit 0
    reply=$(bridge prompt '') || exit 0
    mapfile -t plan <<< "$reply"
    [[ ${#plan[@]} -ge 6 && ${plan[0]} == revive-wsl-v1 && ${plan[-1]} == end ]] || exit 0
    unset 'plan[-1]'
    builtin cd -P -- "${plan[1]}" && [[ $PWD == "${plan[1]}" ]] || exit 0
    case ${plan[2]} in
      -) ;;
      CLAUDE_CONFIG_DIR|CODEX_HOME|OPENCODE_CONFIG_DIR|MIMOCODE_CONFIG_DIR|PI_CODING_AGENT_DIR)
        export "${plan[2]}=${plan[3]}" ;;
      *) exit 0 ;;
    esac
    exe=$(type -P -- "${plan[4]}") || exit 0
    [[ $exe == /* && -f $exe && -x $exe ]] && empty_prompt || exit 0
    bridge launch '' "${plan[@]:4}" >/dev/null || exit 0
    if ! empty_prompt; then bridge end 0; exit 0; fi
    "$exe" "${plan[@]:5}"
    bridge end "$?"
    ;;
esac
exit 0
