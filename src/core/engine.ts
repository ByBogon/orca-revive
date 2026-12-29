import { capturePolicy, permittedSnapshot, wslPolicy } from './exclusions'
import { assessReadiness } from './readiness'
import { locationProbe, observedHost } from './location'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename } from 'node:path'
import {
  agentRestoreMode,
  agentForExecutable,
  agentProfileHints,
  agentCommand,
  extractAgentSessionFromArgv,
  splitCommandLine
} from './agents'
import { indexActivity, pendingLaunch } from './activity'
import { buildSnapshotFromInputs, captureRuntime, findLiveProcessForTerminal, inspectLiveOrcaProcesses } from './capture'
import { blockedLaunches, launchClaim, selectWorkspace } from './matching'
import { platformSupport } from './platform'
import { powerShellAgentArgv, powerShellCommand, validPowerShellArgv } from './pwsh'
import { guestDirectory, validWsl, validWslArgv, wslEnvironments } from './wsl'
import type { WslContext } from './types'
import { inspectHookStatus } from './hooks'
import { resolveDaemonGenerationId, resolveOrcaBinary, resolveReviveBinary, spaceSlug, type RevivePaths } from './paths'
import {
  applyClone,
  buildSinglePaneHookRelaunch,
  openNamedSpace,
  planClone,
  previewRestore,
  runRestore,
  type RestoreExecutor
} from './restore'
import {
  acknowledgeRecovery,
  acknowledgedPaneKeys,
  deleteNamedSpace,
  deleteSnapshot,
  displayedSnapshot,
  inspectProtection,
  releaseProtection,
  isLockHeld,
  listNamedSpaces,
  listSnapshotPage,
  loadJournal,
  loadLatestSnapshot,
  loadNamedSpace,
  loadObservedSessions,
  loadPaneHookRecords,
  loadSnapshotBySelector,
  markBootPaneClaimed,
  prunePaneHookRecords,
  RecoveryPendingError,
  saveNamedSpace,
  saveObservedSessions,
  savePaneHookRecord,
  saveSnapshot,
  setSnapshotPinned,
  withOperationLock,
  withOperationLockSync
} from './storage'
import { inspectConfigFile } from './toml'
import type {
  LiveTerminalRecord,
  LiveWorkspaceSummary,
  ConfirmedPane,
  LockBusyResponse,
  MigrationReport,
  NamedSpace,
  ObservedAgentSession,
  RestoreMode,
  RestorePreviewResult,
  RestoreResult,
  ReviveConfig,
  ReviveConfigSummary,
  ReviveSnapshot,
  ReviveStatusResult,
  RuntimeStateSnapshot,
  SnapshotTrigger,
  VisualLayoutNode
} from './types'

const execFileAsync = promisify(execFile)

export type OrcaCliClient = RestoreExecutor & {
  splitTerminal: NonNullable<RestoreExecutor['splitTerminal']>
  readTerminalLayouts(timeoutMs?: number): Promise<{
    terminals: LiveTerminalRecord[]
    visualLayouts: RuntimeStateSnapshot['visualLayouts']
  }>
  readRuntimeState(): Promise<RuntimeStateSnapshot>
  orcaBin: string
}

async function runOrcaJson(
  orcaBin: string,
  args: string[],
  timeoutMs = 15_000
): Promise<Record<string, unknown>> {
  const target = process.platform === 'win32' && args[0] !== 'environment' ? ['--environment', 'local'] : []
  const { stdout } = await execFileAsync(orcaBin, [...args, ...target, '--json'], {
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024
  })
  const parsed = JSON.parse(stdout) as { ok?: boolean; result?: Record<string, unknown>; error?: { message?: string } }
  if (parsed && parsed.ok === false) {
    throw new Error(parsed.error?.message || `orca ${args.join(' ')} failed`)
  }
  return (parsed.result ?? parsed) as Record<string, unknown>
}

