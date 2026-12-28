import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { shellQuote } from './agents'
import { rcPathForShell } from './paths'
import type { HookFileStatus, HookInstallStatus, SupportedShell } from './types'

import { installationShells, localSupport } from './platform'
import { editPowerShellProfile, powerShellProfile, PWSH_MARKER } from './pwsh-profile'

export const HOOK_BLOCK_START = '# >>> orca-revive >>>'
export const HOOK_BLOCK_END = '# <<< orca-revive <<<'

const HOOK_VERSION_MARKER = '# orca-revive-hook-v2'

export function generateHookBlock(shell: SupportedShell, binPath?: string | null): string {
  if (shell === 'pwsh') {
    if (!binPath) throw new Error('PowerShell setup requires a path to orca-revive.mjs.')
    return powerShellProfile(binPath)
  }
  const resolver = binPath
    ? `command -v orca-revive >/dev/null 2>&1 && _or_bin="$(command -v orca-revive)" || _or_bin=${shellQuote(binPath)}`
    : `if command -v orca-revive >/dev/null 2>&1; then _or_bin="$(command -v orca-revive)"; elif [ -x "$HOME/.local/bin/orca-revive" ]; then _or_bin="$HOME/.local/bin/orca-revive"; elif [ -x "$HOME/.npm-global/bin/orca-revive" ]; then _or_bin="$HOME/.npm-global/bin/orca-revive"; fi`
  const initBody = generateShellInit(shell, binPath ?? 'orca-revive')
    .replace(`${HOOK_VERSION_MARKER}\n`, '')
    .trimEnd()

  if (shell === 'fish') {
    const fishBin = binPath
      ? `set -l _or_bin (command -s orca-revive; or echo ${shellQuote(binPath)})`
      : `set -l _or_bin (command -s orca-revive; or test -x "$HOME/.local/bin/orca-revive" && echo "$HOME/.local/bin/orca-revive"; or test -x "$HOME/.npm-global/bin/orca-revive" && echo "$HOME/.npm-global/bin/orca-revive")`
    return [
      HOOK_BLOCK_START,
      HOOK_VERSION_MARKER,
      'if status is-interactive; and set -q ORCA_TERMINAL_HANDLE',
      `  ${fishBin}`,
      '  if test -n "$_or_bin"; and test -x "$_or_bin"',
      '    set -g __ORCA_REVIVE_BIN "$_or_bin"',
      initBody,
      '  end',
      'end',
      HOOK_BLOCK_END
    ].join('\n')
  }

  const assignBin = shell === 'zsh' ? 'typeset -g __ORCA_REVIVE_BIN="$_or_bin"' : '__ORCA_REVIVE_BIN="$_or_bin"'
  return [
    HOOK_BLOCK_START,
    HOOK_VERSION_MARKER,
    `if [ -n "\${ORCA_TERMINAL_HANDLE:-}" ] || [ -n "\${ORCA_PANE_KEY:-}" ]; then`,
    `  _or_bin=""`,
    `  ${resolver}`,
    `  if [ -n "$_or_bin" ] && [ -x "$_or_bin" ]; then`,
    `    ${assignBin}`,
    initBody,
    `  fi`,
    `  unset _or_bin`,
    `fi`,
    HOOK_BLOCK_END
  ].join('\n')
}

