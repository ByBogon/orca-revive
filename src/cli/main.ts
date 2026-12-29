import { supportedShell } from '../core/platform'
import { fileURLToPath } from 'node:url'
import { resolveDaemonGenerationId, resolvePaths, resolveReviveBinary } from '../core/paths'
import {
  inspectSnapshotDeletion,
  inspectProtection,
  listNamedSpaces,
  loadNamedSpace,
  listSnapshots,
  loadJournal,
  loadPaneHookRecords,
  latestId,
  loadSnapshotBySelector,
  RecoveryPendingError
} from '../core/storage'
import type { MigrationReport, PanePreviewRow, RestoreMode, ReviveSnapshot, ReviveStatusResult, SupportedShell } from '../core/types'

const VERSION = '0.6.1'

type ParsedArgs = {
  positionals: string[]
  flags: Map<string, string | boolean | string[]>
}

const VALUE_FLAGS = new Set([
  '--config-dir',
  '--state-dir',
  '--orca-bin',
  '--snapshot',
  '--file',
  '--worktree',
  '--from',
  '--to',
  '--new-worktree',
  '--only',
  '--pane',
  '--shell',
  '--wsl',
  '--wsl-user-data',
  '--phase',
  '--command',
  '--cwd',
  '--exit-code',
  '--runtime-id',
  '--handle',
  '--pty-id',
  '--pane-key'
])

const GLOBAL_FLAGS = ['--config-dir', '--state-dir', '--orca-bin', '--json', '--help', '--version']
const RESTORE_FLAGS = ['--snapshot', '--file', '--worktree', '--pane', '--rehydrate', '--recreate']
const HOOK_FLAGS = ['--handle', '--cwd', '--runtime-id', '--pty-id', '--pane-key']
const INSTALL_FLAGS = ['--shell', '--wsl', '--dry-run', '--yes']
const CLONE_FLAGS = ['--from', '--to', '--new-worktree', '--only', '--pane', '--dry-run', '--yes']
const OPEN_FLAGS = ['--worktree', '--new-worktree', '--dry-run', '--no-focus', '--yes']

// Validate the complete invocation before reading the host or acquiring a mutation lock.
const COMMANDS = new Map<string, [number, string[], number?]>([
  ['doctor', [0, ['--share']]], ['status', [0, ['--snapshot']]], ['list', [0, []]], ['save', [0, []]], ['autosave', [0, ['--force']]],
  ['preview', [0, RESTORE_FLAGS]], ['restore', [0, [...RESTORE_FLAGS, '--yes', '--dry-run']]],
  ['diff', [0, [], 2]], ['snapshot diff', [0, [], 2]],
  ['snapshot release', [1, ['--yes']]],
  ['pin', [1, []]], ['unpin', [1, []]], ['snapshot pin', [1, []]], ['snapshot unpin', [1, []]],
  ['delete', [1, ['--dry-run']]], ['snapshot delete', [1, ['--dry-run']]],
  ['space list', [0, []]], ['space save', [1, ['--worktree']]], ['space preview', [1, []]],
  ['space open', [1, OPEN_FLAGS]], ['space restore', [1, OPEN_FLAGS]], ['space delete', [1, ['--dry-run']]],
  ['clone', [0, CLONE_FLAGS]], ['migrate', [0, CLONE_FLAGS]],
  ['recovery history', [0, []]], ['recovery recheck', [0, ['--snapshot', '--pane']]],
  ['recovery', [0, []]], ['recovery inspect', [0, []]], ['recovery acknowledge', [1, []]],
  ['install', [0, INSTALL_FLAGS]], ['uninstall', [0, INSTALL_FLAGS]], ['init', [1, []]], ['pwsh-input', [0, ['--snapshot', '--pane']]],
  ['wsl-hook', [0, ['--phase', '--wsl-user-data']]],
  ['hook-event', [0, [...HOOK_FLAGS, '--phase', '--command', '--exit-code', '--shell']]], ['hook-rehydrate', [0, [...HOOK_FLAGS, '--shell']]]
])

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: ParsedArgs['flags'] = new Map()
  const short = new Map([['-h', '--help'], ['-v', '--version'], ['-y', '--yes']])
  for (let i = 0; i < argv.length; i += 1) {
    const token = short.get(argv[i]) ?? argv[i]
    if (token === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (!token.startsWith('-')) {
      positionals.push(token)
      continue
    }
    const eq = token.indexOf('=')
    const key = eq < 0 ? token : token.slice(0, eq)
    const repeat = key === '--pane' || key === '--only'
    if (!repeat && flags.has(key)) throw new Error('Repeated option ' + key)
    if (!VALUE_FLAGS.has(key)) {
      if (eq >= 0) throw new Error('Unexpected value for option ' + key)
      flags.set(key, true)
      continue
    }
    const value = eq < 0 ? argv[++i] : token.slice(eq + 1)
    if (value === undefined || (eq < 0 && value.startsWith('-') && key !== '--command' && key !== '--exit-code') ||
        (!value.trim() && !['--pty-id', '--pane-key', '--command'].includes(key))) {
      throw new Error('Missing value for option ' + key)
    }
    if (repeat) flags.set(key, [...getList(flags, key), value])
    else flags.set(key, value)
  }
  const [command, sub] = positionals
  const nested = command === 'space' || command === 'snapshot' || (command === 'recovery' && sub !== undefined)
  const name = nested ? command + ' ' + (sub ?? '') : command
  const spec = COMMANDS.get(name)
  for (const flag of flags.keys()) {
    if (!GLOBAL_FLAGS.includes(flag) && !spec?.[1].includes(flag)) throw new Error('Unknown or unsupported option ' + flag)
  }
  if (command !== undefined && !flags.has('--help') && !flags.has('--version')) {
    if (!spec) throw new Error('Unknown command ' + name + '. Run --help for usage.')
    const args = positionals.slice(nested ? 2 : 1)
    if (args.length < spec[0] || args.some((arg) => !arg.trim())) throw new Error('Missing argument for ' + name)
    if (args.length > (spec[2] ?? spec[0])) throw new Error('Unexpected argument for ' + name)
    for (const [a, b] of [
      ['--rehydrate', '--recreate'], ['--snapshot', '--file'],
      ['--new-worktree', '--worktree'], ['--new-worktree', '--to']
    ]) {
      if (flags.has(a) && flags.has(b)) throw new Error('Choose only one of ' + a + ' and ' + b)
    }
  }
  return { positionals, flags }
}

