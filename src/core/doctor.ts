import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { localSupport } from './platform'
import { inspectHookStatus } from './hooks'
import { resolveOrcaBinary, resolveReviveBinary, type RevivePaths } from './paths'
import { inspectLatestSnapshot, isLockHeld, listNamedSpaces, listSnapshots, loadJournal, loadMigrationLedger } from './storage'
import { loadConfigFile } from './toml'
import { lastWslOutcome, outcomeLevel } from './wsl-outcome'
import { listWslDistros, type WslSetup } from './wsl-setup'
import type { DiagnosticCheck, DiagnosticReport, PlatformSupport, RecoveryReport, ReviveConfig, SupportSummary } from './types'

function checkStateDirectory(path: string): boolean {
  // Check the nearest existing parent on a fresh installation, without writing a probe.
  let dir = path
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  if (!statSync(dir).isDirectory()) throw new Error('Not a directory')
  accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK)
  return dir === path
}

function countRecords(path: string): number {
  return existsSync(path) ? readdirSync(path).filter((file) => file.endsWith('.json')).length : 0
}

// Doctor never starts a guest or reads guest profiles. The Setup card is
// responsible for the selected guest's interop and per-shell checks.
export function wslDiagnostics(paths: RevivePaths, distros: WslSetup['distros'] | null): DiagnosticCheck[] {
  const last = lastWslOutcome(paths)
  const checks: DiagnosticCheck[] = []
  if (distros?.length) {
    const running = distros.filter(d => d.running).length
    checks.push({ id: 'wsl', level: running ? 'ok' : 'warning',
      message: `WSL2 distributions running: ${running} of ${distros.length}.`,
      hint: running ? 'Check the guest connection and installed shells in Setup.' : 'Use Start and inspect in Setup to check a guest.' })
  } else {
    checks.push({ id: 'wsl', level: last ? 'warning' : 'ok',
      message: distros ? 'No supported WSL2 distribution found.' : 'Optional WSL2 support is unavailable.',
      hint: 'For guest recovery, check wsl.exe --list --verbose.' })
  }
  if (last) checks.push({ id: 'wsl-startup', level: outcomeLevel(last.code),
    message: `Last WSL2 startup (${new Date(last.at).toISOString()}): ${last.message}` })
  return checks
}