export function generateShellInit(shell: SupportedShell, binPath = 'orca-revive'): string {
  if (shell === 'pwsh') return powerShellProfile(binPath)
  const quotedBin = shellQuote(binPath)

  if (shell === 'zsh') {
    return `${HOOK_VERSION_MARKER}
if [[ -z "\${ORCA_TERMINAL_HANDLE:-}" && -z "\${ORCA_PANE_KEY:-}" ]]; then
  return 0 2>/dev/null || exit 0
fi
if [[ -z "\${__ORCA_REVIVE_LOADED:-}" ]]; then
  typeset -g __ORCA_REVIVE_LOADED=1
  if [[ -z "\${__ORCA_REVIVE_BIN:-}" ]]; then
    typeset -g __ORCA_REVIVE_BIN=${quotedBin}
  fi

  __orca_revive_preexec() {
    local cmd="$1"
    [[ -z "$cmd" ]] && return 0
    # Ignore shell-internal revive calls and leading-space relaunches.
    [[ "$cmd" == " "* || "$cmd" == *"orca-revive "* ]] && return 0
    "$__ORCA_REVIVE_BIN" hook-event --phase start --command "$cmd" --cwd "$PWD" --pty-id "\${ORCA_PTY_ID:-}" --pane-key "\${ORCA_PANE_KEY:-}" >/dev/null 2>&1 &!
  }

  __orca_revive_precmd() {
    local exit_code=$?
    # Shutdown guard: do not clear running command state on SIGHUP(129), SIGKILL(137), SIGTERM(143).
    if [[ -z "\${__ORCA_REVIVE_INIT_DONE:-}" ]]; then
      typeset -g __ORCA_REVIVE_INIT_DONE=1
      local relaunch
      relaunch="$("$__ORCA_REVIVE_BIN" hook-rehydrate --shell zsh --cwd "$PWD" --pty-id "\${ORCA_PTY_ID:-}" --pane-key "\${ORCA_PANE_KEY:-}" 2>/dev/null)"
      if [[ -n "$relaunch" ]]; then
        print -z -- " $relaunch"
      fi
      return 0
    fi
    if [[ "$exit_code" -eq 129 || "$exit_code" -eq 137 || "$exit_code" -eq 143 ]]; then
      return 0
    fi
    "$__ORCA_REVIVE_BIN" hook-event --phase end --exit-code "$exit_code" --cwd "$PWD" --pty-id "\${ORCA_PTY_ID:-}" --pane-key "\${ORCA_PANE_KEY:-}" >/dev/null 2>&1 &!
  }

  autoload -Uz add-zsh-hook
  add-zsh-hook preexec __orca_revive_preexec
  add-zsh-hook precmd __orca_revive_precmd
fi
`
  }

  if (shell === 'bash') {
    return `${HOOK_VERSION_MARKER}
if [ -z "\${ORCA_TERMINAL_HANDLE:-}" ] && [ -z "\${ORCA_PANE_KEY:-}" ]; then
  return 0 2>/dev/null || exit 0
fi
if [ -z "\${__ORCA_REVIVE_LOADED:-}" ]; then
  __ORCA_REVIVE_LOADED=1
  if [ -z "\${__ORCA_REVIVE_BIN:-}" ]; then
    __ORCA_REVIVE_BIN=${quotedBin}
  fi
  __ORCA_REVIVE_IN_CMD=0

  __orca_revive_debug() {
    [ "$__ORCA_REVIVE_IN_CMD" -eq 0 ] && return 0
    local cmd="$BASH_COMMAND"
    case "$cmd" in
      __orca_revive_*|*"orca-revive "*|" "*) return 0 ;;
    esac
    __ORCA_REVIVE_IN_CMD=0
    ( "$__ORCA_REVIVE_BIN" hook-event --phase start --command "$cmd" --cwd "$PWD" --pty-id "\${ORCA_PTY_ID:-}" --pane-key "\${ORCA_PANE_KEY:-}" >/dev/null 2>&1 ) &
  }

  __orca_revive_prompt() {
    local exit_code=$?
    if [ -z "\${__ORCA_REVIVE_INIT_DONE:-}" ]; then
      __ORCA_REVIVE_INIT_DONE=1
      local relaunch
      relaunch="$("$__ORCA_REVIVE_BIN" hook-rehydrate --shell bash --cwd "$PWD" --pty-id "\${ORCA_PTY_ID:-}" --pane-key "\${ORCA_PANE_KEY:-}" 2>/dev/null)"
      if [ -n "$relaunch" ]; then
        history -s -- "$relaunch" >/dev/null 2>&1 || true
        eval "$relaunch"
        exit_code=$?
        ( "$__ORCA_REVIVE_BIN" hook-event --phase end --exit-code "$exit_code" --cwd "$PWD" --pty-id "\${ORCA_PTY_ID:-}" --pane-key "\${ORCA_PANE_KEY:-}" >/dev/null 2>&1 ) &
      fi
      __ORCA_REVIVE_IN_CMD=1
      return 0
    fi
    if [ "$exit_code" -ne 129 ] && [ "$exit_code" -ne 137 ] && [ "$exit_code" -ne 143 ]; then
      ( "$__ORCA_REVIVE_BIN" hook-event --phase end --exit-code "$exit_code" --cwd "$PWD" --pty-id "\${ORCA_PTY_ID:-}" --pane-key "\${ORCA_PANE_KEY:-}" >/dev/null 2>&1 ) &
    fi
    __ORCA_REVIVE_IN_CMD=1
  }

  case ";\${PROMPT_COMMAND:-};" in
    *";__orca_revive_prompt;"*) ;;
    *) PROMPT_COMMAND="__orca_revive_prompt\${PROMPT_COMMAND:+;\$PROMPT_COMMAND}" ;;
  esac
  trap '__orca_revive_debug' DEBUG
fi
`
  }

  return `${HOOK_VERSION_MARKER}
if not set -q ORCA_TERMINAL_HANDLE; and not set -q ORCA_PANE_KEY
  exit 0
end
if not set -q __ORCA_REVIVE_LOADED
  set -g __ORCA_REVIVE_LOADED 1
  if not set -q __ORCA_REVIVE_BIN
    set -g __ORCA_REVIVE_BIN ${quotedBin}
  end

  function __orca_revive_preexec --on-event fish_preexec
    set -l cmd "$argv[1]"
    if test -z "$cmd"; or string match -q ' *' -- "$cmd"; or string match -q '*orca-revive *' -- "$cmd"
      return
    end
    "$__ORCA_REVIVE_BIN" hook-event --phase start --command "$cmd" --cwd "$PWD" --pty-id "$ORCA_PTY_ID" --pane-key "$ORCA_PANE_KEY" >/dev/null 2>&1 &
    disown 2>/dev/null
  end

  function __orca_revive_postexec --on-event fish_postexec
    set -l exit_code $status
    if test "$exit_code" -eq 129; or test "$exit_code" -eq 137; or test "$exit_code" -eq 143
      return
    end
    "$__ORCA_REVIVE_BIN" hook-event --phase end --exit-code "$exit_code" --cwd "$PWD" --pty-id "$ORCA_PTY_ID" --pane-key "$ORCA_PANE_KEY" >/dev/null 2>&1 &
    disown 2>/dev/null
  end

  function __orca_revive_first_prompt --on-event fish_prompt
    if not set -q __ORCA_REVIVE_INIT_DONE
      set -g __ORCA_REVIVE_INIT_DONE 1
      set -l relaunch ("$__ORCA_REVIVE_BIN" hook-rehydrate --shell fish --cwd "$PWD" --pty-id "$ORCA_PTY_ID" --pane-key "$ORCA_PANE_KEY" 2>/dev/null)
      if test -n "$relaunch"
        commandline -r -- " $relaunch"
      end
    end
  end
end
`
}