function getString(flags: ParsedArgs['flags'], key: string): string | undefined {
  const val = flags.get(key)
  return typeof val === 'string' ? val : undefined
}

function getBool(flags: ParsedArgs['flags'], key: string): boolean {
  return flags.get(key) === true
}

function getList(flags: ParsedArgs['flags'], key: string): string[] {
  const val = flags.get(key)
  if (Array.isArray(val)) return val
  if (typeof val === 'string') return [val]
  return []
}

function selectedPaneKeys(snapshot: ReviveSnapshot, flags: ParsedArgs['flags']): string[] | undefined {
  if (!flags.has('--pane')) return undefined
  const panes = snapshot.workspaces.flatMap((ws) => ws.panes.map((pane) => ({
    handle: pane.handle, key: `${ws.worktreeId}::${pane.handle}`
  })))
  return getList(flags, '--pane').map((value) => {
    const matches = panes.filter((pane) => pane.handle === value || pane.key === value)
    if (matches.length !== 1) throw new Error(`Expected one saved pane matching "${value}". Check the preview.`)
    return matches[0].key
  })
}

function printPreview(rows: PanePreviewRow[]): void {
  for (const row of rows) {
    process.stdout.write(`  - ${row.handle} [${row.program}] ${row.cwd} -> ${row.recoveryState ?? row.decision} (${row.reason})${row.focusHandle ? ' [' + row.focusHandle + ']' : ''}${row.autoRestoreBlocked ? ' [manual retry only]' : ''}\n`)
    if (row.command && ['will_relaunch', 'will_resume_agent', 'pane_missing'].includes(row.decision)) {
      process.stdout.write(`    ${row.command}\n`)
    }
  }
}

function printCopyDetails(report: MigrationReport): void {
  for (const note of [...report.rows.flatMap((row) => row.notes), ...report.warnings]) {
    process.stdout.write(`  - ${note}\n`)
  }
  if (report.createdTerminals) process.stdout.write(`Created ${report.createdTerminals.length} terminal(s).\n`)
}

function formatHelp(): string {
  return `orca-revive v${VERSION} — Session, program, and AI agent revival for Orca

Usage:
  orca-revive <command> [options]

Global Options:
  --config-dir <abs-path>   Override config directory (default: ~/.config/orca-revive)
  --state-dir <abs-path>    Override state directory (default: ~/.local/state/orca-revive)
  --orca-bin <path>         Override orca CLI executable path
  --json                    Emit machine-readable JSON output
  -h, --help                Show this help text
  -v, --version             Show version

Commands:
  doctor [--share]                        Check local setup or show a shareable summary
  status [--snapshot <id>]                Show next-start estimates, recovery and hook status
  save                                    Capture a manual snapshot now
  autosave [--force]                      Capture an automatic snapshot (respects debounce_ms)
  preview [--snapshot <id|file>] [--worktree <sel>] [--pane <handle>...] [--rehydrate | --recreate]
                                          Preview restore decisions without mutating terminals
  restore [--snapshot <id|file>] [--rehydrate | --recreate] [--worktree <sel>] [--pane <handle>...] [--dry-run] [--yes]
                                          Relaunch idle panes and/or rebuild missing tabs/panes
                                          Non-agent commands require restore_commands = true and an allowlist entry.
  list                                    List retained snapshots
  diff [from-id] [to-id]                  Compare the last two snapshots or specific retained IDs
  pin|unpin <snapshot-id>                 Keep a snapshot outside normal retention
  snapshot release <snapshot-id> --yes    Release automatic protection without deleting a file
  delete <snapshot-id> [--dry-run]        Delete a retained snapshot by ID (alias: snapshot delete)

  space save <name> [--worktree <sel>]    Save a workspace layout & commands as a named space
  space preview <name>                    Preview opening a named space
  space open <name> [--worktree <sel> | --new-worktree <name>] [--dry-run] [--no-focus] [--yes]
                                          Open a copy of a named space
  space list                              List saved named spaces
  space delete <name> [--dry-run]         Delete a saved named space

  clone|migrate [--from <sel>] [--to <sel> | --new-worktree <name>] [--only <id>...] [--pane <handle>...] [--dry-run] [--yes]
                                          Copy tabs, splits, folders, commands & agents to another worktree

  recovery inspect                        Inspect pending recovery evidence
  recovery history                        Review up to 20 recent recovery summaries
  recovery recheck --snapshot <id> --pane <handle>   Check one launch without sending anything
  recovery acknowledge <generation>       Acknowledge an interrupted recovery without retrying

  install [--shell zsh|bash|fish|pwsh] [--dry-run] [--yes]
  install --wsl <distro> --shell bash|zsh|fish [--dry-run] [--yes]
  uninstall --wsl <distro> --shell bash|zsh|fish [--dry-run] [--yes]
                                          Install shell hooks into rc files
  uninstall [--shell zsh|bash|fish|pwsh] [--dry-run] [--yes]
                                          Remove shell hooks from rc files
  init <zsh|bash|fish>                    Print shell hook integration code
  init pwsh                               Print the opt-in PowerShell 7 input helper
  pwsh-input --snapshot <id> --pane <handle>   Format one reviewed program for the current directory
  hook-event --phase <start|end> [...]    Internal shell hook recorder
  hook-rehydrate [--cwd <dir>]            Internal shell startup relaunch lookup
`
}

async function confirmPrompt(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question(`${question} [y/N] `)
    return /^y(es)?$/i.test(answer.trim())
  } finally {
    rl.close()
  }
}

function parseShells(shellFlag: string | undefined): SupportedShell[] {
  if (process.platform === 'win32') {
    if (shellFlag !== 'pwsh') throw new Error('On Windows select --shell pwsh explicitly for PowerShell 7.')
    return ['pwsh']
  }
  if (!shellFlag) {
    const shell = supportedShell(process.env.SHELL)
    if (!shell) throw new Error('Unknown shell. Select --shell zsh, bash or fish on macOS or Linux.')
    return [shell]
  }
  const items = shellFlag.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  for (const item of items) {
    if (item !== 'zsh' && item !== 'bash' && item !== 'fish') {
      throw new Error(`Unsupported shell "${item}". Use zsh, bash, or fish.`)
    }
  }
  return items as SupportedShell[]
}

