import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename } from 'node:path'
import {
  extractAgentSessionFromArgv,
  isRecognizedAgentExecutable,
  normalizeAgentName,
  splitCommandLine
} from './agents'
import { buildSnapshotFromInputs, inspectLiveOrcaProcesses } from './capture'
import { inspectHookStatus } from './hooks'
import { resolveDaemonGenerationId, resolveOrcaBinary, resolveReviveBinary, type RevivePaths } from './paths'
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
  deleteNamedSpace,
  deleteSnapshot,
  isBootPaneClaimed,
  isLockHeld,
  listNamedSpaces,
  listSnapshots,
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
  withOperationLock
} from './storage'
import { loadConfigFile } from './toml'
import type {
  LiveTerminalRecord,
  LiveWorkspaceSummary,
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
  readTerminalLayouts(): Promise<{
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
  const { stdout } = await execFileAsync(orcaBin, [...args, '--json'], {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024
  })
  const parsed = JSON.parse(stdout) as { ok?: boolean; result?: Record<string, unknown>; error?: { message?: string } }
  if (parsed && parsed.ok === false) {
    throw new Error(parsed.error?.message || `orca ${args.join(' ')} failed`)
  }
  return (parsed.result ?? parsed) as Record<string, unknown>
}

export function createOrcaCliClient(explicitOrcaBin?: string): OrcaCliClient {
  const orcaBin = resolveOrcaBinary(explicitOrcaBin)
  if (!orcaBin) {
    throw new Error('Could not find the `orca` CLI executable. Set --orca-bin or ORCA_BIN.')
  }

  const readTerminalLayouts = async (): Promise<{
    terminals: LiveTerminalRecord[]
    visualLayouts: RuntimeStateSnapshot['visualLayouts']
  }> => {
    const termRaw = await runOrcaJson(orcaBin, ['terminal', 'list', '--include-visual-layouts'])
    const terminalsRaw = Array.isArray(termRaw.terminals) ? termRaw.terminals : []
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
        runOrcaJson(orcaBin, ['agent', 'list']).catch(() => ({ agents: [] })),
        runOrcaJson(orcaBin, ['worktree', 'list']).catch(() => ({ worktrees: [] }))
      ])

      const metaObj = (statusRaw as { runtime?: { id?: string }; runtimeId?: string })
      const runtimeId =
        metaObj?.runtime?.id ??
        metaObj?.runtimeId ??
        'unknown'

      const { terminals, visualLayouts } = termData

      const termCountByWs = new Map<string, number>()
      for (const term of terminals) {
        termCountByWs.set(term.worktreeId, (termCountByWs.get(term.worktreeId) ?? 0) + 1)
      }

      const wsMap = new Map<string, LiveWorkspaceSummary>()
      const worktreesList = Array.isArray(worktreeRaw.worktrees) ? worktreeRaw.worktrees : []
      for (const wt of worktreesList as Array<Record<string, unknown>>) {
        const id = String(wt.id ?? wt.worktreeId ?? '')
        if (!id) continue
        const path = String(wt.path ?? wt.worktreePath ?? '')
        wsMap.set(id, {
          id,
          name: String(wt.displayName ?? wt.name ?? (path ? basename(path) : id)),
          path,
          branch: typeof wt.branch === 'string' ? wt.branch : null,
          projectId: typeof wt.repoId === 'string' ? wt.repoId : typeof wt.projectId === 'string' ? wt.projectId : null,
          project: typeof wt.repo === 'string' ? wt.repo : typeof wt.project === 'string' ? wt.project : null,
          kind: wt.kind === 'folder' ? 'folder' : 'worktree',
          terminalCount: termCountByWs.get(id) ?? 0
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
            terminalCount: termCountByWs.get(term.worktreeId) ?? 0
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
      for (const item of agentsList as Array<Record<string, unknown>>) {
        if (item.kind === 'chat') continue
        const paneKey = typeof item.paneKey === 'string' ? item.paneKey : ''
        const terminalId = typeof item.terminalHandle === 'string'
          ? item.terminalHandle
          : typeof item.terminalId === 'string'
            ? item.terminalId
            : paneKey
              ? (handleByPaneKey.get(paneKey) ?? '')
              : ''
        if (!terminalId) continue
        observedAgents.push({
          terminalId,
          workspaceId: typeof item.worktreeId === 'string' ? item.worktreeId : null,
          agent: typeof item.agent === 'string' ? item.agent : null,
          sessionId: typeof item.sessionId === 'string'
            ? item.sessionId
            : typeof item.providerSessionId === 'string'
              ? item.providerSessionId
              : null,
          title: typeof item.title === 'string' ? item.title : null,
          state: typeof item.state === 'string' ? item.state : null,
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now()
        })
      }

      const daemonGenerationId = resolveDaemonGenerationId({ fallbackRuntimeId: runtimeId })
      const liveProcesses = inspectLiveOrcaProcesses()

      return {
        runtimeId,
        daemonGenerationId,
        liveProcesses,
        workspaces: [...wsMap.values()],
        terminals,
        visualLayouts,
        observedAgents,
        historySessions: []
      }
    },

    async sendText(terminalId: string, text: string, enter: boolean): Promise<void> {
      const args = ['terminal', 'send', '--terminal', terminalId, '--text', text]
      if (enter) args.push('--enter')
      await runOrcaJson(orcaBin, args)
    },

    async createTerminal(params: { workspaceId: string; title?: string; command?: string }): Promise<{ terminalId: string }> {
      const args = ['terminal', 'create', '--worktree', `id:${params.workspaceId}`, '--keep-open']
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
    }): Promise<{ workspaceId: string }> {
      const args = ['worktree', 'create', '--repo', `id:${params.projectId}`, '--no-parent']
      if (params.name) args.push('--name', params.name)
      if (params.baseBranch) args.push('--base-branch', params.baseBranch)
      if (params.open) args.push('--activate')
      const res = await runOrcaJson(orcaBin, args)
      const worktree = res.worktree as { id?: string } | undefined
      const id = worktree?.id ?? (typeof res.worktreeId === 'string' ? res.worktreeId : '')
      if (!id) {
        throw new Error('orca worktree create did not return a worktree id')
      }
      return { workspaceId: id }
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
    auto_restore: config.auto_restore,
    resume_agents: config.resume_agents,
    match_program_basename: config.match_program_basename,
    retention: config.retention,
    allowed_programs: [...config.allowed_programs],
    agent_launchers: [...config.agent_launchers]
  }
}

export function resolveWorkspaceSelector(
  runtime: RuntimeStateSnapshot,
  selector: string | undefined
): LiveWorkspaceSummary | null {
  if (!selector) return runtime.workspaces[0] ?? null
  const clean = selector.startsWith('id:') ? selector.slice(3)
    : selector.startsWith('path:') ? selector.slice(5)
      : selector.startsWith('name:') ? selector.slice(5)
        : selector.startsWith('branch:') ? selector.slice(7)
          : selector
  return runtime.workspaces.find(
    (w) =>
      w.id === clean ||
      w.path === clean ||
      w.name === clean ||
      w.branch === clean ||
      w.branch === `refs/heads/${clean}`
  ) ?? null
}

function mergeObservedAgents(
  runtime: RuntimeStateSnapshot,
  persisted: Map<string, ObservedAgentSession>
): RuntimeStateSnapshot {
  const merged = new Map<string, ObservedAgentSession>()
  for (const [k, v] of persisted.entries()) merged.set(k, v)
  for (const item of runtime.observedAgents) {
    const existing = merged.get(item.terminalId)
    if (!existing || item.updatedAt >= existing.updatedAt || (item.sessionId && !existing.sessionId)) {
      merged.set(item.terminalId, {
        ...existing,
        ...item,
        sessionId: item.sessionId ?? existing?.sessionId ?? null
      })
    }
  }
  return {
    ...runtime,
    observedAgents: [...merged.values()]
  }
}

export async function getReviveStatus(params: {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot | null
  config?: ReviveConfig
  configExists?: boolean
  configSource?: ReviveConfigSummary['source']
  binPath?: string | null
  env?: NodeJS.ProcessEnv
  homeDir?: string
}): Promise<ReviveStatusResult> {
  const loaded = params.config
    ? { config: params.config, exists: Boolean(params.configExists) }
    : loadConfigFile(params.paths.configFile)
  const latest = loadLatestSnapshot(params.paths)
  const snapshots = listSnapshots(params.paths)
  const journal = loadJournal(params.paths)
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

  const preview = previewRestore({
    snapshot: latest,
    runtime: emptyRuntime,
    config: loaded.config,
    mode: 'rehydrate',
    hookRecords
  })

  return {
    latest: latest
      ? {
          id: latest.id,
          createdAt: latest.createdAt,
          createdAtMs: latest.createdAtMs,
          runtimeId: latest.runtimeId,
          trigger: latest.trigger,
          summary: latest.summary
        }
      : null,
    snapshots: snapshots.map(({ snapshot }) => ({
      id: snapshot.id,
      createdAt: snapshot.createdAt,
      createdAtMs: snapshot.createdAtMs,
      trigger: snapshot.trigger,
      paneCount: snapshot.summary.paneCount,
      commandPaneCount: snapshot.summary.commandPaneCount,
      agentPaneCount: snapshot.summary.agentPaneCount
    })),
    panes: preview.rows,
    recovery: {
      pending: journal.pending,
      acknowledgedCount: journal.acknowledgedHistory.length
    },
    config: configSummary(params.paths, loaded.config, loaded.exists, params.configSource),
    install: inspectHookStatus(
      params.binPath !== undefined ? params.binPath : resolveReviveBinary(params.env, params.homeDir),
      params.env,
      params.homeDir
    ),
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
    workspaces: emptyRuntime.workspaces,
    runtimeId: params.runtime?.runtimeId ?? null,
    lockBusy: isLockHeld(params.paths)
  }
}

export async function performSave(params: {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  trigger: SnapshotTrigger
  force?: boolean
  nowMs?: number
}): Promise<{ ok: true; snapshot: ReviveSnapshot; filePath: string } | { ok: false; busy: LockBusyResponse }> {
  const locked = await withOperationLock(params.paths, `save:${params.trigger}`, async () => {
    const journal = loadJournal(params.paths)
    if (journal.pending) {
      throw new RecoveryPendingError(journal.pending)
    }
    const previous = loadLatestSnapshot(params.paths)
    const nowMs = params.nowMs ?? Date.now()
    if (
      params.trigger === 'autosave' &&
      !params.force &&
      previous &&
      nowMs - previous.createdAtMs < params.config.debounce_ms
    ) {
      return { snapshot: previous, filePath: '' }
    }
    const hookRecords = loadPaneHookRecords(params.paths)
    const persistedObserved = loadObservedSessions(params.paths)
    const mergedRuntime = mergeObservedAgents(params.runtime, persistedObserved)
    const bootId = mergedRuntime.daemonGenerationId ?? mergedRuntime.runtimeId
    const claimed = journal.claims[bootId]?.panes ?? {}

    const snapshot = buildSnapshotFromInputs({
      runtime: mergedRuntime,
      config: params.config,
      trigger: params.trigger,
      previousSnapshot: previous,
      hookRecords,
      claimedPanesForRuntime: claimed,
      nowMs,
      allowSessionFileLookup: true
    })
    const filePath = saveSnapshot(params.paths, snapshot, params.config.retention)
    const activeHandles = new Set(mergedRuntime.terminals.map((t) => t.handle))
    prunePaneHookRecords(params.paths, { activeHandles, nowMs })
    if (persistedObserved.size > 0) {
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
  const persistedObserved = loadObservedSessions(params.paths)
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
    slug: params.name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''),
    savedAt: new Date(nowMs).toISOString(),
    savedAtMs: nowMs,
    sourceWorktreeId: ws.worktreeId,
    workspace: ws
  }
  saveNamedSpace(params.paths, space)
  return space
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
    mode: 'recreate'
  })
}