export async function runDiagnostics(paths: RevivePaths, options: {
  orcaBin?: string
  effective?: { config: ReviveConfig; error?: string }
} = {}): Promise<DiagnosticReport> {
  const checks: DiagnosticCheck[] = []
  const counts: DiagnosticReport['counts'] = { ok: 0, warning: 0, error: 0 }
  function add(id: string, level: DiagnosticCheck['level'], message: string, hint?: string) {
    checks.push({ id, level, message, ...(hint ? { hint } : {}) })
    counts[level]++
  }

  const version = process.version ?? ''
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number)
  if (major > 22 || (major === 22 && minor >= 15)) add('node', 'ok', 'Node.js ' + version)
  else add('node', 'error', 'Node.js version is unsupported or unavailable.', 'Use Node.js 22.15 or newer.')

  if (resolveOrcaBinary(options.orcaBin)) add('orca', 'ok', 'Orca CLI is executable. Connection was not tested.')
  else add('orca', 'error', 'Orca CLI was not found or is not executable.', 'Check PATH or pass --orca-bin with the executable path.')

  const support = localSupport()
  add('platform', support.installHook ? 'ok' : 'warning', support.reason,
    support.installHook ? undefined : 'Use list, diff, pin or preview on existing snapshots.')
  const bin = resolveReviveBinary()
  if (bin) add('cli', 'ok', 'orca-revive is available to shell hooks.')
  else add('cli', 'warning', 'orca-revive is not on the shell search path.', 'Use Install CLI & hook in Setup if you need shell integration.')

  const { shells } = inspectHookStatus(bin)
  const hooks = shells.map((s) => s.shell + ' ' + s.state).join(', ')
  if (!support.installHook) add('hooks', 'warning', support.reason)
  else if (shells.some((s) => s.state === 'unreadable' || s.state === 'update_needed') ||
      !shells.some((s) => s.state === 'installed')) {
    add('hooks', 'warning', hooks, support.powerShellStartup
      ? 'Use Setup for PowerShell 7 or select a WSL2 distribution and guest shell.'
      : 'Hooks are optional. Review orca-revive install --dry-run for your shell.')
  } else add('hooks', 'ok', hooks)
  if (process.platform === 'win32') {
    const distros = await listWslDistros().catch(() => null)
    for (const check of wslDiagnostics(paths, distros)) add(check.id, check.level, check.message, check.hint)
  }

  try {
    const loaded = options.effective ?? loadConfigFile(paths.configFile)
    if (options.effective?.error) throw new Error('Invalid configuration')
    const { config } = loaded
    const scope = options.effective ? 'Plugin' : 'CLI'
    const summary = scope + ' settings. Auto-save ' + (config.auto_save ? 'on' : 'off') +
      ', auto-restore ' + (config.auto_restore ? 'on' : 'off') +
      ', CLI command replay ' + (config.restore_commands ? 'on' : 'off') + ', ' + config.allowed_programs.length + ' allowed programs.'
    if (config.auto_restore && !config.allowed_programs.length) {
      add('config', 'warning', summary, 'No program can relaunch. Review allowed_programs before enabling automatic restoration.')
    } else add('config', 'ok', summary)
  } catch {
    add('config', 'error', 'config.toml is invalid or unreadable. Automatic actions are off.',
      'Check file access and the TOML values against config.example.toml.')
  }

  try {
    const exists = checkStateDirectory(paths.stateDir)
    for (const dir of [paths.snapshotsDir, paths.spacesDir, paths.panesDir]) {
      if (existsSync(dir)) checkStateDirectory(dir)
    }
    add('state', 'ok', exists ? 'State directory is readable and writable.' : 'No local state yet. Parent directory is writable.')
  } catch {
    add('state', 'error', 'State directory is inaccessible.', 'Review the state directory path and access permissions.')
  }

  const busy = isLockHeld(paths)
  if (busy) add('lock', 'warning', 'A Revive operation is running.', 'Wait for it to finish before making changes.')
  else if (existsSync(paths.lockFile)) add('lock', 'warning', 'Lock has no confirmed live owner.', 'Check for an active operation and rerun diagnostics.')
  else add('lock', 'ok', 'No operation lock.')

  try {
    const { pending, reportsWarning } = loadJournal(paths)
    if (pending) {
      add('journal', busy ? 'warning' : 'error', 'Recovery is pending for ' + pending.targets.length + ' target(s).',
        'Run orca-revive recovery inspect. Check the affected terminals before acknowledging.')
    } else if (reportsWarning) add('journal', 'warning', reportsWarning)
    else add('journal', 'ok', 'No pending recovery.')
  } catch {
    add('journal', 'error', 'Cannot read the recovery journal.', 'Preserve journal.json and review its contents before attempting recovery.')
  }

  try {
    const items = listSnapshots(paths)
    const latest = inspectLatestSnapshot(paths, items)
    const damaged = Math.max(0, countRecords(paths.snapshotsDir) - items.length)
    const pinned = items.filter(({ snapshot }) => snapshot.pinned).length
    const summary = items.length + ' valid snapshots, ' + pinned + ' pinned, ' + damaged + ' unreadable.'
    if (latest.warning) add('snapshots', 'error', summary, latest.warning)
    else if (damaged) add('snapshots', 'warning', summary, 'Preserve damaged files. Use orca-revive list to see valid snapshots.')
    else add('snapshots', 'ok', summary)
  } catch {
    add('snapshots', 'error', 'Unable to inspect snapshots.', 'Review access to the snapshots directory.')
  }

  try {
    const valid = listNamedSpaces(paths).length
    const invalid = Math.max(0, countRecords(paths.spacesDir) - valid)
    if (invalid) add('spaces', 'warning', invalid + ' unreadable named spaces.', 'Review the files in the spaces directory.')
    else add('spaces', 'ok', valid + ' named spaces.')
  } catch {
    add('spaces', 'error', 'Unable to inspect named spaces.', 'Review access to the spaces directory.')
  }
  try {
    const ledger = loadMigrationLedger(paths)
    add('clones', 'ok', Object.keys(ledger.entries).length + ' recorded copies.')
  } catch {
    add('clones', 'error', 'Unable to read the migration ledger.', 'Review migrated.json before copying any more tabs.')
  }
  return { checks, counts }
}

const sharedChecks = new Set([
  'node', 'orca', 'platform', 'cli', 'hooks', 'config', 'state', 'lock', 'journal', 'snapshots', 'spaces', 'clones',
  'wsl', 'wsl-startup'
])

// Explicit allowlist. A future field added to a local report must stay local by default.
export function buildSupportSummary(
  report: DiagnosticReport, support: PlatformSupport, version: string, latest?: RecoveryReport
): SupportSummary {
  const summary: SupportSummary = {
    version: /^\d+\.\d+\.\d+$/.test(version) ? version : 'unknown',
    os: process.platform === 'darwin' ? 'macOS' : process.platform === 'linux' ? 'Linux' :
      process.platform === 'win32' ? 'Windows' : 'other',
    nodeMajor: Number(process.version?.match(/^v?(\d+)/)?.[1] ?? 0),
    support: {
      offlineSnapshots: support.offlineSnapshots === true,
      inspectProcesses: support.inspectProcesses === true,
      installHook: support.installHook === true,
      ...(support.powerShellStartup ? { powerShellStartup: true } : {}),
      sendShellCommand: support.sendShellCommand === true
    },
    checks: report.checks.filter(c => sharedChecks.has(c.id) && ['ok', 'warning', 'error'].includes(c.level))
      .map(c => ({ id: c.id, level: c.level }))
  }
  if (latest) {
    const { verified, unverified, skipped, failed, notAttempted } = latest
    if ([verified, unverified, skipped, failed, notAttempted].every(value => Number.isSafeInteger(value) && value >= 0)) {
      summary.latest = { verified, unverified, skipped, failed, notAttempted }
    }
  }
  return summary
}

export function shareDiagnostics(paths: RevivePaths, report: DiagnosticReport, version: string): SupportSummary {
  let latest
  try { latest = loadJournal(paths).reports?.[0] } catch { /* The journal check already reports unreadable state. */ }
  return buildSupportSummary(report, localSupport(), version, latest)
}