function collectSelectorEnvHints(): Record<string, string> {
  const keys = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR', 'MIMOCODE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']
  const hints: Record<string, string> = {}
  for (const key of keys) {
    const val = process.env[key]
    if (val) hints[key] = val
  }
  return hints
}

function emitJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
}

function printStatusHuman(status: ReviveStatusResult): void {
  if (status.lockBusy) {
    process.stdout.write('Another orca-revive operation is running.\n')
    return
  }
  if (status.config.error) process.stdout.write('Warning: ' + status.config.error + '\n')
  if (status.snapshotWarning) process.stdout.write('Warning: ' + status.snapshotWarning + '\n')
  if (status.latest) {
    process.stdout.write(
      `${status.readiness?.scope === 'selected' ? 'Selected' : status.snapshotWarning ? 'Last valid' : 'Latest'} snapshot: ${status.latest.id}${status.latest.pinned ? ' [pinned]' : ''} (${status.latest.createdAt}) — ` +
        `${status.latest.summary.commandPaneCount} of ${status.latest.summary.paneCount} panes with a command ` +
        `(${status.latest.summary.agentPaneCount} agent)\n`
    )
  } else {
    process.stdout.write('No snapshot yet. Run `orca-revive save` or enable auto_save.\n')
  }
  if (status.config.excludedRootCount) {
    process.stdout.write(`Capture exclusions  ${status.config.excludedRootCount} roots · ${status.config.excludedPaneCount} excluded · ${status.config.unknownPaneCount} unknown\n`)
  }
  if (status.protection) {
    const p = status.protection
    process.stdout.write(`Protected snapshot ${p.protectedId} (${p.protectionReason}). ${p.warning ?? 'Compare or pin it before releasing.'}\n`)
  }
  if (status.readiness) {
    const { candidate, manual, managed, blocked } = status.readiness.counts
    const label = status.readiness.scope === 'selected' ? 'Selected snapshot (automatic target unchanged)' : 'Next start'
    process.stdout.write(`${label}  ${candidate} candidates · ${manual} manual · ${managed} Orca managed · ${blocked} blocked\n`)
    for (const row of status.readiness.rows) {
      if (row.state === 'manual' || row.state === 'blocked') process.stdout.write(`  - ${row.key} [${row.reasonCode}] ${row.nextAction}\n`)
    }
  }
  if (status.recovery.error) process.stdout.write('Warning: ' + status.recovery.error + '\n')
  if (status.recovery.pending) {
    process.stdout.write(
      `RECOVERY PENDING: generation ${status.recovery.pending.generation} (${status.recovery.pending.state})\n` +
        `  Acknowledge with: orca-revive recovery acknowledge ${status.recovery.pending.generation}\n`
    )
  }
  if (status.panes.length > 0) {
    process.stdout.write('\nRestore preview\n')
    for (const row of status.panes) {
      process.stdout.write(`  - ${row.handle} [${row.program}] ${row.cwd} -> ${row.recoveryState ?? row.decision} (${row.reason})${row.focusHandle ? ' [' + row.focusHandle + ']' : ''}${row.autoRestoreBlocked ? ' [manual retry only]' : ''}\n`)
    }
  }
  process.stdout.write(
    `\nConfig: ${status.config.path} (${status.config.exists ? 'present' : 'defaults'})\n` +
      `  auto_save=${status.config.auto_save} auto_restore=${status.config.auto_restore} ` +
      `restore_commands=${status.config.restore_commands} ` +
      `resume_agents=${status.config.resume_agents} agent_restore_mode=${status.config.agent_restore_mode} retention=${status.config.retention}\n` +
      `  allowed_programs=${status.config.allowed_programs.length > 0 ? status.config.allowed_programs.join(', ') : 'none'}\n`
  )
  process.stdout.write('\nShell hooks:\n')
  if (status.install.support) process.stdout.write('  ' + status.install.support.reason + '\n')
  for (const s of status.install.shells) {
    process.stdout.write(`  - ${s.shell}: ${s.state} (${s.rcPath})\n`)
  }
}