export async function performOpenSpace(params: {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  executor: RestoreExecutor
  name: string
  targetWorktreeId?: string
  newWorktreeName?: string
  dryRun?: boolean
}): Promise<{ ok: true; report: MigrationReport } | { ok: false; busy: LockBusyResponse }> {
  const space = loadNamedSpace(params.paths, params.name)
  if (!space) throw new Error(`Named space not found: ${params.name}`)

  if (params.dryRun) {
    const report = await openNamedSpace({
      paths: params.paths,
      space,
      runtime: params.runtime,
      config: params.config,
      executor: params.executor,
      targetWorktreeId: params.targetWorktreeId,
      newWorktreeName: params.newWorktreeName,
      dryRun: true
    })
    return { ok: true, report }
  }

  const locked = await withOperationLock(params.paths, `space-open:${space.slug}`, () =>
    openNamedSpace({
      paths: params.paths,
      space,
      runtime: params.runtime,
      config: params.config,
      executor: params.executor,
      targetWorktreeId: params.targetWorktreeId,
      newWorktreeName: params.newWorktreeName,
      dryRun: false
    })
  )
  if (!locked.locked) return { ok: false, busy: locked.busy }
  return { ok: true, report: locked.value }
}

export function performDeleteSpace(paths: RevivePaths, name: string): boolean {
  return deleteNamedSpace(paths, name)
}