export function inspectHookFile(
  shell: SupportedShell,
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  binPath?: string | null
): HookFileStatus {
  const rcPath = rcPathForShell(shell, env, homeDir)
  if (!existsSync(rcPath)) {
    return { shell, rcPath, state: 'missing' }
  }
  try {
    const content = readFileSync(rcPath, 'utf8')
    const startIdx = content.indexOf(HOOK_BLOCK_START)
    const endIdx = content.indexOf(HOOK_BLOCK_END)
    if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
      return { shell, rcPath, state: 'missing' }
    }
    const block = content.slice(startIdx, endIdx + HOOK_BLOCK_END.length)
    if (!block.includes(shell === 'pwsh' ? PWSH_MARKER : HOOK_VERSION_MARKER)) {
      return { shell, rcPath, state: 'update_needed', detail: 'older hook marker detected' }
    }
    if (shell === 'pwsh' && binPath && block.replaceAll('\r\n', '\n') !== powerShellProfile(binPath)) {
      return { shell, rcPath, state: 'update_needed', detail: 'PowerShell hook or Revive CLI path changed' }
    }
    return { shell, rcPath, state: 'installed' }
  } catch (err) {
    return {
      shell,
      rcPath,
      state: 'unreadable',
      detail: err instanceof Error ? err.message : String(err)
    }
  }
}

