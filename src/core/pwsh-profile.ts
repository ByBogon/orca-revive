import { literal } from './pwsh'

const START = '# >>> orca-revive >>>'
const END = '# <<< orca-revive <<<'
export const PWSH_MARKER = '# orca-revive-pwsh-v1'

export function editPowerShellProfile(source: string, block: string | null): string {
  if (/[\0\ufffd]/.test(source) || /#\s*SIG\s*#\s*Begin signature block/i.test(source)) {
    throw new Error('Revive cannot edit a signed or non-UTF-8 PowerShell profile.')
  }
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const next = block?.replace(/\r?\n/g, eol)
  const start = source.indexOf(START)
  const end = source.indexOf(END)
  if (start === -1 && end === -1) return next ? source + (source ? eol : '') + next + eol : source
  if (start < 0 || end <= start || start !== source.lastIndexOf(START) || end !== source.lastIndexOf(END) ||
      !source.slice(start, end).includes('# orca-revive-pwsh-') ||
      (start > 0 && source[start - 1] !== '\n') || !/^(?:\r?\n|$)/.test(source.slice(end + END.length))) {
    throw new Error('Review the existing Revive markers in your PowerShell profile before continuing.')
  }
  const before = source.slice(0, start)
  const after = source.slice(end + END.length)
  return next ? before + next + after : before.replace(/\r?\n$/, '') + after.replace(/^\r?\n/, '')
}