export function performPlanClone(params: {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  sourceSelector?: string
  targetWorktreeId?: string
  newWorktreeName?: string
  only?: string[]
}): MigrationReport {
  const hookRecords = loadPaneHookRecords(params.paths)
  const persistedObserved = loadObservedSessions(params.paths)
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
  return planClone({
    paths: params.paths,
    sourceWorkspace: sourceWs,
    runtime: mergedRuntime,
    config: params.config,
    targetWorktreeId: params.targetWorktreeId,
    newWorktreeName: params.newWorktreeName,
    only: params.only
  })
}

export async function performApplyClone(params: {
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  executor: RestoreExecutor
  sourceSelector?: string
  targetWorktreeId?: string
  newWorktreeName?: string
  only?: string[]
}): Promise<{ ok: true; report: MigrationReport } | { ok: false; busy: LockBusyResponse }> {
  const locked = await withOperationLock(params.paths, 'clone', async () => {
    const hookRecords = loadPaneHookRecords(params.paths)
    const persistedObserved = loadObservedSessions(params.paths)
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
    return applyClone({
      paths: params.paths,
      sourceWorkspace: sourceWs,
      runtime: mergedRuntime,
      config: params.config,
      executor: params.executor,
      targetWorktreeId: params.targetWorktreeId,
      newWorktreeName: params.newWorktreeName,
      only: params.only
    })
  })
  if (!locked.locked) return { ok: false, busy: locked.busy }
  return { ok: true, report: locked.value }
}