export function inspectHookStatus(
  binPath: string | null,
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string
): HookInstallStatus {
  const shells: SupportedShell[] = process.platform === 'win32' ? ['pwsh'] : ['zsh', 'bash', 'fish']
  return {
    support: localSupport(env),
    shells: shells.map((shell) => inspectHookFile(shell, env, homeDir, binPath)),
    binPath
  }
}

export function applyHookBlock(existingContent: string, newBlock: string): string {
  const startIdx = existingContent.indexOf(HOOK_BLOCK_START)
  const endIdx = existingContent.indexOf(HOOK_BLOCK_END)
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = existingContent.slice(0, startIdx)
    const after = existingContent.slice(endIdx + HOOK_BLOCK_END.length)
    return `${before}${newBlock}${after}`
  }
  const sep = existingContent.length === 0 ? '' : existingContent.endsWith('\n') ? '\n' : '\n\n'
  return `${existingContent}${sep}${newBlock}\n`
}

export function removeHookBlock(existingContent: string): { content: string; removed: boolean } {
  const startIdx = existingContent.indexOf(HOOK_BLOCK_START)
  const endIdx = existingContent.indexOf(HOOK_BLOCK_END)
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { content: existingContent, removed: false }
  }
  const before = existingContent.slice(0, startIdx).replace(/\n+$/, '\n')
  const after = existingContent.slice(endIdx + HOOK_BLOCK_END.length).replace(/^\n+/, '')
  const joined = after ? `${before}\n${after}` : before === '\n' ? '' : before
  return { content: joined, removed: true }
}

export function installHooks(options: {
  shells: SupportedShell[]
  binPath?: string | null
  env?: NodeJS.ProcessEnv
  homeDir?: string
  dryRun?: boolean
}): Array<{ shell: SupportedShell; rcPath: string; action: 'install' | 'update' | 'unchanged'; block: string }> {
  const results: Array<{ shell: SupportedShell; rcPath: string; action: 'install' | 'update' | 'unchanged'; block: string }> = []
  for (const shell of installationShells(options.shells, options.env ?? process.env)) {
    const rcPath = rcPathForShell(shell, options.env, options.homeDir)
    const block = generateHookBlock(shell, options.binPath)
    if (shell === 'pwsh' && existsSync(rcPath) && !lstatSync(rcPath).isFile()) throw new Error('Check the PowerShell profile path.')
    const existing = existsSync(rcPath) ? readFileSync(rcPath, 'utf8') : ''
    const next = shell === 'pwsh' ? editPowerShellProfile(existing, block) : applyHookBlock(existing, block)
    const hasExisting = existing.includes(HOOK_BLOCK_START)
    const action: 'install' | 'update' | 'unchanged' =
      existing === next ? 'unchanged' : hasExisting ? 'update' : 'install'
    if (!options.dryRun && action !== 'unchanged') {
      mkdirSync(dirname(rcPath), { recursive: true })
      writeFileSync(rcPath, next, 'utf8')
    }
    results.push({ shell, rcPath, action, block })
  }
  return results
}

export function uninstallHooks(options: {
  shells: SupportedShell[]
  env?: NodeJS.ProcessEnv
  homeDir?: string
  dryRun?: boolean
}): Array<{ shell: SupportedShell; rcPath: string; removed: boolean }> {
  const results: Array<{ shell: SupportedShell; rcPath: string; removed: boolean }> = []
  for (const shell of installationShells(options.shells, options.env ?? process.env)) {
    const rcPath = rcPathForShell(shell, options.env, options.homeDir)
    if (!existsSync(rcPath)) {
      results.push({ shell, rcPath, removed: false })
      continue
    }
    if (shell === 'pwsh' && !lstatSync(rcPath).isFile()) throw new Error('Check the PowerShell profile path.')
    const existing = readFileSync(rcPath, 'utf8')
    const { content, removed } = shell === 'pwsh'
      ? { content: editPowerShellProfile(existing, null), removed: existing.includes(HOOK_BLOCK_START) }
      : removeHookBlock(existing)
    if (!options.dryRun && removed) {
      writeFileSync(rcPath, content, 'utf8')
    }
    results.push({ shell, rcPath, removed })
  }
  return results
}
