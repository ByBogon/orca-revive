import { capturePolicy } from './exclusions'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import {
  agentCommand, agentInvocation, agentResumeInvocation, hasControlCharacters, isProgramAllowed, isRecognizedAgentExecutable,
  isValidSessionId, normalizeAgentName, shellQuote, splitCommandLine
} from './agents'
import type { ReviveConfig, SavedPaneRecord } from './types'

export function literal(value: string): string {
  // PowerShell also treats typographic apostrophes as quote characters.
  if (hasControlCharacters(value) || /[\u2018-\u201b\u0085\u2028\u2029]/.test(value)) throw new Error('Unsupported PowerShell argument.')
  return "'" + value.replaceAll("'", "''") + "'"
}

export type PowerShellLaunch = { cwd: string; argv: string[]; profile?: { key: string; value: string } }

// Store a canonical display string for schema 1, never the original PowerShell line.
// It is only used for comparisons. The hook invokes an executable with an array.
export function powerShellCommand(argv: string[]): string {
  return argv.map(shellQuote).join(' ')
}

export function localFolder(path: string): boolean {
  return Boolean(path && isAbsolute(path) && !/^[\\/]{2}/.test(path) && !hasControlCharacters(path) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path)))
}

function executableName(value: string): string {
  return value.split(/[\\/]/).pop()!.replace(/\.(?:exe|ps1|cmd|bat|com)$/i, '').toLowerCase()
}

// Treat Windows agent shims like the launcher they wrap, including when reached via npm.
export function powerShellAgentArgv(argv: string[], launchers: ReviveConfig['agent_launchers'] = []): string[] {
  const normalized = argv.map(word => {
    const name = executableName(word)
    return isRecognizedAgentExecutable(name, launchers) || /^(?:node|npx|npm|pnpm|bun|bunx)$/.test(name)
      ? name : word
  })
  const launch = agentInvocation(normalized, launchers)
  return launch ? normalized.slice(0, launch.index + 1).concat(argv.slice(launch.index + 1)) : argv
}

export function validPowerShellArgv(argv: unknown): argv is string[] {
  if (!Array.isArray(argv) || !argv.length || argv.length > 256 ||
      !argv.every(a => typeof a === 'string' && !hasControlCharacters(a) && !/[\u0085\u2028\u2029]/.test(a))) return false
  const exe = argv[0]
  if (!/^[a-z0-9_+.-]+$/i.test(exe) && !(localFolder(exe) && !/[*?"<>|]/.test(exe))) return false
  return !/^(?:cmd|pwsh|powershell|powershell_ise|wsl|wslhost|sh|bash|zsh|fish|cscript|wscript|start|orca-revive)$/i.test(executableName(exe))
}

/** Shapes the launch only. The worker independently checks the effective policy and live pane. */
export function powerShellLaunch(pane: SavedPaneRecord, config: ReviveConfig): PowerShellLaunch | null {
  const { agent, argv, cwd, executable, command } = pane
  if (pane.wsl || pane.autoRestoreBlocked || !localFolder(cwd) || !localFolder(pane.worktreePath)) return null
  if (agent) {
    if (!isValidSessionId(agent.sessionId) || !normalizeAgentName(agent.agent) && !agent.launcherExecutable) return null
    const invocation = agentResumeInvocation(agent, config)
    if (agent.profileExplicit && !agent.launcherExecutable && !invocation.profile) return null
    if (invocation.profile && !localFolder(invocation.profile.value)) return null
    return validPowerShellArgv(invocation.argv) ? { cwd, ...invocation } : null
  }
  if (pane.isIdleShell || !validPowerShellArgv(argv) || argv[0] !== executable || !command ||
      command !== powerShellCommand(argv) || /[;&|$<>\x60]/.test(command) ||
      agentCommand(command, argv, config.agent_launchers) ||
      agentCommand(undefined, powerShellAgentArgv(argv, config.agent_launchers), config.agent_launchers)) return null
  return { cwd, argv }
}

// Only an explicitly selected, simple argv in the current directory. Never eval
// saved shell text or queue an agent, expansion, shell chain or acknowledged retry.
export function powerShellInput(pane: SavedPaneRecord, config: ReviveConfig, cwd: string): string {
  if (config.restore_commands !== true) throw new Error('CLI command replay is off. Review restore_commands in config.toml.')
  const { argv, executable, command } = pane
  if (capturePolicy(pane.worktreePath, pane.cwd, config.exclude_roots) !== 'allow') {
    throw new Error('Cannot prepare input for an excluded or unverified folder.')
  }
  // Use the filesystem's own spelling for Windows short paths and Unicode aliases.
  // Normalizing strings ourselves could match two different directories.
  if (!isAbsolute(pane.cwd) || realpathSync.native(cwd) !== realpathSync.native(pane.cwd)) {
    throw new Error('Change to the original directory before preparing PowerShell input.')
  }
  if (pane.wsl || pane.isIdleShell || pane.agent ||
      pane.autoRestoreBlocked || !executable || !argv?.length || !command || argv[0] !== executable ||
      hasControlCharacters(command) || /[;&|$<>\x60]/.test(command) ||
      JSON.stringify(argv) !== JSON.stringify(splitCommandLine(command)) ||
      !isProgramAllowed(executable, config) || isRecognizedAgentExecutable(executable, config.agent_launchers) ||
      agentCommand(command, argv, config.agent_launchers)) {
    throw new Error('Choose one allowed, simple non-agent program.')
  }
  return '& ' + argv.map(literal).join(' ')
}

// Session-only and opt-in. Loading the function neither edits a profile nor
// dispatches the input. Re-evaluate the selection at the keypress, then expire it.
export function powerShellInit(node: string, cli: string): string {
  return `if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 is required.' }
function Set-ReviveInput {
  param([Parameter(Mandatory)][string]$Snapshot, [Parameter(Mandatory)][string]$Pane)
  Import-Module PSReadLine -ErrorAction Stop
  $binding = Get-PSReadLineKeyHandler -Chord 'Ctrl+x,Ctrl+r'
  if ($binding -and $binding.Function -ne 'ReviveInput') { throw 'Ctrl+x,Ctrl+r is already assigned.' }
  $global:OrcaReviveSelection = @($Snapshot, $Pane)
  Set-PSReadLineKeyHandler -Chord 'Ctrl+x,Ctrl+r' -BriefDescription 'ReviveInput' -ScriptBlock {
    $line = ''; $cursor = 0
    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
    $selection = $global:OrcaReviveSelection
    $global:OrcaReviveSelection = $null
    if ($line.Length -ne 0 -or !$selection) { return }
    $text = & ${literal(node)} ${literal(cli)} pwsh-input --snapshot $selection[0] --pane $selection[1]
    if ($LASTEXITCODE -eq 0 -and $text -is [string] -and $text) {
      [Microsoft.PowerShell.PSConsoleReadLine]::Insert($text)
    }
  }
}
`
}