export function createOrcaCliClient(explicitOrcaBin?: string, roots: readonly string[] = []): OrcaCliClient {
  const orcaBin = resolveOrcaBinary(explicitOrcaBin)
  if (!orcaBin) {
    throw new Error('Could not find the `orca` CLI executable. Set --orca-bin or ORCA_BIN.')
  }

  const readTerminalLayouts = async (timeoutMs = 15_000): Promise<{
    terminals: LiveTerminalRecord[]
    visualLayouts: RuntimeStateSnapshot['visualLayouts']
  }> => {
    const termRaw = await runOrcaJson(orcaBin, ['terminal', 'list', '--include-visual-layouts'], timeoutMs)
    if (termRaw.truncated || !Array.isArray(termRaw.terminals)) throw new Error('Orca returned an incomplete terminal list.')
    const terminalsRaw = termRaw.terminals
    const terminals: LiveTerminalRecord[] = terminalsRaw.map((t: Record<string, unknown>) => ({
      handle: String(t.handle ?? ''),
      ptyId: typeof t.ptyId === 'string' ? t.ptyId : undefined,
      incarnationId: typeof t.incarnationId === 'string' ? t.incarnationId : undefined,
      orphaned: Boolean(t.orphaned),
      worktreeId: String(t.worktreeId ?? ''),
      worktreePath: String(t.worktreePath ?? ''),
      branch: typeof t.branch === 'string' ? t.branch : null,
      tabId: typeof t.tabId === 'string' ? t.tabId : undefined,
      leafId: typeof t.leafId === 'string' ? t.leafId : undefined,
      title: typeof t.title === 'string' ? t.title : undefined,
      connected: typeof t.connected === 'boolean' ? t.connected : undefined,
      writable: typeof t.writable === 'boolean' ? t.writable : undefined,
      agentIdentity: typeof t.agentIdentity === 'string' ? t.agentIdentity : null,
      verdict: typeof t.verdict === 'string' ? t.verdict : undefined,
      executionHostId: typeof t.executionHostId === 'string' ? t.executionHostId : null
    })).filter((t) => Boolean(t.handle))

    if (process.platform === 'win32' && terminals.some(t => t.executionHostId?.startsWith('runtime:'))) {
      // Pairing metadata is local to the desktop. A display name alone never identifies a WSL host.
      const result = await runOrcaJson(orcaBin, ['environment', 'list'], 3000).catch(() => null)
      const hosts = wslEnvironments(result?.truncated ? undefined : result?.environments)
      for (const t of terminals) {
        const distro = hosts.get(t.executionHostId ?? '')
        if (distro) t.wslDistro = distro
      }
    }
    const layoutsRaw = Array.isArray(termRaw.visualLayouts) ? termRaw.visualLayouts : []
    const visualLayouts = layoutsRaw.map((l: Record<string, unknown>) => ({
      worktreeId: String(l.worktreeId ?? ''),
      worktreePath: String(l.worktreePath ?? ''),
      root: l.root as VisualLayoutNode
    }))

    return { terminals, visualLayouts }
  }

  return {
    orcaBin,
    readTerminalLayouts,

    async readRuntimeState(): Promise<RuntimeStateSnapshot> {
      const [statusRaw, termData, agentRaw, worktreeRaw] = await Promise.all([
        runOrcaJson(orcaBin, ['status']).catch(() => ({})),
        readTerminalLayouts(),
        runOrcaJson(orcaBin, ['agent', 'list']).catch(() => ({ agents: [], truncated: true })),
        runOrcaJson(orcaBin, ['worktree', 'list'])
      ])

      if (worktreeRaw.truncated || !Array.isArray(worktreeRaw.worktrees)) {
        throw new Error('Orca returned an incomplete workspace list.')
      }
      const metaObj = (statusRaw as { runtime?: { id?: string }; runtimeId?: string })
      const runtimeId =
        metaObj?.runtime?.id ??
        metaObj?.runtimeId ??
        'unknown'

      const rawToCanonical = new Map<string, string>()
      const parsedWorktrees: Array<{
        rawId: string
        id: string
        path: string
        name: string
        branch: string | null
        projectId: string | null
        project: string | null
        kind: 'worktree' | 'folder'
        hostId: string | null
      }> = []
      const seenCanonicalIds = new Set<string>()
      const worktreesList = worktreeRaw.worktrees
      for (const wt of worktreesList as Array<Record<string, unknown>>) {
        const rawId = String(wt.id ?? wt.worktreeId ?? '')
        const identityObj = wt.identity && typeof wt.identity === 'object' ? wt.identity as Record<string, unknown> : null
        const identityKey = typeof identityObj?.key === 'string' && identityObj.key.trim() ? identityObj.key.trim() : null
        const id = identityKey ? `identity:${identityKey}` : rawId
        if (!rawId || !id || rawToCanonical.has(rawId) || seenCanonicalIds.has(id)) {
          throw new Error('Orca returned an incomplete workspace list.')
        }
        rawToCanonical.set(rawId, id)
        seenCanonicalIds.add(id)
        const path = String(wt.path ?? wt.worktreePath ?? '')
        parsedWorktrees.push({
          rawId,
          id,
          path,
          name: String(wt.displayName ?? wt.name ?? (path ? basename(path) : id)),
          branch: typeof wt.branch === 'string' ? wt.branch : null,
          projectId: typeof wt.repoId === 'string'
            ? wt.repoId
            : typeof wt.projectId === 'string'
              ? wt.projectId.replace(/^repo:/, '')
              : null,
          project: typeof wt.repo === 'string' ? wt.repo : typeof wt.project === 'string' ? wt.project : null,
          kind: wt.kind === 'folder' ? 'folder' : 'worktree',
          hostId: typeof wt.hostId === 'string' ? wt.hostId : null
        })
      }

      const terminals: LiveTerminalRecord[] = termData.terminals.map((t) => {
        const canonicalWsId = rawToCanonical.get(t.worktreeId) ?? t.worktreeId
        return {
          ...t,
          worktreeId: canonicalWsId,
          ...(canonicalWsId !== t.worktreeId && t.worktreeId ? { rawWorktreeId: t.worktreeId } : {})
        }
      })
      const visualLayouts = termData.visualLayouts.map((l) => ({
        ...l,
        worktreeId: rawToCanonical.get(l.worktreeId) ?? l.worktreeId
      }))

      const termsByWs = new Map<string, LiveTerminalRecord[]>()
      for (const term of terminals) {
        if (!termsByWs.has(term.worktreeId)) termsByWs.set(term.worktreeId, [])
        termsByWs.get(term.worktreeId)!.push(term)
      }

      const wsMap = new Map<string, LiveWorkspaceSummary>()
      for (const wt of parsedWorktrees) {
        wsMap.set(wt.id, {
          id: wt.id,
          ...(wt.id !== wt.rawId ? { rawId: wt.rawId } : {}),
          name: wt.name,
          path: wt.path,
          branch: wt.branch,
          projectId: wt.projectId,
          project: wt.project,
          kind: wt.kind,
          hostId: observedHost(wt.hostId, termsByWs.get(wt.id) ?? []),
          terminalCount: termsByWs.get(wt.id)?.length ?? 0
        })
      }

      for (const term of terminals) {
        if (!wsMap.has(term.worktreeId)) {
          wsMap.set(term.worktreeId, {
            id: term.worktreeId,
            name: term.worktreePath ? basename(term.worktreePath) : term.worktreeId,
            path: term.worktreePath,
            branch: term.branch ?? null,
            kind: 'worktree',
            hostId: observedHost(null, termsByWs.get(term.worktreeId) ?? []),
            terminalCount: termsByWs.get(term.worktreeId)?.length ?? 0
          })
        }
      }

      const handleByPaneKey = new Map<string, string>()
      for (const term of terminals) {
        if (term.tabId && term.leafId) {
          handleByPaneKey.set(`${term.tabId}:${term.leafId}`, term.handle)
        }
      }

      const agentsList = Array.isArray(agentRaw.agents) ? agentRaw.agents : []
      const observedAgents: ObservedAgentSession[] = []
      const detachedAgents: RuntimeStateSnapshot['detachedAgents'] = []
      for (const item of agentsList as Array<Record<string, unknown>>) {
        const paneKey = typeof item.paneKey === 'string' ? item.paneKey : ''
        const terminalId = typeof item.terminalHandle === 'string'
          ? item.terminalHandle
          : typeof item.terminalId === 'string'
            ? item.terminalId
            : paneKey
              ? (handleByPaneKey.get(paneKey) ?? '')
              : ''
        const agent = typeof item.agent === 'string' ? item.agent : null
        const sessionId = typeof item.sessionId === 'string' ? item.sessionId :
          typeof item.providerSessionId === 'string' ? item.providerSessionId : null
        if (item.kind === 'chat' || !terminalId) {
          if (sessionId && item.state !== 'done') detachedAgents.push({ agent, sessionId })
          continue
        }
        const rawAgentWsId = typeof item.worktreeId === 'string' ? item.worktreeId : null
        observedAgents.push({
          terminalId,
          workspaceId: rawAgentWsId ? (rawToCanonical.get(rawAgentWsId) ?? rawAgentWsId) : null,
          agent,
          sessionId,
          title: typeof item.title === 'string' ? item.title : null,
          state: typeof item.state === 'string' ? item.state : null,
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now()
        })
      }

      const daemonGenerationId = resolveDaemonGenerationId({ fallbackRuntimeId: runtimeId })
      const liveProcesses = inspectLiveOrcaProcesses(undefined, roots)

      return {
        runtimeId,
        daemonGenerationId,
        agentListIncomplete: !Array.isArray(agentRaw.agents) || Boolean(agentRaw.truncated),
        liveProcesses,
        workspaces: [...wsMap.values()],
        terminals,
        visualLayouts,
        observedAgents,
        detachedAgents,
        historySessions: []
      }
    },

    async sendText(terminalId: string, text: string, enter: boolean): Promise<void> {
      const args = ['terminal', 'send', '--terminal', terminalId, '--text', text]
      if (enter) args.push('--enter')
      const result = await runOrcaJson(orcaBin, args)
      if (result.accepted === false) throw new Error(`Terminal ${terminalId} rejected the command`)
    },

    async createTerminal(params: { workspaceId: string; title?: string; command?: string }): Promise<{ terminalId: string }> {
      const selector =
        params.workspaceId.startsWith('identity:') || params.workspaceId.startsWith('folder:')
          ? params.workspaceId
          : `id:${params.workspaceId}`
      const args = ['terminal', 'create', '--worktree', selector, '--keep-open']
      if (params.title) args.push('--title', params.title)
      if (params.command) args.push('--command', params.command)
      const res = await runOrcaJson(orcaBin, args)
      const terminal = res.terminal as { handle?: string } | undefined
      const handle = terminal?.handle ?? (typeof res.handle === 'string' ? res.handle : '')
      if (!handle) {
        throw new Error(`orca terminal create did not return a terminal handle for ${params.workspaceId}`)
      }
      return { terminalId: handle }
    },

    async splitTerminal(params: {
      terminalId: string
      direction: 'horizontal' | 'vertical'
      command?: string
    }): Promise<{ terminalId: string }> {
      const args = [
        'terminal',
        'split',
        '--terminal',
        params.terminalId,
        '--direction',
        params.direction,
        '--keep-open'
      ]
      if (params.command) args.push('--command', params.command)
      const res = await runOrcaJson(orcaBin, args)
      const terminal = res.terminal as { handle?: string } | undefined
      const handle = terminal?.handle ?? (typeof res.handle === 'string' ? res.handle : '')
      if (!handle) {
        throw new Error(`orca terminal split did not return a terminal handle for ${params.terminalId}`)
      }
      return { terminalId: handle }
    },

    async createWorkspace(params: {
      projectId: string
      name?: string
      baseBranch?: string
      open?: boolean
    }): Promise<{ workspaceId: string; workspacePath?: string }> {
      const repoId = params.projectId.replace(/^repo:/, '')
      const args = ['worktree', 'create', '--repo', `id:${repoId}`, '--no-parent']
      if (params.name) args.push('--name', params.name)
      if (params.baseBranch) args.push('--base-branch', params.baseBranch)
      if (params.open) args.push('--activate')
      const res = await runOrcaJson(orcaBin, args)
      const worktree = res.worktree as { id?: string; path?: string; identity?: { key?: string } } | undefined
      const identityKey = typeof worktree?.identity?.key === 'string' && worktree.identity.key.trim()
        ? worktree.identity.key.trim()
        : null
      const id = identityKey
        ? `identity:${identityKey}`
        : (worktree?.id ?? (typeof res.worktreeId === 'string' ? res.worktreeId : ''))
      if (!id) {
        throw new Error('orca worktree create did not return a worktree id')
      }
      return { workspaceId: id, workspacePath: typeof worktree?.path === 'string' ? worktree.path : undefined }
    }
  }
}