export function performAcknowledgeRecovery(paths: RevivePaths, generation: string) {
  return acknowledgeRecovery(paths, generation)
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
}): void {
  const nowIso = new Date().toISOString()
  if (params.phase === 'end' && (params.exitCode === 129 || params.exitCode === 137 || params.exitCode === 143)) {
    return
  }
  const tokens = params.command ? splitCommandLine(params.command.trim()) : []
  const argvAgent = params.phase === 'start' && tokens.length > 0 ? extractAgentSessionFromArgv(tokens) : null
  const recognizedAgent =
    params.phase === 'start' && tokens.length > 0
      ? (argvAgent?.agent ?? normalizeAgentName(tokens[0]))
      : null
  const isAgentExe =
    params.phase === 'start' &&
    tokens.length > 0 &&
    (Boolean(recognizedAgent) || isRecognizedAgentExecutable(tokens[0]))

  savePaneHookRecord(params.paths, {
    handle: params.handle,
    paneKey: params.paneKey,
    ptyId: params.ptyId,
    worktreeId: params.worktreeId,
    cwd: params.cwd,
    state: params.phase === 'start' ? 'running' : 'idle',
    ...(params.phase === 'start' && tokens.length > 0
      ? isAgentExe
        ? {
            executable: tokens[0],
            argv: [tokens[0]],
            command: tokens[0],
            ...(recognizedAgent ? { agent: recognizedAgent } : {}),
            ...(argvAgent ? { sessionId: argvAgent.sessionId } : {})
          }
        : { executable: tokens[0], argv: tokens, command: params.command }
      : {}),
    ...(params.envHints ? { envHints: params.envHints } : {}),
    exitCode: params.exitCode ?? null,
    updatedAt: nowIso,
    ...(params.runtimeId ? { runtimeId: params.runtimeId } : {})
  })
}

