import { capturePolicy } from './exclusions'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { agentCommand, hasControlCharacters, isProgramAllowed, isRecognizedAgentExecutable, splitCommandLine } from './agents'
import type { ReviveConfig, SavedPaneRecord } from './types'

function literal(value: string): string {
  // PowerShell also treats typographic apostrophes as quote characters.
  if (hasControlCharacters(value) || /[\u2018-\u201b\u0085\u2028\u2029]/.test(value)) throw new Error('Unsupported PowerShell argument.')
  return "'" + value.replaceAll("'", "''") + "'"
}

// Only an explicitly selected, simple argv in the current directory. Never eval
// saved shell text or queue an agent, expansion, shell chain or acknowledged retry.
export function powerShellInput(pane: SavedPaneRecord, config: ReviveConfig, cwd: string): string {
  const { argv, executable, command } = pane
  if (capturePolicy(pane.worktreePath, pane.cwd, config.exclude_roots) !== 'allow') {
    throw new Error('Cannot prepare input for an excluded or unverified folder.')
  }
  // Use the filesystem's own spelling for Windows short paths and Unicode aliases.
  // Normalizing strings ourselves could match two different directories.
  if (!isAbsolute(pane.cwd) || realpathSync.native(cwd) !== realpathSync.native(pane.cwd)) {
    throw new Error('Change to the original directory before preparing PowerShell input.')
  }
  if (pane.isIdleShell || pane.agent ||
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