export function configSummary(
  paths: RevivePaths,
  config: ReviveConfig,
  exists: boolean,
  source: ReviveConfigSummary['source'] = exists ? 'file' : 'defaults'
): ReviveConfigSummary {
  return {
    path: paths.configFile,
    exists,
    source,
    auto_save: config.auto_save,
    interval_seconds: config.interval_seconds,
    auto_restore: config.auto_restore,
    restore_commands: config.restore_commands,
    resume_agents: config.resume_agents,
    agent_restore_mode: agentRestoreMode(config),
    match_program_basename: config.match_program_basename,
    retention: config.retention,
    excludedRootCount: config.exclude_roots.length,
    allowed_programs: [...config.allowed_programs],
    agent_launchers: [...config.agent_launchers]
  }
}

export function resolveWorkspaceSelector(
  runtime: RuntimeStateSnapshot,
  selector: string | undefined
): LiveWorkspaceSummary | null {
  return selector === undefined ? runtime.workspaces[0] ?? null : selectWorkspace(runtime.workspaces, selector)
}

function mergeObservedAgents(
  runtime: RuntimeStateSnapshot,
  persisted: Map<string, ObservedAgentSession>
): RuntimeStateSnapshot {
  const merged = new Map<string, ObservedAgentSession>()
  for (const [k, v] of persisted) {
    if (v.state !== 'done') merged.set(k, { ...v, cached: true })
  }
  for (const item of runtime.observedAgents) {
    const existing = merged.get(item.terminalId)
    if (!existing || existing.cached || item.updatedAt >= existing.updatedAt) merged.set(item.terminalId, item)
  }
  return {
    ...runtime,
    observedAgents: [...merged.values()]
  }
}