function markHookBootClaimed(
  paths: RevivePaths,
  runtimeId: string,
  handle: string,
  ptyId: string | undefined,
  decision: string
): void {
  if (ptyId) {
    markBootPaneClaimed(paths, runtimeId, ptyId, decision)
  }
  if (!ptyId || handle !== ptyId) {
    markBootPaneClaimed(paths, runtimeId, handle, decision)
  }
}

export function handleHookRehydrate(params: {
  paths: RevivePaths
  config: ReviveConfig
  handle: string
  ptyId?: string
  paneKey?: string
  runtimeId: string
  cwd: string
}): string | null {
  if (!params.config.auto_restore) return null
  const journal = loadJournal(params.paths)
  if (journal.pending) return null
  if (
    (params.ptyId && isBootPaneClaimed(params.paths, params.runtimeId, params.ptyId)) ||
    isBootPaneClaimed(params.paths, params.runtimeId, params.handle)
  ) {
    return null
  }
  const latest = loadLatestSnapshot(params.paths)
  if (!latest) {
    markHookBootClaimed(params.paths, params.runtimeId, params.handle, params.ptyId, 'no-snapshot')
    return null
  }
  let matched = null
  // Priority 1: ptyId persists across daemon loss.
  if (params.ptyId) {
    for (const ws of latest.workspaces) {
      const found = ws.panes.find((p) => p.ptyId === params.ptyId)
      if (found) {
        matched = found
        break
      }
    }
  }
  // Priority 2: handle.
  if (!matched) {
    for (const ws of latest.workspaces) {
      const found = ws.panes.find((p) => p.handle === params.handle)
      if (found) {
        matched = found
        break
      }
    }
  }
  // Priority 3: tabId:leafId paneKey.
  if (!matched && params.paneKey && params.paneKey.includes(':')) {
    const [tabId, leafId] = params.paneKey.split(':')
    for (const ws of latest.workspaces) {
      const found = ws.panes.find((p) => p.tabId === tabId && p.leafId === leafId)
      if (found) {
        matched = found
        break
      }
    }
  }
  if (!matched) {
    markHookBootClaimed(params.paths, params.runtimeId, params.handle, params.ptyId, 'no-saved-pane')
    return null
  }
  const decision = buildSinglePaneHookRelaunch(matched, params.config, params.cwd)
  markHookBootClaimed(
    params.paths,
    params.runtimeId,
    params.handle,
    params.ptyId,
    decision.shouldRelaunch ? 'relaunched' : 'skipped'
  )
  return decision.shouldRelaunch ? (decision.command ?? null) : null
}