export async function runCli(argv: string[]): Promise<number> {
  let parsed: ParsedArgs
  let paths
  try {
    parsed = parseArgs(argv)
    paths = resolvePaths({
      configDir: getString(parsed.flags, '--config-dir'),
      stateDir: getString(parsed.flags, '--state-dir')
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (argv.includes('--json')) emitJson({ error: { code: 'invalid_params', message } })
    else process.stderr.write(`orca-revive: ${message}\n`)
    return 1
  }

  const { positionals, flags } = parsed
  const asJson = getBool(flags, '--json')
  if (getBool(flags, '--version')) {
    process.stdout.write(`${VERSION}\n`)
    return 0
  }
  if (getBool(flags, '--help') || positionals.length === 0) {
    process.stdout.write(formatHelp())
    return 0
  }

  const explicitOrcaBin = getString(flags, '--orca-bin')
  const cmd = positionals[0]
  const sub = positionals[1]

  try {
    if (cmd === 'doctor') {
      const { runDiagnostics, shareDiagnostics } = await import('../core/doctor')
      const result = await runDiagnostics(paths, { orcaBin: explicitOrcaBin })
      if (getBool(flags, '--share')) {
        const summary = shareDiagnostics(paths, result, VERSION)
        if (asJson) emitJson({ result: summary })
        else process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
      } else if (asJson) emitJson({ result })
      else {
        for (const check of result.checks) {
          process.stdout.write(`[${check.level}] ${check.id} — ${check.message}\n`)
          if (check.hint) process.stdout.write(`  ${check.hint}\n`)
        }
        const { ok, warning, error } = result.counts
        process.stdout.write(`${ok} OK, ${warning} warning(s), ${error} error(s).\n`)
      }
      return result.counts.error ? 1 : 0
    }

    if (cmd === 'wsl-hook') {
      const { wslHookEvent } = await import('../core/wsl-hook-event')
      return await wslHookEvent(paths, getString(flags, '--phase') ?? '', getString(flags, '--wsl-user-data') ?? '', explicitOrcaBin)
    }
    if ((cmd === 'install' || cmd === 'uninstall') && flags.has('--wsl')) {
      const { planWslHook } = await import('../core/wsl-hooks')
      const dryRun = getBool(flags, '--dry-run')
      const plan = await planWslHook(paths, getString(flags, '--wsl') ?? '', getString(flags, '--shell') ?? '', cmd)
      const { change } = plan
      const description = `${change.action} WSL2 hook in ${change.distro} ${change.rcPath}`
      if (!dryRun && change.action !== 'unchanged') {
        if (!getBool(flags, '--yes') && !await confirmPrompt(`Proceed to ${description}?`)) return 1
        await plan.apply()
      }
      if (asJson) emitJson({ result: { dryRun, changes: [change] } })
      else process.stdout.write(`${dryRun ? 'Preview: ' : ''}${description}\n`)
      return 0
    }
    if (cmd === 'pwsh-input') {
      const id = getString(flags, '--snapshot')
      if (!id || getList(flags, '--pane').length !== 1) throw new Error('Specify one --snapshot ID and one --pane.')
      const { retainedSnapshot, acknowledgedPaneKeys } = await import('../core/storage')
      const { loadConfigFile } = await import('../core/toml')
      const { powerShellInput } = await import('../core/pwsh')
      const journal = loadJournal(paths)
      if (journal.pending) throw new Error('Recovery pending. Inspect it first.')
      const snapshot = retainedSnapshot(paths, id)
      if (!snapshot) throw new Error('No matching snapshot.')
      const [key] = selectedPaneKeys(snapshot, flags)!
      const ws = snapshot.workspaces.find(w => w.panes.some(p => w.worktreeId + '::' + p.handle === key))!
      if (ws.hostId !== 'local' || acknowledgedPaneKeys(journal, id).has(key)) {
        throw new Error('Only local panes without interrupted recovery can be queued.')
      }
      const pane = ws.panes.find(p => ws.worktreeId + '::' + p.handle === key)!
      const input = powerShellInput(pane, loadConfigFile(paths.configFile).config, process.cwd())
      if (asJson) emitJson({ result: { input } })
      else process.stdout.write(input + '\n')
      return 0
    }

    if (cmd === 'init' && sub === 'pwsh') {
      const { powerShellInit } = await import('../core/pwsh')
      process.stdout.write(powerShellInit(process.execPath, fileURLToPath(new URL('../../bin/orca-revive.mjs', import.meta.url))))
      return 0
    }

    if (cmd === 'init') {
      const shell = sub as SupportedShell | undefined
      if (shell !== 'zsh' && shell !== 'bash' && shell !== 'fish') {
        throw new Error('Usage: orca-revive init <zsh|bash|fish>')
      }
      const { generateShellInit } = await import('../core/hooks')
      const scriptPath = fileURLToPath(new URL('../../bin/orca-revive.mjs', import.meta.url))
      const binPath = resolveReviveBinary(process.env, undefined, scriptPath) ?? 'orca-revive'
      process.stdout.write(generateShellInit(shell, binPath))
      return 0
    }

    if (cmd === 'hook-event') {
      const sourceShell = getString(flags, '--shell')
      if (sourceShell && (sourceShell !== 'pwsh' || process.platform !== 'win32')) return 0
      const handle = getString(flags, '--handle') ?? process.env.ORCA_TERMINAL_HANDLE
      if (!handle) return 0
      const phaseRaw = getString(flags, '--phase')
      const phase = phaseRaw === 'start' ? 'start' : phaseRaw === 'end' ? 'end' : null
      if (!phase) throw new Error('hook-event requires --phase start|end')
      const exitRaw = getString(flags, '--exit-code')
      const exitCode = exitRaw !== undefined ? Number(exitRaw) : null
      const normalizedExit = Number.isFinite(exitCode) ? exitCode : null
      const hints = collectSelectorEnvHints()
      const runtimeId = getString(flags, '--runtime-id') ?? resolveDaemonGenerationId()
      const { handleHookEvent, createOrcaCliClient } = await import('../core/engine')
      const { loadConfigFile } = await import('../core/toml')
      const { config } = loadConfigFile(paths.configFile)
      let words: string[] | undefined
      if (sourceShell === 'pwsh' && phase === 'start') {
        const { readFileSync } = await import('node:fs')
        const { validPowerShellArgv } = await import('../core/pwsh')
        const encoded = readFileSync(0, 'utf8').trim()
        if (encoded.length > 65536) return 0
        const value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
        if (!validPowerShellArgv(value)) return 0
        words = value
      }
      let worktreePath
      if (config.exclude_roots.length) {
        try {
          const runtime = await createOrcaCliClient(explicitOrcaBin, config.exclude_roots).readRuntimeState()
          const term = runtime.terminals.find(t => t.handle === handle &&
            (!process.env.ORCA_WORKTREE_ID || t.worktreeId === process.env.ORCA_WORKTREE_ID ||
              t.rawWorktreeId === process.env.ORCA_WORKTREE_ID))
          const ws = runtime.workspaces.find(w => w.id === term?.worktreeId)
          if (!term || !ws || ws.hostId !== 'local' || ws.path !== term.worktreePath) return 0
          worktreePath = ws.path
        } catch { return 0 }
      }
      handleHookEvent({
        ...(sourceShell === 'pwsh' ? { shell: 'pwsh' as const, argv: words } : {}),
        worktreePath, excludeRoots: config.exclude_roots,
        paths,
        handle,
        paneKey: getString(flags, '--pane-key') || process.env.ORCA_PANE_KEY,
        ptyId: getString(flags, '--pty-id') || process.env.ORCA_PTY_ID,
        worktreeId: process.env.ORCA_WORKTREE_ID,
        cwd: getString(flags, '--cwd') ?? process.cwd(),
        phase,
        command: getString(flags, '--command'),
        launchers: phase === 'start' ? config.agent_launchers : undefined,
        ...(Object.keys(hints).length > 0 ? { envHints: hints } : {}),
        exitCode: normalizedExit,
        runtimeId
      })
      return 0
    }

    if (cmd === 'hook-rehydrate') {
      const handle = getString(flags, '--handle') ?? process.env.ORCA_TERMINAL_HANDLE
      if (!handle) return 0
      if (getString(flags, '--shell') === 'pwsh') {
        const { ORCA_WORKTREE_ID: worktreeId, ORCA_PANE_KEY: paneKey, ORCA_PTY_ID: ptyId } = process.env
        if (process.platform !== 'win32' || !worktreeId || !paneKey || handle !== process.env.ORCA_TERMINAL_HANDLE ||
            process.env.ORCA_REVIVE_PWSH_OWNER !== handle) return 0
        const { requestPowerShellStartup } = await import('../core/pwsh-handoff')
        const launch = await requestPowerShellStartup(paths, {
          handle, worktreeId, paneKey, ptyId, bootId: resolveDaemonGenerationId(), cwd: process.cwd()
        })
        if (launch) process.stdout.write(Buffer.from(JSON.stringify(launch)).toString('base64') + '\n')
        return 0
      }
      const { loadConfigFile } = await import('../core/toml')
      const { config } = loadConfigFile(paths.configFile)
      if (!config.auto_restore) return 0
      const ptyId = getString(flags, '--pty-id') || process.env.ORCA_PTY_ID
      const runtimeId = getString(flags, '--runtime-id') ?? resolveDaemonGenerationId()
      const { handleHookRehydrate, createOrcaCliClient } = await import('../core/engine')
      // A hook that cannot prove its current workspace must leave the claim to the worker.
      let runtime
      try {
        runtime = await createOrcaCliClient(explicitOrcaBin, config.exclude_roots).readRuntimeState()
      } catch { return 0 }
      const shell = getString(flags, '--shell') ?? process.env.SHELL?.split('/').pop()
      const relaunch = handleHookRehydrate({
        runtime, shell,
        queued: shell === 'zsh' || shell === 'fish',
        paths,
        config,
        handle,
        ptyId,
        paneKey: getString(flags, '--pane-key') || process.env.ORCA_PANE_KEY,
        worktreeId: process.env.ORCA_WORKTREE_ID,
        runtimeId,
        cwd: getString(flags, '--cwd') ?? process.cwd()
      })
      if (relaunch) {
        process.stdout.write(`${relaunch}\n`)
      }
      return 0
    }

    if (cmd === 'install') {
      const { installHooks } = await import('../core/hooks')
      const shells = parseShells(getString(flags, '--shell'))
      const dryRun = getBool(flags, '--dry-run')
      const yes = getBool(flags, '--yes')
      const scriptPath = fileURLToPath(new URL('../../bin/orca-revive.mjs', import.meta.url))
      const binPath = shells.includes('pwsh') ? scriptPath : resolveReviveBinary(process.env, undefined, scriptPath)
      const plan = installHooks({ shells, binPath, dryRun: true })
      if (!dryRun && !yes) {
        const changes = plan.filter((p) => p.action !== 'unchanged')
        if (changes.length > 0) {
          for (const item of changes) {
            process.stdout.write(`Will ${item.action} hook in ${item.rcPath}\n`)
          }
          const ok = await confirmPrompt('Proceed with modifying shell rc file(s)?')
          if (!ok) {
            process.stdout.write('Aborted.\n')
            return 1
          }
        }
      }
      const results = dryRun ? plan : installHooks({ shells, binPath, dryRun: false })
      if (asJson) {
        emitJson({ result: { dryRun, changes: results } })
      } else {
        for (const item of results) {
          process.stdout.write(`${item.shell}: ${item.action} (${item.rcPath})\n`)
        }
      }
      return 0
    }

    if (cmd === 'uninstall') {
      const { uninstallHooks } = await import('../core/hooks')
      const shells = parseShells(getString(flags, '--shell'))
      const dryRun = getBool(flags, '--dry-run')
      const yes = getBool(flags, '--yes')
      const plan = uninstallHooks({ shells, dryRun: true })
      if (!dryRun && !yes) {
        const toRemove = plan.filter((p) => p.removed)
        if (toRemove.length > 0) {
          for (const item of toRemove) {
            process.stdout.write(`Will remove hook from ${item.rcPath}\n`)
          }
          const ok = await confirmPrompt('Proceed with removing shell hook block(s)?')
          if (!ok) {
            process.stdout.write('Aborted.\n')
            return 1
          }
        }
      }
      const results = dryRun ? plan : uninstallHooks({ shells, dryRun: false })
      if (asJson) {
        emitJson({ result: { dryRun, changes: results } })
      } else {
        for (const item of results) {
          process.stdout.write(`${item.shell}: ${item.removed ? 'removed' : 'not present'} (${item.rcPath})\n`)
        }
      }
      return 0
    }

    if (cmd === 'list') {
      const protectedId = inspectProtection(paths)?.protectedId
      const items = listSnapshots(paths).map(({ filePath, snapshot }) => ({
        id: snapshot.id,
        pinned: Boolean(snapshot.pinned),
        ...(snapshot.id === protectedId ? { protected: true } : {}),
        filePath,
        createdAt: snapshot.createdAt,
        trigger: snapshot.trigger,
        summary: snapshot.summary
      }))
      if (asJson) {
        emitJson({ result: { snapshots: items } })
      } else if (items.length === 0) {
        process.stdout.write('No snapshots saved yet.\n')
      } else {
        for (const item of items) {
          process.stdout.write(
            `${item.id}\t${item.createdAt}\t${item.trigger}\t${item.summary.commandPaneCount}/${item.summary.paneCount} cmd${item.pinned ? ' [pinned]' : item.protected ? ' [protected]' : ''}\n`
          )
        }
      }
      return 0
    }

    if (cmd === 'diff' || (cmd === 'snapshot' && sub === 'diff')) {
      const { compareRetained } = await import('../core/compare')
      const [fromId, toId] = positionals.slice(cmd === 'diff' ? 1 : 2)
      const result = compareRetained(paths, fromId, toId)
      if (asJson) emitJson({ result })
      else {
        const { added, removed, changed, unchanged } = result.counts
        process.stdout.write(`${result.fromId} → ${result.toId}\n`)
        process.stdout.write(`Panes: ${added} added, ${removed} removed, ${changed} changed, ${unchanged} unchanged.\n`)
        for (const warning of result.warnings) process.stdout.write(`Warning: ${warning}\n`)
        for (const row of [...result.workspaces, ...result.panes]) {
          const target = 'handle' in row ? `${row.workspaceName} / ${row.handle}` : `workspace ${row.workspaceName}`
          const fields = row.fields.length ? ' (' + row.fields.join(', ') + ')' : ''
          process.stdout.write(`  ${target} — ${row.change}${fields}\n`)
        }
      }
      return 0
    }

    if (cmd === 'snapshot' && sub === 'release') {
      if (!getBool(flags, '--yes')) throw new Error('Confirm release with --yes. Retention applies on the next save.')
      const { performReleaseProtection } = await import('../core/engine')
      const result = performReleaseProtection(paths, positionals[2])
      if (asJson) emitJson({ result })
      else process.stdout.write(`Released protection for ${result.released}. Retention applies on the next save.\n`)
      return 0
    }

    if (cmd === 'pin' || cmd === 'unpin' || (cmd === 'snapshot' && (sub === 'pin' || sub === 'unpin'))) {
      const pinned = cmd === 'pin' || (cmd === 'snapshot' && sub === 'pin')
      const { performPinSnapshot } = await import('../core/engine')
      const result = performPinSnapshot(paths, cmd === 'snapshot' ? positionals[2] : sub, pinned)
      if (asJson) emitJson({ result })
      else process.stdout.write(`${pinned ? 'Pinned' : 'Unpinned'} snapshot ${result.snapshotId}.\n`)
      return 0
    }

    if (cmd === 'delete' || (cmd === 'snapshot' && sub === 'delete')) {
      const targetId = cmd === 'delete' ? sub : positionals[2]
      if (!targetId) throw new Error('Usage: orca-revive delete <snapshot-id>')
      if (getBool(flags, '--dry-run')) {
        const preview = inspectSnapshotDeletion(paths, targetId)
        if (asJson) emitJson({ result: preview })
        else if (preview.protected) process.stdout.write('Release protection first.\n')
        else if (preview.pinned) process.stdout.write('Snapshot is pinned. Unpin it before deleting.\n')
        else process.stdout.write(`${preview.wouldDelete ? 'Would delete' : 'No matching'} snapshot ${preview.id}.\n`)
        return 0
      }
      const { performDeleteSnapshot } = await import('../core/engine')
      const res = await performDeleteSnapshot(paths, targetId)
      if (!res.ok) {
        if (asJson) emitJson(res.busy)
        else process.stdout.write('Another orca-revive operation is running.\n')
        return 1
      }
      if (asJson) {
        emitJson({ result: { deleted: res.deleted, deletedId: res.deletedId, nextLatestId: res.nextLatestId } })
      } else if (res.deleted) {
        process.stdout.write(
          `Deleted snapshot ${res.deletedId}${res.nextLatestId ? ` (latest is now ${res.nextLatestId})` : ' (no snapshots remain)'}.\n`
        )
      } else {
        process.stdout.write(`Snapshot "${targetId}" not found.\n`)
      }
      return 0
    }

    if (cmd === 'recovery') {
      if (sub === 'history') {
        const { reports = [], reportsWarning } = loadJournal(paths)
        if (asJson) emitJson({ result: { reports, ...(reportsWarning ? { warning: reportsWarning } : {}) } })
        else {
          if (reportsWarning) process.stdout.write(reportsWarning + '\n')
          if (!reports.length && !reportsWarning) process.stdout.write('No recent recoveries.\n')
          for (const r of reports) process.stdout.write(
            `${r.finishedAt} ${r.mode} · ${r.outcome} · ${r.verified} verified · ${r.unverified} unverified · ` +
            `${r.failed} failed · ${r.skipped} skipped · ${r.notAttempted} not attempted\n`)
        }
        return 0
      }
      if (sub === 'recheck') {
        const snapshotId = getString(flags, '--snapshot')
        if (!snapshotId || getList(flags, '--pane').length !== 1) {
          throw new Error('Specify one --snapshot <id> and one --pane <handle>.')
        }
        const { retainedSnapshot } = await import('../core/storage')
        const snapshot = retainedSnapshot(paths, snapshotId)
        if (!snapshot) throw new Error('Snapshot not found.')
        const paneKey = selectedPaneKeys(snapshot, flags)![0]
        const { latestAttemptTime, recheckLaunch } = await import('../core/verification')
        const { loadConfigFile } = await import('../core/toml')
        const { createOrcaCliClient } = await import('../core/engine')
        const observedAt = latestAttemptTime(paths, snapshotId, paneKey)
        if (!observedAt) throw new Error('No single pending observation for this pane.')
        const { config } = loadConfigFile(paths.configFile)
        const result = await recheckLaunch(paths, { snapshotId, paneKey, observedAt }, config,
          () => createOrcaCliClient(explicitOrcaBin, config.exclude_roots).readRuntimeState())
        if (asJson) emitJson({ result })
        else process.stdout.write(`${result.state} (${result.reasonCode})${result.focusHandle ? ' · ' + result.focusHandle : ''}\n`)
        return 0
      }
      if (sub === 'inspect' || !sub) {
        const journal = loadJournal(paths)
        if (asJson) {
          emitJson({ result: journal })
        } else if (!journal.pending) {
          process.stdout.write('No pending recovery.\n')
        } else {
          process.stdout.write(
            `Pending recovery: ${journal.pending.generation} (mode=${journal.pending.mode}, state=${journal.pending.state})\n`
          )
          for (const t of journal.pending.targets) {
            const destination = journal.pending.mode === 'clone' || journal.pending.mode === 'space-open'
              ? ` → ${t.worktreeId}` : ''
            process.stdout.write(`  - ${t.targetKey}${destination}: ${t.status}${t.detail ? ` (${t.detail})` : ''}\n`)
          }
        }
        return 0
      }
      if (sub === 'acknowledge') {
        const generation = positionals[2]
        if (!generation) throw new Error('Usage: orca-revive recovery acknowledge <generation>')
        const { performAcknowledgeRecovery } = await import('../core/engine')
        const updated = performAcknowledgeRecovery(paths, generation)
        if (asJson) {
          emitJson({ result: updated })
        } else {
          process.stdout.write(`Acknowledged recovery ${generation}.\n`)
        }
        return 0
      }
      throw new Error(`Unknown recovery subcommand: ${sub}`)
    }

    const [{ loadConfigFile }, engine, { previewRestore }] = await Promise.all([
      import('../core/toml'),
      import('../core/engine'),
      import('../core/restore')
    ])
    const {
      createOrcaCliClient,
      getReviveStatus,
      performApplyClone,
      performDeleteSpace,
      performOpenSpace,
      performPlanClone,
      performPreviewSpace,
      performRestore,
      performSave,
      performSaveSpace,
      resolveWorkspaceSelector
    } = engine

    if (cmd === 'status') {
      let runtime = null
      try {
        const config = loadConfigFile(paths.configFile).config
        const client = createOrcaCliClient(explicitOrcaBin, config.exclude_roots)
        runtime = await client.readRuntimeState()
      } catch {
        runtime = null
      }
      const status = await getReviveStatus({ paths, runtime, snapshotSelector: getString(flags, '--snapshot') })
      if (status.lockBusy && asJson) {
        emitJson({ status: 'operation_in_progress' })
        return 0
      }
      if (asJson) {
        emitJson({ result: status })
      } else {
        printStatusHuman(status)
      }
      return 0
    }

    const { config } = loadConfigFile(paths.configFile)
    if (cmd === 'save' || cmd === 'autosave') {
      const trigger = cmd === 'save' ? 'manual' : 'autosave'
      const expectedLatestId = trigger === 'autosave' ? latestId(paths) : undefined
      const client = createOrcaCliClient(explicitOrcaBin, config.exclude_roots)
      const runtime = await client.readRuntimeState()
      const res = await performSave({
        paths,
        runtime,
        config,
        trigger,
        expectedLatestId,
        force: getBool(flags, '--force')
      })
      if (!res.ok) {
        if (asJson) emitJson(res.busy)
        else process.stderr.write('orca-revive: operation in progress\n')
        return 1
      }
      if (asJson) {
        emitJson({ result: { snapshot: res.snapshot, filePath: res.filePath } })
      } else if (!res.filePath) {
        process.stdout.write(`No new snapshot needed. Keeping ${res.snapshot.id}.\n`)
      } else {
        process.stdout.write(
          `Saved snapshot ${res.snapshot.id} (${res.snapshot.summary.commandPaneCount} of ${res.snapshot.summary.paneCount} panes with a command, ${res.snapshot.summary.agentPaneCount} agent).\n`
        )
      }
      return 0
    }

    if (cmd === 'preview' || cmd === 'restore') {
      const snapshotSelector = getString(flags, '--snapshot') ?? getString(flags, '--file')
      const snapshot = loadSnapshotBySelector(paths, snapshotSelector)
      if (!snapshot) {
        throw new Error(snapshotSelector ? `Snapshot not found: ${snapshotSelector}` : 'No snapshot found yet.')
      }
      const mode: RestoreMode = getBool(flags, '--recreate')
        ? 'recreate'
        : getBool(flags, '--rehydrate') ? 'rehydrate' : 'restore'
      const paneKeys = selectedPaneKeys(snapshot, flags)
      const worktreeFilter = getString(flags, '--worktree')
      let client
      let runtime
      try {
        client = createOrcaCliClient(explicitOrcaBin, config.exclude_roots)
        runtime = await client.readRuntimeState()
      } catch (err) {
        if (cmd !== 'preview') throw err
        runtime = { runtimeId: 'offline', workspaces: [], terminals: [], visualLayouts: [], observedAgents: [], historySessions: [] }
      }
      const preview = previewRestore({
        snapshot, runtime, config, mode, paneKeys, worktreeFilter, hookRecords: loadPaneHookRecords(paths),
        journal: loadJournal(paths)
      })
      if (cmd === 'preview' || getBool(flags, '--dry-run')) {
        if (asJson) emitJson({ result: preview })
        else {
          process.stdout.write(`Preview (${mode}) for snapshot ${snapshot.id}\n`)
          printPreview(preview.rows)
        }
        return 0
      }
      if (!client) throw new Error('Orca is unavailable.')
      const interactive = !getBool(flags, '--yes') && !asJson
      const actions = preview.rows.filter((r) => r.decision === 'will_relaunch' || r.decision === 'will_resume_agent')
      if (interactive) {
        printPreview(preview.rows)
        if (actions.length) {
          const ok = await confirmPrompt(`Restore ${actions.length} pane(s) from ${snapshot.id}?`)
          if (!ok) {
            process.stdout.write('Aborted.\n')
            return 1
          }
          runtime = await client.readRuntimeState()
        }
      }
      const res = await performRestore({
        paths, runtime, config, mode, executor: client, paneKeys, worktreeFilter,
        snapshotSelector: snapshotSelector ?? snapshot.id,
        expectedTargets: actions
      })
      if (!res.ok) {
        if (asJson) emitJson(res.busy)
        else process.stderr.write('orca-revive: operation in progress\n')
        return 1
      }
      if (asJson) {
        emitJson({ result: res.result })
      } else {
        process.stdout.write(
          `Restore (${res.result.mode}) · ${res.result.verified} verified, ${res.result.unverified} unverified, ${res.result.skipped} skipped, ${res.result.failed} failed.\n`
        )
        for (const item of res.result.outcomes) {
          if (item.status === 'failed' || item.verification === 'unverified') {
            process.stdout.write(`  - ${item.handle ?? item.targetKey} · ${item.detail}\n`)
          }
        }
      }
      return res.result.failed > 0 ? 1 : 0
    }

    if (cmd === 'space') {
      if (sub === 'list') {
        const spaces = listNamedSpaces(paths)
        if (asJson) emitJson({ result: { spaces } })
        else if (spaces.length === 0) process.stdout.write('No named spaces saved.\n')
        else {
          for (const s of spaces) {
            process.stdout.write(`${s.name}\t${s.workspace.panes.length} panes\t${s.savedAt}\n`)
          }
        }
        return 0
      }
      if (sub === 'delete') {
        const name = positionals[2]
        if (!name) throw new Error('Usage: orca-revive space delete <name>')
        if (getBool(flags, '--dry-run')) {
          const wouldDelete = Boolean(loadNamedSpace(paths, name))
          if (asJson) emitJson({ result: { name, dryRun: true, deleted: false, wouldDelete } })
          else process.stdout.write(`${wouldDelete ? 'Would delete' : 'No matching'} space "${name}".\n`)
          return 0
        }
        const deleted = performDeleteSpace(paths, name)
        if (asJson) emitJson({ result: { name, deleted } })
        else process.stdout.write(deleted ? `Deleted space "${name}".\n` : `Space "${name}" not found.\n`)
        return deleted ? 0 : 1
      }
      if (sub === 'save') {
        const name = positionals[2]
        if (!name) throw new Error('Usage: orca-revive space save <name> [--worktree <selector>]')
        const client = createOrcaCliClient(explicitOrcaBin, config.exclude_roots)
        const runtime = await client.readRuntimeState()
        const space = await performSaveSpace({
          paths,
          runtime,
          config,
          name,
          worktreeSelector: getString(flags, '--worktree')
        })
        if (asJson) emitJson({ result: space })
        else process.stdout.write(`Saved space "${space.name}" (${space.workspace.panes.length} panes).\n`)
        return 0
      }
      if (sub === 'preview') {
        const name = positionals[2]
        if (!name) throw new Error('Usage: orca-revive space preview <name>')
        const client = createOrcaCliClient(explicitOrcaBin, config.exclude_roots)
        const runtime = await client.readRuntimeState()
        const preview = performPreviewSpace({ paths, runtime, config, name })
        if (asJson) emitJson({ result: preview })
        else printPreview(preview.rows)
        return 0
      }
      if (sub === 'open' || sub === 'restore') {
        const name = positionals[2]
        if (!name) throw new Error('Usage: orca-revive space open <name> [--worktree <sel> | --new-worktree <name>]')
        const client = createOrcaCliClient(explicitOrcaBin, config.exclude_roots)
        const runtime = await client.readRuntimeState()
        const wtSel = getString(flags, '--worktree')
        const resolvedWt = wtSel ? resolveWorkspaceSelector(runtime, wtSel)?.id : undefined
        if (wtSel && !resolvedWt) throw new Error(`Target workspace not found: ${wtSel}`)
        const dryRun = getBool(flags, '--dry-run')
        let expectedPlanId: string | undefined
        if (!dryRun && !getBool(flags, '--yes') && !asJson) {
          const planRes = await performOpenSpace({
            paths,
            runtime,
            config,
            executor: client,
            name,
            targetWorktreeId: resolvedWt,
            newWorktreeName: getString(flags, '--new-worktree'),
            dryRun: true
          })
          if (planRes.ok) expectedPlanId = planRes.report.planId
          if (planRes.ok && planRes.report.totalToCreate > 0) {
            const row = planRes.report.rows[0]
            process.stdout.write(
              `Plan: open space "${name}" (${row.tabCount} tabs, ${row.paneCount} panes, ${row.agentCount} agents)\n`
            )
            printCopyDetails(planRes.report)
            const ok = await confirmPrompt('Proceed with opening named space?')
            if (!ok) {
              process.stdout.write('Aborted.\n')
              return 1
            }
          }
        }
        const res = await performOpenSpace({
          paths,
          runtime: expectedPlanId ? await client.readRuntimeState() : runtime,
          expectedPlanId,
          config,
          executor: client,
          name,
          targetWorktreeId: resolvedWt,
          newWorktreeName: getString(flags, '--new-worktree'),
          dryRun
        })
        if (!res.ok) {
          if (asJson) emitJson(res.busy)
          else process.stderr.write('orca-revive: operation in progress\n')
          return 1
        }
        if (asJson) emitJson({ result: res.report })
        else {
          const row = res.report.rows[0]
          printCopyDetails(res.report)
          process.stdout.write(
            `Space "${name}": ${row.action} (${row.tabCount} tabs, ${row.paneCount} panes, ${row.agentCount} agents)\n`
          )
        }
        return 0
      }
      throw new Error(`Unknown space subcommand: ${sub ?? '(missing)'}`)
    }

    if (cmd === 'clone' || cmd === 'migrate') {
      const client = createOrcaCliClient(explicitOrcaBin, config.exclude_roots)
      const runtime = await client.readRuntimeState()
      const toSel = getString(flags, '--to')
      const resolvedTo = toSel ? resolveWorkspaceSelector(runtime, toSel)?.id : undefined
      if (toSel && !resolvedTo) throw new Error(`Target workspace not found: ${toSel}`)
      const common = {
        paths,
        runtime,
        config,
        sourceSelector: getString(flags, '--from'),
        targetWorktreeId: resolvedTo,
        newWorktreeName: getString(flags, '--new-worktree'),
        only: getList(flags, '--only'),
        paneHandles: getList(flags, '--pane')
      }
      const dryRun = getBool(flags, '--dry-run')
      if (dryRun) {
        const report = performPlanClone(common)
        if (asJson) emitJson({ result: report })
        else {
          printCopyDetails(report)
          for (const row of report.rows) {
            process.stdout.write(
              `${row.sourceName}: ${row.action} (${row.tabCount} tabs, ${row.paneCount} panes, ${row.agentCount} agents)` +
                `${row.reason ? ` — ${row.reason}` : ''}\n`
            )
          }
        }
        return 0
      }
      const yes = getBool(flags, '--yes')
      let expectedPlanId: string | undefined
      if (!yes) {
        const plan = performPlanClone(common)
        expectedPlanId = plan.planId
        if (plan.totalToCreate > 0) {
          const row = plan.rows[0]
          process.stdout.write(
            `Plan: copy "${row.sourceName}" (${row.tabCount} tabs, ${row.paneCount} panes, ${row.agentCount} agents)\n`
          )
          printCopyDetails(plan)
          const ok = await confirmPrompt('Proceed with copying? The source workspace will not be modified.')
          if (!ok) {
            process.stdout.write('Aborted.\n')
            return 1
          }
        }
      }
      const res = await performApplyClone({
        ...common, executor: client, expectedPlanId,
        runtime: expectedPlanId ? await client.readRuntimeState() : runtime
      })
      if (!res.ok) {
        if (asJson) emitJson(res.busy)
        else process.stderr.write('orca-revive: operation in progress\n')
        return 1
      }
      if (asJson) emitJson({ result: res.report })
      else {
        printCopyDetails(res.report)
        process.stdout.write(
          `Copied ${res.report.applied ?? 0} of ${res.report.totalToCreate} workspace(s).\n`
        )
      }
      return 0
    }

    throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (err instanceof RecoveryPendingError && asJson) {
      emitJson({
        error: {
          code: 'recovery_pending',
          message,
          generation: err.pending.generation
        }
      })
      return 1
    }
    if (asJson) {
      emitJson({ error: { code: 'error', message } })
    } else {
      process.stderr.write(`orca-revive: ${message}\n`)
    }
    return 1
  }
}