export async function getReviveStatus(params: {
  pageSize?: number
  snapshotSelector?: string
  paths: RevivePaths
  runtime: RuntimeStateSnapshot | null
  config?: ReviveConfig
  configError?: string
  configExists?: boolean
  configSource?: ReviveConfigSummary['source']
  binPath?: string | null
  env?: NodeJS.ProcessEnv
  homeDir?: string
}): Promise<ReviveStatusResult> {
  const loaded = params.config
    ? { config: params.config, exists: Boolean(params.configExists), fileKeys: [], error: params.configError }
    : inspectConfigFile(params.paths.configFile)
  const page = listSnapshotPage(params.paths, null, params.pageSize ?? 20)
  const inspected = displayedSnapshot(params.paths, page, params.snapshotSelector)
  const protection = inspectProtection(params.paths)
  const latest = inspected.snapshot
  let journal: ReturnType<typeof loadJournal> | undefined
  let recovery: ReviveStatusResult['recovery']
  try {
    journal = loadJournal(params.paths)
    recovery = {
      pending: journal.pending, acknowledgedCount: journal.acknowledgedHistory.length,
      ...(journal.reports ? { reports: journal.reports } : {}),
      ...(journal.reportsWarning ? { reportsWarning: journal.reportsWarning } : {})
    }
  } catch (err) {
    recovery = { pending: null, acknowledgedCount: 0, error: (err as Error).message }
  }
  const spaces = listNamedSpaces(params.paths)
  const hookRecords = loadPaneHookRecords(params.paths)
  const emptyRuntime: RuntimeStateSnapshot = params.runtime ?? {
    runtimeId: 'offline',
    workspaces: [],
    terminals: [],
    visualLayouts: [],
    observedAgents: [],
    historySessions: []
  }

  const visible = captureRuntime(emptyRuntime, loaded.config.exclude_roots, hookRecords)
  const install = inspectHookStatus(
    params.binPath !== undefined ? params.binPath : resolveReviveBinary(params.env, params.homeDir),
    params.env,
    params.homeDir
  )
  const powerShellStartup = Boolean(install.support?.powerShellStartup)
  const promptReady = powerShellStartup && install.shells.some(s => s.shell === 'pwsh' && s.state === 'installed') &&
    Boolean(emptyRuntime.daemonGenerationId?.startsWith('daemon-v1:')) && !emptyRuntime.agentListIncomplete
  const preview = previewRestore({
    snapshot: latest,
    runtime: emptyRuntime,
    config: loaded.config,
    mode: 'rehydrate',
    journal,
    hookRecords
  })

  return {
    ...(protection ? { protection } : {}),
    ...(latest ? { readiness: assessReadiness(permittedSnapshot(latest, loaded.config.exclude_roots), loaded.config, {
      scope: params.snapshotSelector && latest.id !== inspected.currentId ? 'selected' : 'latest',
      supported: Boolean(install.support?.sendShellCommand || promptReady),
      wslStartup: powerShellStartup && Boolean(emptyRuntime.daemonGenerationId) && !emptyRuntime.agentListIncomplete,
      powerShellStartup,
      pending: Boolean(journal?.pending || recovery.error || inspected.warning),
      configError: Boolean(loaded.error),
      acknowledged: journal ? acknowledgedPaneKeys(journal, latest.id) : undefined,
      destinations: new Map(preview.rows.map(row => [row.key, {
        location: row.locationState ?? 'unknown', available: Boolean(row.targetHandle), unavailable: row.destinationUnavailable
      }]))
    }) } : {}),
    ...(inspected.warning ? { snapshotWarning: inspected.warning } : {}),
    latest: latest
      ? {
          id: latest.id,
          pinned: Boolean(latest.pinned),
          createdAt: latest.createdAt,
          createdAtMs: latest.createdAtMs,
          runtimeId: latest.runtimeId,
          trigger: latest.trigger,
          summary: latest.summary
        }
      : null,
    snapshots: page.items,
    nextCursor: page.nextCursor,
    panes: preview.rows,
    recovery,
    config: {
      ...configSummary(params.paths, loaded.config, loaded.exists, loaded.error ? 'defaults' : params.configSource),
      excludedPaneCount: visible.excluded, unknownPaneCount: visible.unknown,
      fileKeys: loaded.fileKeys, ...(loaded.error ? { error: loaded.error } : {})
    },
    install,
    spaces: spaces.map((s) => ({
      name: s.name,
      slug: s.slug,
      savedAt: s.savedAt,
      savedAtMs: s.savedAtMs,
      sourceWorktreeId: s.sourceWorktreeId,
      paneCount: s.workspace.panes.length,
      commandPaneCount: s.workspace.panes.filter((p) => Boolean(p.command || p.agent)).length,
      agentPaneCount: s.workspace.panes.filter((p) => Boolean(p.agent)).length
    })),
    workspaces: visible.runtime.workspaces,
    runtimeId: params.runtime?.runtimeId ?? null,
    bootId: emptyRuntime.daemonGenerationId ?? emptyRuntime.runtimeId,
    lockBusy: isLockHeld(params.paths)
  }
}