// PowerShell loads profiles before Orca wraps the existing PSConsoleHostReadLine.
// Keep the user's reader and return exactly one constant function call on startup.
// The saved program is invoked as an application/script with separate arguments.
export function powerShellProfile(cli: string): string {
  return String.raw`${START}
${PWSH_MARKER}
if ($IsWindows -and $PSVersionTable.PSVersion.Major -ge 7 -and $Host.Name -eq 'ConsoleHost' -and
    $env:ORCA_TERMINAL_HANDLE -and $env:ORCA_WORKTREE_ID -and $env:ORCA_PANE_KEY -and
    $env:ORCA_REVIVE_PWSH_OWNER -ne $env:ORCA_TERMINAL_HANDLE -and
    (Test-Path -LiteralPath ${literal(cli)} -PathType Leaf)) {
  if (!$function:PSConsoleHostReadLine) { Import-Module PSReadLine -ErrorAction SilentlyContinue }
  $reviveNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($reviveNode -and $function:PSConsoleHostReadLine) {
    $env:ORCA_REVIVE_PWSH_OWNER = $env:ORCA_TERMINAL_HANDLE
    $global:__OrcaRevive = @{
      Reader = $function:PSConsoleHostReadLine
      Node = $reviveNode.Source
      Cli = ${literal(cli)}
      First = $true
      Recorded = $false
      Plan = $null
    }
    if (!(Get-Command orca-revive -ErrorAction SilentlyContinue)) {
      function global:orca-revive { & $global:__OrcaRevive.Node $global:__OrcaRevive.Cli @args }
    }

    function global:Test-OrcaReviveEmpty {
      try {
        if ([Console]::IsInputRedirected -or [Console]::KeyAvailable -or $PWD.Provider.Name -ne 'FileSystem') { return $false }
        $line = ''; $point = 0
        [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$point)
        return !$line
      } catch { return $false }
    }

    function global:Get-OrcaReviveWords([string]$Line) {
      if (!$Line -or $Line -match '^\s|[\r\n]' -or $Line.Length -gt 8192) { return }
      $errors = $null; $tokens = $null
      $ast = [System.Management.Automation.Language.Parser]::ParseInput($Line, [ref]$tokens, [ref]$errors)
      if ($errors.Count -or $ast.EndBlock.Statements.Count -ne 1) { return }
      $pipeline = $ast.EndBlock.Statements[0]
      if ($pipeline -isnot [System.Management.Automation.Language.PipelineAst] -or
          $pipeline.Background -or $pipeline.PipelineElements.Count -ne 1) { return }
      $command = $pipeline.PipelineElements[0]
      if ($command -isnot [System.Management.Automation.Language.CommandAst] -or
          $command.Redirections.Count -or $command.InvocationOperator -eq 'Dot') { return }
      $words = [Collections.Generic.List[string]]::new()
      foreach ($part in $command.CommandElements) {
        if ($part -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
          $words.Add($part.Value)
        } elseif ($part -is [System.Management.Automation.Language.CommandParameterAst] -and !$part.Argument) {
          $words.Add($part.Extent.Text)
        } elseif ($part -is [System.Management.Automation.Language.ConstantExpressionAst]) {
          $words.Add($part.Extent.Text)
        } else { return }
      }
      if (!$words.Count -or $words[0] -eq 'orca-revive' -or $words.Contains('--%')) { return }
      if (!(Get-Command -Name ([WildcardPattern]::Escape($words[0])) -CommandType Application,ExternalScript -ErrorAction SilentlyContinue)) { return }
      return $words.ToArray()
    }

    function global:Write-OrcaReviveStart([string[]]$Words) {
      $state = $global:__OrcaRevive
      if (!$Words.Count -or $PWD.Provider.Name -ne 'FileSystem') { return }
      $json = ConvertTo-Json -InputObject $Words -Compress
      [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)) |
        & $state.Node $state.Cli hook-event --shell pwsh --phase start --cwd $PWD.ProviderPath 2>$null | Out-Null
      $state.Recorded = $LASTEXITCODE -eq 0
    }

    function global:Invoke-OrcaReviveOnce {
      $plan = $global:__OrcaRevive.Plan
      $global:__OrcaRevive.Plan = $null
      if (!$plan -or !(Test-OrcaReviveEmpty)) { return }
      $program = [string]$plan.argv[0]
      $rest = @($plan.argv | Select-Object -Skip 1)
      Set-Location -LiteralPath $plan.cwd -ErrorAction Stop
      $target = Get-Command -Name ([WildcardPattern]::Escape($program)) -CommandType Application,ExternalScript -ErrorAction Stop |
        Select-Object -First 1
      if ($target.Source -notmatch '[.](exe|com|ps1|cmd|bat)$') { throw 'Unsupported PowerShell launch target.' }
      if ($target.Source -match '[.](cmd|bat)$' -and ($rest | Where-Object { $_ -notmatch '^[\p{L}\p{N}._/+:=@,-]+$' })) {
        throw 'This batch file needs manual review.'
      }
      $profileInfo = $plan.PSObject.Properties['profile']
      if ($profileInfo) {
        $previous = [Environment]::GetEnvironmentVariable($plan.profile.key)
        [Environment]::SetEnvironmentVariable($plan.profile.key, $plan.profile.value)
      }
      try {
        Write-OrcaReviveStart $plan.argv
        & $target.Source @rest
      } finally {
        if ($profileInfo) { [Environment]::SetEnvironmentVariable($plan.profile.key, $previous) }
      }
    }

    function global:PSConsoleHostReadLine {
      $state = $global:__OrcaRevive
      $savedExit = Get-Variable -Name LASTEXITCODE -Scope Global -ValueOnly -ErrorAction Ignore
      try {
        if ($state.First) {
          $state.First = $false
          if (Test-OrcaReviveEmpty) {
            $reply = & $state.Node $state.Cli hook-rehydrate --shell pwsh --cwd $PWD.ProviderPath 2>$null
            if ($LASTEXITCODE -eq 0 -and $reply -is [string] -and $reply -and (Test-OrcaReviveEmpty)) {
              $state.Plan = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($reply)) | ConvertFrom-Json -ErrorAction Stop
              return ' Invoke-OrcaReviveOnce'
            }
          }
        } elseif ($state.Recorded) {
          $state.Recorded = $false
          & $state.Node $state.Cli hook-event --shell pwsh --phase end --cwd $PWD.ProviderPath --exit-code ([int]$savedExit) 2>$null | Out-Null
        }
      } catch { $state.Plan = $null } finally { $global:LASTEXITCODE = $savedExit }
      $line = & $state.Reader
      try {
        if ($line -is [string] -and $line) {
          $words = @(Get-OrcaReviveWords $line)
          if ($words.Count) { Write-OrcaReviveStart $words }
        }
      } catch {} finally { $global:LASTEXITCODE = $savedExit }
      return $line
    }
  }
  Remove-Variable reviveNode -ErrorAction SilentlyContinue
}
${END}`
}
