import { fileURLToPath } from 'node:url'
import { resolveDaemonGenerationId, resolvePaths, resolveReviveBinary } from '../core/paths'
import {
  isBootPaneClaimed,
  listNamedSpaces,
  listSnapshots,
  loadJournal,
  loadSnapshotBySelector,
  RecoveryPendingError,
  savePaneHookRecord
} from '../core/storage'
import type { RestoreMode, ReviveStatusResult, SupportedShell } from '../core/types'

const VERSION = '0.1.0'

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
  '--shell',
  '--phase',
  '--command',
  '--cwd',
  '--exit-code',
  '--runtime-id',
  '--handle',
  '--pty-id',
  '--pane-key'
])

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean | string[]>()

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq !== -1) {
        const key = token.slice(0, eq)
        const val = token.slice(eq + 1)
        if (key === '--only') {
          const prev = (flags.get(key) as string[] | undefined) ?? []
          flags.set(key, [...prev, val])
        } else {
          flags.set(key, val)
        }
        continue
      }
      if (VALUE_FLAGS.has(token)) {
        const next = argv[i + 1]
        if (next === undefined) {
          throw new Error(`Missing value for flag ${token}`)
        }
        i += 1
        if (token === '--only') {
          const prev = (flags.get(token) as string[] | undefined) ?? []
          flags.set(token, [...prev, next])
        } else {
          flags.set(token, next)
        }
        continue
      }
      flags.set(token, true)
      continue
    }
    if (token === '-h') {
      flags.set('--help', true)
    } else if (token === '-v') {
      flags.set('--version', true)
    } else if (token === '-y') {
      flags.set('--yes', true)
    } else {
      positionals.push(token)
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
  status                                  Show latest snapshot, next-start plan, recovery & hook status
  save                                    Capture a manual snapshot now
  autosave [--force]                      Capture an automatic snapshot (respects debounce_ms)
  preview [--snapshot <id|file>] [--worktree <sel>]
                                          Preview restore decisions without mutating terminals
  restore [--snapshot <id|file>] [--rehydrate | --recreate] [--worktree <sel>] [--dry-run] [--yes]
                                          Relaunch idle panes and/or rebuild missing tabs/panes
  list                                    List retained snapshots
  delete <snapshot-id>                    Delete a retained snapshot by ID (alias: snapshot delete)

  space save <name> [--worktree <sel>]    Save a workspace layout & commands as a named space
  space preview <name>                    Preview opening a named space
  space open <name> [--worktree <sel> | --new-worktree <name>] [--dry-run] [--no-focus] [--yes]
                                          Open a copy of a named space
  space list                              List saved named spaces
  space delete <name>                     Delete a saved named space

  clone|migrate [--from <sel>] [--to <sel> | --new-worktree <name>] [--only <id>...] [--dry-run] [--yes]
                                          Copy tabs, splits, folders, commands & agents to another worktree

  recovery inspect                        Inspect pending recovery evidence
  recovery acknowledge <generation>       Acknowledge an interrupted recovery without retrying

  install [--shell zsh|bash|fish] [--dry-run] [--yes]
                                          Install shell hooks into rc files
  uninstall [--shell zsh|bash|fish] [--dry-run] [--yes]
                                          Remove shell hooks from rc files
  init <zsh|bash|fish>                    Print shell hook integration code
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
  if (!shellFlag) {
    const envShell = process.env.SHELL ?? ''
    if (envShell.endsWith('/zsh')) return ['zsh']
    if (envShell.endsWith('/fish')) return ['fish']
    return ['bash']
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
  if (status.latest) {
    process.stdout.write(
      `Latest snapshot: ${status.latest.id} (${status.latest.createdAt}) — ` +
        `${status.latest.summary.commandPaneCount} of ${status.latest.summary.paneCount} panes with a command ` +
        `(${status.latest.summary.agentPaneCount} agent)\n`
    )
  } else {
    process.stdout.write('No snapshot yet. Run `orca-revive save` or enable auto_save.\n')
  }
  if (status.recovery.pending) {
    process.stdout.write(
      `RECOVERY PENDING: generation ${status.recovery.pending.generation} (${status.recovery.pending.state})\n` +
        `  Acknowledge with: orca-revive recovery acknowledge ${status.recovery.pending.generation}\n`
    )
  }
  if (status.panes.length > 0) {
    process.stdout.write('\nNext start:\n')
    for (const row of status.panes) {
      process.stdout.write(`  - ${row.handle} [${row.program}] ${row.cwd} -> ${row.decision} (${row.reason})\n`)
    }
  }
  process.stdout.write(
    `\nConfig: ${status.config.path} (${status.config.exists ? 'present' : 'defaults'})\n` +
      `  auto_save=${status.config.auto_save} auto_restore=${status.config.auto_restore} ` +
      `resume_agents=${status.config.resume_agents} retention=${status.config.retention}\n` +
      `  allowed_programs=${status.config.allowed_programs.length > 0 ? status.config.allowed_programs.join(', ') : 'none'}\n`
  )
  process.stdout.write('\nShell hooks:\n')
  for (const s of status.install.shells) {
    process.stdout.write(`  - ${s.shell}: ${s.state} (${s.rcPath})\n`)
  }
}

export async function runCli(argv: string[]): Promise<number> {
  let parsed: ParsedArgs
  try {
    parsed = parseArgs(argv)
  } catch (err) {
    process.stderr.write(`orca-revive: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }

  const { positionals, flags } = parsed
  const asJson = getBool(flags, '--json')

  if (getBool(flags, '--help') || positionals.length === 0) {
    process.stdout.write(formatHelp())
    return 0
  }
  if (getBool(flags, '--version')) {
    process.stdout.write(`${VERSION}\n`)
    return 0
  }

  const paths = resolvePaths({
    configDir: getString(flags, '--config-dir'),
    stateDir: getString(flags, '--state-dir')
  })
  const explicitOrcaBin = getString(flags, '--orca-bin')
  const cmd = positionals[0]
  const sub = positionals[1]

  try {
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
      const handle = getString(flags, '--handle') ?? process.env.ORCA_TERMINAL_HANDLE
      if (!handle) return 0
      const phaseRaw = getString(flags, '--phase')
      const phase = phaseRaw === 'start' ? 'start' : phaseRaw === 'end' ? 'end' : null
      if (!phase) throw new Error('hook-event requires --phase start|end')
      const exitRaw = getString(flags, '--exit-code')
      const exitCode = exitRaw !== undefined ? Number(exitRaw) : null
      const normalizedExit = Number.isFinite(exitCode) ? exitCode : null
      if (phase === 'end' && (normalizedExit === 129 || normalizedExit === 137 || normalizedExit === 143)) {
        return 0
      }
      const hints = collectSelectorEnvHints()
      const runtimeId = getString(flags, '--runtime-id') ?? resolveDaemonGenerationId()
      const command = getString(flags, '--command')
      const { splitCommandLine } = await import('../core/agents')
      const tokens = command ? splitCommandLine(command.trim()) : []
      savePaneHookRecord(paths, {
        handle,
        paneKey: getString(flags, '--pane-key') || process.env.ORCA_PANE_KEY,
        ptyId: getString(flags, '--pty-id') || process.env.ORCA_PTY_ID,
        worktreeId: process.env.ORCA_WORKTREE_ID,
        cwd: getString(flags, '--cwd') ?? process.cwd(),
        state: phase === 'start' ? 'running' : 'idle',
        ...(phase === 'start' && tokens.length > 0
          ? { executable: tokens[0], argv: tokens, command }
          : {}),
        ...(Object.keys(hints).length > 0 ? { envHints: hints } : {}),
        exitCode: normalizedExit,
        updatedAt: new Date().toISOString(),
        ...(runtimeId ? { runtimeId } : {})
      })
      return 0
    }

    if (cmd === 'hook-rehydrate') {
      const handle = getString(flags, '--handle') ?? process.env.ORCA_TERMINAL_HANDLE
      if (!handle) return 0
      const { loadConfigFile } = await import('../core/toml')
      const { config } = loadConfigFile(paths.configFile)
      if (!config.auto_restore) return 0
      if (loadJournal(paths).pending) return 0
      const ptyId = getString(flags, '--pty-id') || process.env.ORCA_PTY_ID
      const runtimeId = getString(flags, '--runtime-id') ?? resolveDaemonGenerationId()
      if ((ptyId && isBootPaneClaimed(paths, runtimeId, ptyId)) || isBootPaneClaimed(paths, runtimeId, handle)) {
        return 0
      }
      const { handleHookRehydrate } = await import('../core/engine')
      const relaunch = handleHookRehydrate({
        paths,
        config,
        handle,
        ptyId,
        paneKey: getString(flags, '--pane-key') || process.env.ORCA_PANE_KEY,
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
      const binPath = resolveReviveBinary(process.env, undefined, scriptPath)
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
      const items = listSnapshots(paths).map(({ filePath, snapshot }) => ({
        id: snapshot.id,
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
            `${item.id}\t${item.createdAt}\t${item.trigger}\t${item.summary.commandPaneCount}/${item.summary.paneCount} cmd\n`
          )
        }
      }
      return 0
    }

    if (cmd === 'delete' || (cmd === 'snapshot' && sub === 'delete')) {
      const targetId = cmd === 'delete' ? sub : positionals[2]
      if (!targetId) throw new Error('Usage: orca-revive delete <snapshot-id>')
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
            process.stdout.write(`  - ${t.targetKey}: ${t.status}${t.detail ? ` (${t.detail})` : ''}\n`)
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
    const { config, exists: configExists } = loadConfigFile(paths.configFile)

    if (cmd === 'status') {
      let runtime = null
      try {
        const client = createOrcaCliClient(explicitOrcaBin)
        runtime = await client.readRuntimeState()
      } catch {
        runtime = null
      }
      const status = await getReviveStatus({
        paths,
        runtime,
        config,
        configExists
      })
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

    if (cmd === 'save' || cmd === 'autosave') {
      const trigger = cmd === 'save' ? 'manual' : 'autosave'
      const client = createOrcaCliClient(explicitOrcaBin)
      const runtime = await client.readRuntimeState()
      const res = await performSave({
        paths,
        runtime,
        config,
        trigger,
        force: getBool(flags, '--force')
      })
      if (!res.ok) {
        if (asJson) emitJson(res.busy)
        else process.stderr.write('orca-revive: operation in progress\n')
        return 1
      }
      if (asJson) {
        emitJson({ result: { snapshot: res.snapshot, filePath: res.filePath } })
      } else {
        process.stdout.write(
          `Saved snapshot ${res.snapshot.id} (${res.snapshot.summary.commandPaneCount} of ${res.snapshot.summary.paneCount} panes with a command, ${res.snapshot.summary.agentPaneCount} agent).\n`
        )
      }
      return 0
    }

    if (cmd === 'preview') {
      const snapshotSelector = getString(flags, '--snapshot') ?? getString(flags, '--file')
      const snapshot = loadSnapshotBySelector(paths, snapshotSelector)
      if (!snapshot) {
        throw new Error(snapshotSelector ? `Snapshot not found: ${snapshotSelector}` : 'No snapshot found yet.')
      }
      let runtime = null
      try {
        const client = createOrcaCliClient(explicitOrcaBin)
        runtime = await client.readRuntimeState()
      } catch {
        runtime = {
          runtimeId: 'offline',
          workspaces: [],
          terminals: [],
          visualLayouts: [],
          observedAgents: [],
          historySessions: []
        }
      }
      const mode: RestoreMode = getBool(flags, '--recreate')
        ? 'recreate'
        : getBool(flags, '--rehydrate')
          ? 'rehydrate'
          : 'restore'
      const result = previewRestore({
        snapshot,
        runtime,
        config,
        mode,
        worktreeFilter: getString(flags, '--worktree')
      })
      if (asJson) {
        emitJson({ result })
      } else {
        process.stdout.write(`Preview (${result.mode}) for snapshot ${result.snapshotId}:\n`)
        for (const row of result.rows) {
          process.stdout.write(`  - ${row.handle} [${row.program}] ${row.cwd} -> ${row.decision} (${row.reason})\n`)
        }
      }
      return 0
    }

    if (cmd === 'restore') {
      const snapshotSelector = getString(flags, '--snapshot') ?? getString(flags, '--file')
      const mode: RestoreMode = getBool(flags, '--recreate')
        ? 'recreate'
        : getBool(flags, '--rehydrate')
          ? 'rehydrate'
          : 'restore'
      const client = createOrcaCliClient(explicitOrcaBin)
      const runtime = await client.readRuntimeState()
      const snapshot = loadSnapshotBySelector(paths, snapshotSelector)
      if (!snapshot) {
        throw new Error(snapshotSelector ? `Snapshot not found: ${snapshotSelector}` : 'No snapshot found yet.')
      }
      if (getBool(flags, '--dry-run')) {
        const preview = previewRestore({
          snapshot,
          runtime,
          config,
          mode,
          worktreeFilter: getString(flags, '--worktree')
        })
        if (asJson) emitJson({ result: preview })
        else {
          for (const row of preview.rows) {
            process.stdout.write(`  - ${row.handle} [${row.program}] -> ${row.decision} (${row.reason})\n`)
          }
        }
        return 0
      }
      if (!getBool(flags, '--yes') && !asJson) {
        const preview = previewRestore({
          snapshot,
          runtime,
          config,
          mode,
          worktreeFilter: getString(flags, '--worktree')
        })
        const actionable = preview.rows.filter(
          (r) => r.decision === 'will_relaunch' || r.decision === 'will_resume_agent'
        )
        if (actionable.length > 0) {
          process.stdout.write(
            `Plan (${mode}): ${actionable.length} pane(s) will receive relaunch or agent resume commands.\n`
          )
          const ok = await confirmPrompt('Proceed with restoring panes?')
          if (!ok) {
            process.stdout.write('Aborted.\n')
            return 1
          }
        }
      }
      const res = await performRestore({
        paths,
        runtime,
        config,
        mode,
        executor: client,
        snapshotSelector,
        worktreeFilter: getString(flags, '--worktree')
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
          `Restore (${res.result.mode}) complete: ${res.result.executed} executed, ${res.result.skipped} skipped, ${res.result.failed} failed.\n`
        )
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
        const deleted = performDeleteSpace(paths, name)
        if (asJson) emitJson({ result: { name, deleted } })
        else process.stdout.write(deleted ? `Deleted space "${name}".\n` : `Space "${name}" not found.\n`)
        return deleted ? 0 : 1
      }
      if (sub === 'save') {
        const name = positionals[2]
        if (!name) throw new Error('Usage: orca-revive space save <name> [--worktree <selector>]')
        const client = createOrcaCliClient(explicitOrcaBin)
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
        const client = createOrcaCliClient(explicitOrcaBin)
        const runtime = await client.readRuntimeState()
        const preview = performPreviewSpace({ paths, runtime, config, name })
        if (asJson) emitJson({ result: preview })
        else {
          for (const row of preview.rows) {
            process.stdout.write(`  - ${row.handle} [${row.program}] -> ${row.decision} (${row.reason})\n`)
          }
        }
        return 0
      }
      if (sub === 'open' || sub === 'restore') {
        const name = positionals[2]
        if (!name) throw new Error('Usage: orca-revive space open <name> [--worktree <sel> | --new-worktree <name>]')
        const client = createOrcaCliClient(explicitOrcaBin)
        const runtime = await client.readRuntimeState()
        const wtSel = getString(flags, '--worktree')
        const resolvedWt = wtSel ? resolveWorkspaceSelector(runtime, wtSel)?.id ?? wtSel : undefined
        const dryRun = getBool(flags, '--dry-run')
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
          if (planRes.ok && planRes.report.totalToCreate > 0) {
            const row = planRes.report.rows[0]
            process.stdout.write(
              `Plan: open space "${name}" (${row.tabCount} tabs, ${row.paneCount} panes, ${row.agentCount} agents)\n`
            )
            const ok = await confirmPrompt('Proceed with opening named space?')
            if (!ok) {
              process.stdout.write('Aborted.\n')
              return 1
            }
          }
        }
        const res = await performOpenSpace({
          paths,
          runtime,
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
          process.stdout.write(
            `Space "${name}": ${row.action} (${row.tabCount} tabs, ${row.paneCount} panes, ${row.agentCount} agents)\n`
          )
        }
        return 0
      }
      throw new Error(`Unknown space subcommand: ${sub ?? '(missing)'}`)
    }

    if (cmd === 'clone' || cmd === 'migrate') {
      const client = createOrcaCliClient(explicitOrcaBin)
      const runtime = await client.readRuntimeState()
      const toSel = getString(flags, '--to')
      const resolvedTo = toSel ? resolveWorkspaceSelector(runtime, toSel)?.id ?? toSel : undefined
      const common = {
        paths,
        runtime,
        config,
        sourceSelector: getString(flags, '--from'),
        targetWorktreeId: resolvedTo,
        newWorktreeName: getString(flags, '--new-worktree'),
        only: getList(flags, '--only')
      }
      const dryRun = getBool(flags, '--dry-run')
      if (dryRun) {
        const report = performPlanClone(common)
        if (asJson) emitJson({ result: report })
        else {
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
      if (!yes) {
        const plan = performPlanClone(common)
        if (plan.totalToCreate > 0) {
          const row = plan.rows[0]
          process.stdout.write(
            `Plan: copy "${row.sourceName}" (${row.tabCount} tabs, ${row.paneCount} panes, ${row.agentCount} agents)\n`
          )
          const ok = await confirmPrompt('Proceed with copying? The source workspace will not be modified.')
          if (!ok) {
            process.stdout.write('Aborted.\n')
            return 1
          }
        }
      }
      const res = await performApplyClone({ ...common, executor: client })
      if (!res.ok) {
        if (asJson) emitJson(res.busy)
        else process.stderr.write('orca-revive: operation in progress\n')
        return 1
      }
      if (asJson) emitJson({ result: res.report })
      else {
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