// Compare what can be restored. Capture timestamps and focus changes are not new recovery points.
function restorableState(snapshot: ReviveSnapshot): string {
  return JSON.stringify(snapshot.workspaces, (key, value) => {
    switch (key) {
      case 'capturedAt':
      case 'retainedFromPrevious':
      case 'active':
      case 'activeTabId':
      case 'activeLeafId':
        return undefined
      default:
        return value
    }
  })
}

export async function performSave(params: {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  trigger: SnapshotTrigger
  force?: boolean
  alreadyDebounced?: boolean
  expectedLatestId?: string | null
  nowMs?: number
}): Promise<{ ok: true; snapshot: ReviveSnapshot; filePath: string } | { ok: false; busy: LockBusyResponse }> {
  const locked = await withOperationLock(params.paths, `save:${params.trigger}`, async () => {
    const journal = loadJournal(params.paths)
    if (journal.pending) {
      throw new RecoveryPendingError(journal.pending)
    }
    const original = params.trigger === 'manual' ? null : loadLatestSnapshot(params.paths)
    if (params.trigger !== 'manual' && params.expectedLatestId !== undefined &&
        (original?.id ?? null) !== params.expectedLatestId) {
      if (!original) throw new Error('Snapshot history changed while sampling. Skipping automatic save.')
      return { snapshot: original, filePath: '' }
    }
    const previous = original && permittedSnapshot(original, params.config.exclude_roots)
    const nowMs = params.nowMs ?? Date.now()
    if (
      params.trigger === 'autosave' &&
      !params.alreadyDebounced &&
      !params.force &&
      previous &&
      nowMs - previous.createdAtMs < params.config.debounce_ms
    ) {
      return { snapshot: previous, filePath: '' }
    }
    const hookRecords = loadPaneHookRecords(params.paths)
    const persistedObserved = params.config.exclude_roots.length ? new Map<string, ObservedAgentSession>() : loadObservedSessions(params.paths)
    const mergedRuntime = mergeObservedAgents(params.runtime, persistedObserved)
    const bootId = mergedRuntime.daemonGenerationId ?? mergedRuntime.runtimeId
    const boot = journal.claims[bootId]
    const claimed = boot?.panes ?? {}
    const awaitingLaunch = new Map<string, string>()
    for (const [key, observation] of Object.entries(boot?.launches ?? {})) {
      const pending = pendingLaunch(observation, mergedRuntime, hookRecords)
      if (!pending) continue
      awaitingLaunch.set(pending.ptyId ?? pending.handle, key)
    }

    const snapshot = buildSnapshotFromInputs({
      runtime: mergedRuntime,
      config: params.config,
      trigger: params.trigger,
      previousSnapshot: previous,
      acknowledgedPreviousKeys: previous ? acknowledgedPaneKeys(journal, previous.id) : undefined,
      hookRecords,
      claimedPanesForRuntime: claimed,
      awaitingLaunch,
      nowMs,
      allowSessionFileLookup: true
    })
    if (params.trigger !== 'manual' && !params.force && previous &&
        original && previous.runtimeId === snapshot.runtimeId && restorableState(original) === restorableState(snapshot)) {
      return { snapshot: previous, filePath: '' }
    }
    const filePath = saveSnapshot(params.paths, snapshot, params.config.retention, previous)
    const activeHandles = new Set(mergedRuntime.terminals.map((t) => t.handle))
    prunePaneHookRecords(params.paths, { activeHandles, nowMs })
    if (persistedObserved.size > 0 && !params.config.exclude_roots.length) {
      saveObservedSessions(params.paths, persistedObserved, { activeHandles })
    }
    return { snapshot, filePath }
  })

  if (!locked.locked) return { ok: false, busy: locked.busy }
  return { ok: true, ...locked.value }
}

export async function performRestore(params: {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  mode: RestoreMode
  executor: RestoreExecutor
  snapshotSelector?: string
  worktreeFilter?: string
  paneKeys?: string[]
  expectedTargets?: ConfirmedPane[]
  onlyUnclaimedForBoot?: boolean
}): Promise<{ ok: true; result: RestoreResult } | { ok: false; busy: LockBusyResponse }> {
  const locked = await withOperationLock(params.paths, `restore:${params.mode}`, async () => {
    const snapshot = loadSnapshotBySelector(params.paths, params.snapshotSelector)
    if (!snapshot) {
      throw new Error(
        params.snapshotSelector
          ? `Snapshot not found: ${params.snapshotSelector}`
          : 'No snapshot found yet. Run save first.'
      )
    }
    const hookRecords = loadPaneHookRecords(params.paths)
    return runRestore({
      paths: params.paths,
      snapshot,
      runtime: params.runtime,
      config: params.config,
      mode: params.mode,
      executor: params.executor,
      worktreeFilter: params.worktreeFilter,
      paneKeys: params.paneKeys,
      expectedTargets: params.expectedTargets,
      hookRecords,
      onlyUnclaimedForBoot: params.onlyUnclaimedForBoot
    })
  })

  if (!locked.locked) return { ok: false, busy: locked.busy }
  return { ok: true, result: locked.value }
}

export async function performSaveSpace(params: {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  name: string
  worktreeSelector?: string
}): Promise<NamedSpace> {
  const hookRecords = loadPaneHookRecords(params.paths)
  const persistedObserved = params.config.exclude_roots.length ? new Map<string, ObservedAgentSession>() : loadObservedSessions(params.paths)
  const mergedRuntime = mergeObservedAgents(params.runtime, persistedObserved)
  const target = resolveWorkspaceSelector(mergedRuntime, params.worktreeSelector)
  if (!target) {
    throw new Error(
      params.worktreeSelector
        ? `Workspace not found: ${params.worktreeSelector}`
        : 'No active workspace found.'
    )
  }
  const snapshot = buildSnapshotFromInputs({
    runtime: mergedRuntime,
    config: params.config,
    trigger: 'manual',
    hookRecords,
    allowSessionFileLookup: true
  })
  const ws = snapshot.workspaces.find((w) => w.worktreeId === target.id)
  if (!ws) {
    throw new Error(`Workspace "${target.name}" has no capturable state.`)
  }
  const nowMs = Date.now()
  const space: NamedSpace = {
    schemaVersion: 1,
    name: params.name.trim(),
    slug: spaceSlug(params.name),
    savedAt: new Date(nowMs).toISOString(),
    savedAtMs: nowMs,
    sourceWorktreeId: ws.worktreeId,
    workspace: ws
  }
  const lock = withOperationLockSync(params.paths, 'space-save', () => saveNamedSpace(params.paths, space))
  if (!lock.locked) throw new Error('Another Revive operation is in progress. Try again after it finishes.')
  return { ...space, slug: basename(lock.value, '.json') }
}

export function performPreviewSpace(params: {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  name: string
}): RestorePreviewResult {
  const space = loadNamedSpace(params.paths, params.name)
  if (!space) throw new Error(`Named space not found: ${params.name}`)
  const fakeSnapshot: ReviveSnapshot = {
    schemaVersion: 1,
    id: `space:${space.slug}`,
    createdAt: space.savedAt,
    createdAtMs: space.savedAtMs,
    runtimeId: params.runtime.runtimeId,
    trigger: 'manual',
    workspaces: [space.workspace],
    summary: {
      workspaceCount: 1,
      paneCount: space.workspace.panes.length,
      commandPaneCount: space.workspace.panes.filter((p) => Boolean(p.command || p.agent)).length,
      agentPaneCount: space.workspace.panes.filter((p) => Boolean(p.agent)).length
    }
  }
  return previewRestore({
    snapshot: fakeSnapshot,
    runtime: params.runtime,
    config: params.config,
    mode: 'recreate',
    journal: loadJournal(params.paths),
    hookRecords: loadPaneHookRecords(params.paths)
  })
}

type CopyOptions = {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  targetWorktreeId?: string
  newWorktreeName?: string
  paneHandles?: string[]
  expectedPlanId?: string
}

type CopyResult = { ok: true; report: MigrationReport } | { ok: false; busy: LockBusyResponse }

export async function performOpenSpace(params: CopyOptions & {
  executor: RestoreExecutor
  name: string
  dryRun?: boolean
}): Promise<CopyResult> {
  const open = () => {
    const space = loadNamedSpace(params.paths, params.name)
    if (!space) throw new Error(`Named space not found: ${params.name}`)
    return openNamedSpace({ ...params, space })
  }
  if (params.dryRun) return { ok: true, report: await open() }
  const locked = await withOperationLock(params.paths, `space-open:${params.name}`, open)
  if (!locked.locked) return { ok: false, busy: locked.busy }
  return { ok: true, report: locked.value }
}

export function performDeleteSpace(paths: RevivePaths, name: string): boolean {
  const lock = withOperationLockSync(paths, 'space-delete', () => deleteNamedSpace(paths, name))
  if (!lock.locked) throw new Error('Another Revive operation is in progress. Try again after it finishes.')
  return lock.value
}

type CloneOptions = CopyOptions & { sourceSelector?: string; only?: string[] }

function captureCloneSource(params: CloneOptions) {
  const hookRecords = loadPaneHookRecords(params.paths)
  const persistedObserved = params.config.exclude_roots.length ? new Map<string, ObservedAgentSession>() : loadObservedSessions(params.paths)
  const mergedRuntime = mergeObservedAgents(params.runtime, persistedObserved)
  const target = resolveWorkspaceSelector(mergedRuntime, params.sourceSelector)
  if (!target) {
    throw new Error(
      params.sourceSelector
        ? `Source workspace not found: ${params.sourceSelector}`
        : 'No source workspace found.'
    )
  }
  const snapshot = buildSnapshotFromInputs({
    runtime: mergedRuntime,
    config: params.config,
    trigger: 'manual',
    hookRecords,
    allowSessionFileLookup: true
  })
  const sourceWs = snapshot.workspaces.find((w) => w.worktreeId === target.id)
  if (!sourceWs) {
    throw new Error(`No capturable panes found for workspace "${target.name}".`)
  }
  return { runtime: mergedRuntime, sourceWorkspace: sourceWs }
}

export function performPlanClone(params: CloneOptions): MigrationReport {
  return planClone({ ...params, ...captureCloneSource(params) })
}

export async function performApplyClone(params: CloneOptions & { executor: RestoreExecutor }): Promise<CopyResult> {
  const locked = await withOperationLock(params.paths, 'clone', () =>
    applyClone({ ...params, ...captureCloneSource(params) })
  )
  if (!locked.locked) return { ok: false, busy: locked.busy }
  return { ok: true, report: locked.value }
}

export function performAcknowledgeRecovery(paths: RevivePaths, generation: string) {
  const lock = withOperationLockSync(paths, 'recovery-acknowledge', () => acknowledgeRecovery(paths, generation))
  if (!lock.locked) throw new Error('Another Revive operation is in progress. Try again after it finishes.')
  return lock.value
}

export function performReleaseProtection(paths: RevivePaths, selector: string) {
  const lock = withOperationLockSync(paths, 'snapshot-release', () => releaseProtection(paths, selector))
  if (!lock.locked) throw new Error('Another Revive operation is in progress. Try again after it finishes.')
  return lock.value
}

export function performPinSnapshot(paths: RevivePaths, selector: string, pinned: boolean) {
  const lock = withOperationLockSync(paths, 'snapshot-pin', () => setSnapshotPinned(paths, selector, pinned))
  if (!lock.locked) throw new Error('Another Revive operation is in progress. Try again after it finishes.')
  return lock.value
}

export async function performDeleteSnapshot(
  paths: RevivePaths,
  selector: string
): Promise<
  | { ok: true; deleted: boolean; deletedId: string | null; nextLatestId: string | null }
  | { ok: false; busy: LockBusyResponse }
> {
  const locked = await withOperationLock(paths, 'snapshot-delete', () => deleteSnapshot(paths, selector))
  if (!locked.locked) return { ok: false, busy: locked.busy }
  return { ok: true, ...locked.value }
}

export function handleHookEvent(params: {
  shell?: 'pwsh'
  wsl?: WslContext
  argv?: string[]
  excludeRoots?: readonly string[]
  worktreePath?: string
  paths: RevivePaths
  handle: string
  paneKey?: string
  ptyId?: string
  worktreeId?: string
  cwd: string
  phase: 'start' | 'end'
  command?: string
  exitCode?: number | null
  runtimeId?: string
  envHints?: Record<string, string>
  launchers?: ReviveConfig['agent_launchers']
}): void {
  if (params.wsl) {
    if (params.shell || !validWsl(params.wsl) || !guestDirectory(params.cwd) ||
        (params.phase === 'start' && !validWslArgv(params.argv)) ||
        wslPolicy(params.wsl, params.worktreePath, params.cwd, params.excludeRoots ?? []) !== 'allow') return
  } else if (capturePolicy(params.worktreePath, params.cwd, params.excludeRoots ?? []) !== 'allow') return
  const nowIso = new Date().toISOString()
  if (params.phase === 'end' && (params.exitCode === 129 || params.exitCode === 137 || params.exitCode === 143)) {
    return
  }
  const powerShell = params.shell === 'pwsh'
  if (powerShell && params.phase === 'start' && !validPowerShellArgv(params.argv)) return
  const tokens = params.phase === 'end' ? [] : powerShell || params.wsl ? params.argv! :
    params.command ? splitCommandLine(params.command.trim()) : []
  const command = powerShell || params.wsl ? powerShellCommand(tokens) : params.command
  const invocation = tokens.length ? agentCommand(command, tokens, params.launchers) ??
    (powerShell ? agentCommand(undefined, powerShellAgentArgv(tokens, params.launchers), params.launchers) : null) : null
  const envHints = agentProfileHints(invocation?.argv, params.launchers, params.envHints)
  const recognizedAgent = agentForExecutable(invocation?.executable, params.launchers, envHints)
  const argvAgent = recognizedAgent && invocation
    ? extractAgentSessionFromArgv(invocation.argv, params.launchers, envHints)
    : null

  savePaneHookRecord(params.paths, {
    ...(powerShell ? { shell: 'pwsh' as const } : {}),
    ...(params.wsl ? { wsl: params.wsl } : {}),
    handle: params.handle,
    paneKey: params.paneKey,
    ptyId: params.ptyId,
    worktreeId: params.worktreeId,
    cwd: params.cwd,
    state: params.phase === 'start' ? 'running' : 'idle',
    ...(tokens.length > 0
      ? invocation
        ? {
            executable: invocation.executable,
            argv: [invocation.executable],
            command: invocation.executable,
            ...(recognizedAgent ? { agent: recognizedAgent } : {}),
            ...(argvAgent ? { sessionId: argvAgent.sessionId } : {})
          }
        : { executable: tokens[0], argv: tokens, command }
      : {}),
    ...(envHints ? { envHints } : {}),
    exitCode: params.exitCode ?? null,
    updatedAt: nowIso,
    ...(params.runtimeId ? { runtimeId: params.runtimeId } : {})
  })
}

type HookRehydrateParams = {
  runtime?: RuntimeStateSnapshot
  shell?: string
  queued?: boolean
  readLiveProcesses?: typeof inspectLiveOrcaProcesses
  paths: RevivePaths
  worktreeId?: string
  config: ReviveConfig
  handle: string
  ptyId?: string
  paneKey?: string
  runtimeId: string
  cwd: string
}

export function handleHookRehydrate(params: HookRehydrateParams): string | null {
  if (!params.config.auto_restore || !platformSupport(process.platform, params.shell ?? process.env.SHELL, 'local').sendShellCommand) return null
  const lock = withOperationLockSync(params.paths, 'hook-rehydrate', () => claimHookRelaunch(params))
  return lock.locked ? lock.value : null
}

function claimHookRelaunch(params: HookRehydrateParams): string | null {
  const journal = loadJournal(params.paths)
  if (journal.pending) return null
  const claims = journal.claims[params.runtimeId]?.panes
  if (claims?.[params.handle] || (params.ptyId && claims?.[params.ptyId])) return null
  const latest = loadLatestSnapshot(params.paths)
  const claim = (decision: string, launchKey?: string, savedKey?: string) =>
    markBootPaneClaimed(params.paths, params.runtimeId, params.handle, decision, params.ptyId, launchKey, latest?.id, savedKey)
  if (!latest) return null
  const allPanes = latest.workspaces.flatMap((ws) => ws.panes)
  const allowedWsIds = new Set<string>()
  if (params.worktreeId) {
    allowedWsIds.add(params.worktreeId)
    for (const ws of params.runtime?.workspaces ?? []) {
      if (ws.id === params.worktreeId || ws.rawId === params.worktreeId) {
        allowedWsIds.add(ws.id)
        if (ws.rawId) allowedWsIds.add(ws.rawId)
      }
    }
    for (const ws of latest.workspaces) {
      if (ws.worktreeId === params.worktreeId || ws.rawWorktreeId === params.worktreeId) {
        allowedWsIds.add(ws.worktreeId)
        if (ws.rawWorktreeId) allowedWsIds.add(ws.rawWorktreeId)
      }
    }
  }
  const panes = allPanes
    .filter((pane) => !params.worktreeId || allowedWsIds.has(pane.worktreeId))
    .filter((pane) => !params.ptyId || !pane.ptyId || params.ptyId === pane.ptyId)
  const byPty = params.ptyId ? panes.filter((pane) => pane.ptyId === params.ptyId) : []
  const byHandle = panes.filter((pane) => pane.handle === params.handle)
  const candidates = byPty.length ? byPty : byHandle.length ? byHandle :
    panes.filter((pane) => pane.tabId && pane.leafId && `${pane.tabId}:${pane.leafId}` === params.paneKey)
  if (candidates.length !== 1) return null
  const matched = candidates[0]
  // Do not reserve a skipped command or interfere with agent acknowledgements.
  if (!matched.agent && params.config.restore_commands !== true) return null
  const saved = latest.workspaces.find(w => w.worktreeId === matched.worktreeId)
  const runtime = params.runtime
  if (!saved || !runtime || capturePolicy(saved.worktreePath, matched.cwd, params.config.exclude_roots) !== 'allow' ||
      capturePolicy(saved.worktreePath, params.cwd, params.config.exclude_roots) !== 'allow') return null
  const current = runtime.terminals.filter(t => t.handle === params.handle &&
    [t.worktreeId, t.rawWorktreeId].some(id => id !== undefined &&
      (id === saved.worktreeId || (saved.rawWorktreeId !== undefined && id === saved.rawWorktreeId))))
  if (current.length !== 1 || (runtime.daemonGenerationId && runtime.daemonGenerationId !== params.runtimeId)) return null
  const terminal = current[0]
  const identities = new Set([matched.ptyId, params.ptyId, terminal.ptyId].filter(Boolean))
  if (identities.size > 1 || (matched.ptyId && !terminal.ptyId && !params.ptyId) ||
      locationProbe(runtime)(saved, matched, terminal).state !== 'same') return null
  const acknowledged = acknowledgedPaneKeys(journal, latest.id)
  const key = launchClaim(matched)
  if (matched.autoRestoreBlocked || acknowledged.has(`${matched.worktreeId}::${matched.handle}`) ||
      (key && blockedLaunches(allPanes, acknowledged).has(key))) {
    claim('acknowledged')
    return null
  }
  // A shell cannot see native agent restoration. Leave the pane unclaimed
  // for the worker, which checks Orca after the startup settle interval.
  if (matched.agent) return null
  const decision = buildSinglePaneHookRelaunch(matched, params.config, params.cwd)
  if (!decision.shouldRelaunch || !decision.command) {
    claim('skipped')
    return null
  }
  if (key && claims?.[key]) {
    claim('command-claimed')
    return null
  }
  const processes = params.readLiveProcesses?.() ?? runtime.liveProcesses ?? []
  // Only the candidate lookup is restricted to this PTY. A different tab
  // may have already started the program, even under a changed process title.
  const terminals: LiveTerminalRecord[] = allPanes.filter((pane) => findLiveProcessForTerminal(pane, processes))
  const observation: RuntimeStateSnapshot = {
    ...runtime, runtimeId: params.runtimeId, daemonGenerationId: params.runtimeId,
    terminals: [...runtime.terminals, ...terminals.filter(t => !runtime.terminals.some(live => live.handle === t.handle))],
    liveProcesses: processes
  }
  if (indexActivity(observation, params.config, loadPaneHookRecords(params.paths))(matched)) {
    claim('already-running')
    return null
  }
  claim(params.queued ? 'queued' : 'unverified', key, matched.worktreeId + '::' + matched.handle)
  return decision.command
}
