import { fileURLToPath } from 'node:url'
import type { HostParams } from 'orca/host'
import type { Disposable, JsonValue, OrcaWorkerApi } from 'orca/worker'
import { buildSnapshotFromInputs, inspectLiveOrcaProcesses } from './core/capture'
import {
  createOrcaCliClient,
  getReviveStatus,
  performAcknowledgeRecovery,
  performApplyClone,
  performDeleteSnapshot,
  performDeleteSpace,
  performOpenSpace,
  performPlanClone,
  performPreviewSpace,
  performRestore,
  performSave,
  performSaveSpace
} from './core/engine'
import { installCliAndHooks } from './core/install-cli'
import { resolveDaemonGenerationId, resolvePaths, sanitizeSlug } from './core/paths'
import { previewRestore, type RestoreExecutor } from './core/restore'
import {
  listNamedSpaces,
  listSnapshots,
  loadJournal,
  loadLatestSnapshot,
  loadObservedSessions,
  loadSnapshotBySelector,
  markBootPaneClaimed,
  MAX_OBSERVED_SESSIONS,
  pruneObservedSessionEntries,
  saveObservedSessions
} from './core/storage'
import { DEFAULT_CONFIG, loadConfigFile } from './core/toml'
import type {
  LiveTerminalRecord,
  LiveWorkspaceSummary,
  MigrationReport,
  NamedSpace,
  ObservedAgentSession,
  PendingRecovery,
  RestoreMode,
  RestorePreviewResult,
  RestoreResult,
  ReviveConfig,
  ReviveSnapshot,
  ReviveStatusResult,
  RuntimeStateSnapshot
} from './core/types'

const OBSERVED_KEY = 'observed_sessions'
const FIXTURE_KEY = '__check_fixture__'

type CheckFixture = {
  runtimeId?: string
  status: ReviveStatusResult
  snapshots?: ReviveSnapshot[]
  spaces?: NamedSpace[]
  pending?: PendingRecovery | null
  clonePlan?: MigrationReport
}

let activeDisposables: Disposable[] = []
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let debounceSeq = 0
let bootAutoRestoreTimer: ReturnType<typeof setTimeout> | null = null
let activeFixtureState: CheckFixture | null = null

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function mergeConfigWithSettings(
  fileConfig: ReviveConfig,
  settings: Record<string, JsonValue>
): ReviveConfig {
  const allowedStr = typeof settings.allowedPrograms === 'string' ? settings.allowedPrograms : ''
  const parsedAllowed = allowedStr
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  return {
    ...fileConfig,
    auto_save:
      fileConfig.auto_save !== DEFAULT_CONFIG.auto_save
        ? fileConfig.auto_save
        : typeof settings.autoSave === 'boolean'
          ? settings.autoSave
          : fileConfig.auto_save,
    auto_restore:
      fileConfig.auto_restore !== DEFAULT_CONFIG.auto_restore
        ? fileConfig.auto_restore
        : typeof settings.autoRestore === 'boolean'
          ? settings.autoRestore
          : fileConfig.auto_restore,
    resume_agents:
      fileConfig.resume_agents !== DEFAULT_CONFIG.resume_agents
        ? fileConfig.resume_agents
        : typeof settings.resumeAgents === 'boolean'
          ? settings.resumeAgents
          : fileConfig.resume_agents,
    match_program_basename:
      fileConfig.match_program_basename !== DEFAULT_CONFIG.match_program_basename
        ? fileConfig.match_program_basename
        : typeof settings.matchProgramBasename === 'boolean'
          ? settings.matchProgramBasename
          : fileConfig.match_program_basename,
    retention:
      fileConfig.retention !== DEFAULT_CONFIG.retention
        ? fileConfig.retention
        : typeof settings.retention === 'number' &&
            Number.isInteger(settings.retention) &&
            settings.retention >= 1
          ? settings.retention
          : fileConfig.retention,
    allowed_programs:
      fileConfig.allowed_programs.length > 0 ? fileConfig.allowed_programs : parsedAllowed
  }
}

async function readFixture(orca: OrcaWorkerApi): Promise<CheckFixture | null> {
  if (activeFixtureState) return activeFixtureState
  try {
    const raw = await orca.storage.get(FIXTURE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'status' in raw) {
      activeFixtureState = cloneJson(raw as unknown as CheckFixture)
      return activeFixtureState
    }
  } catch {
    // Ignore when storage is unavailable.
  }
  return null
}

async function readObservedFromStorage(orca: OrcaWorkerApi): Promise<ObservedAgentSession[]> {
  try {
    const stored = await orca.storage.get(OBSERVED_KEY)
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      return Object.values(stored as Record<string, unknown>)
        .filter((v): v is ObservedAgentSession => Boolean(v && typeof v === 'object' && 'terminalId' in v))
    }
  } catch {
    // Ignore storage read errors.
  }
  return []
}

async function recordObservedSession(orca: OrcaWorkerApi, entry: ObservedAgentSession): Promise<void> {
  let existingEntries: ObservedAgentSession[] = []
  try {
    const existing = await orca.storage.get(OBSERVED_KEY)
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      existingEntries = Object.values(existing as Record<string, unknown>)
        .filter((v): v is ObservedAgentSession => Boolean(v && typeof v === 'object' && 'terminalId' in v))
    }
  } catch {
    existingEntries = []
  }
  const pruned = pruneObservedSessionEntries([...existingEntries, entry], {
    maxEntries: MAX_OBSERVED_SESSIONS
  })
  const mapObj: Record<string, JsonValue> = {}
  for (const item of pruned) {
    mapObj[item.terminalId] = item as unknown as JsonValue
  }
  try {
    await orca.storage.set(OBSERVED_KEY, mapObj)
  } catch {
    // Ignore if storage:own is not granted in a test override.
  }

  // Mirror into shared state dir for CLI visibility when not in fixture mode.
  const fixture = await readFixture(orca)
  if (!fixture) {
    try {
      const paths = resolvePaths()
      const disk = loadObservedSessions(paths)
      disk.set(entry.terminalId, entry)
      saveObservedSessions(paths, disk, { maxEntries: MAX_OBSERVED_SESSIONS })
    } catch {
      // Ignore filesystem errors in restricted environments.
    }
  }
}

async function resolveFocusedWorkspaceId(orca: OrcaWorkerApi): Promise<string | null> {
  if (!orca.host.has('workspace.readContext')) return null
  try {
    const ctx = await orca.host.call('workspace.readContext')
    return ctx?.workspaceId ?? null
  } catch {
    return null
  }
}

async function readRuntimeFromHost(orca: OrcaWorkerApi): Promise<RuntimeStateSnapshot> {
  const fixture = await readFixture(orca)
  const [wsRes, observedAgents, histRaw, cliLayouts] = await Promise.all([
    orca.host.call('workspace.list', { includeStatus: true }),
    readObservedFromStorage(orca),
    orca.host.has('agent.listSessions')
      ? orca.host.call('agent.listSessions', { limit: 100 }).catch(() => ({ sessions: [] }))
      : Promise.resolve({ sessions: [] }),
    !fixture
      ? createOrcaCliClient().readTerminalLayouts().catch(() => null)
      : Promise.resolve(null)
  ])

  const workspaces: LiveWorkspaceSummary[] = wsRes.workspaces.map((ws) => ({
    id: ws.id,
    name: ws.name,
    path: ws.path,
    branch: ws.branch,
    projectId: ws.projectId ?? null,
    project: ws.project ?? null,
    kind: ws.kind,
    terminalCount: ws.status?.terminalCount ?? 0
  }))

  const observedMap = new Map(observedAgents.map((a) => [a.terminalId, a]))
  const perWorkspace = await Promise.all(
    wsRes.workspaces.map(async (ws) => {
      const termPromise = orca.host.call('terminal.list', { workspaceId: ws.id }).catch(() => null)
      const agentPromise =
        orca.api.minor >= 10
          ? orca.host.call('agents.list', { workspaceId: ws.id }).catch(() => null)
          : Promise.resolve(null)
      const [termList, agentRes] = await Promise.all([termPromise, agentPromise])
      const wsTerminals: LiveTerminalRecord[] = termList
        ? termList.terminals.map((term) => ({
            handle: term.id,
            worktreeId: ws.id,
            worktreePath: ws.path,
            branch: ws.branch,
            title: term.title,
            connected: true,
            writable: true,
            executionHostId: ws.hostId
          }))
        : []
      const wsAgents = (agentRes?.agents ?? []).map((agent) => ({ wsId: ws.id, agent }))
      return { wsTerminals, wsAgents }
    })
  )

  const terminals: LiveTerminalRecord[] = []
  for (const item of perWorkspace) {
    terminals.push(...item.wsTerminals)
    for (const { wsId, agent } of item.wsAgents) {
      if (!agent.terminalId) continue
      observedMap.set(agent.terminalId, {
        terminalId: agent.terminalId,
        workspaceId: wsId,
        agent: agent.agent,
        sessionId: agent.sessionId ?? observedMap.get(agent.terminalId)?.sessionId ?? null,
        title: agent.title,
        state: agent.state,
        updatedAt: agent.stateStartedAt
      })
    }
  }

  // On Host API < 1.10, agents.list ignores workspaceId so fetch once globally.
  if (orca.api.minor < 10) {
    try {
      const agentRes = await orca.host.call('agents.list')
      const ownerByTerm = new Map(terminals.map((t) => [t.handle, t.worktreeId]))
      for (const agent of agentRes.agents) {
        if (!agent.terminalId) continue
        observedMap.set(agent.terminalId, {
          terminalId: agent.terminalId,
          workspaceId: ownerByTerm.get(agent.terminalId) ?? null,
          agent: agent.agent,
          sessionId: agent.sessionId ?? observedMap.get(agent.terminalId)?.sessionId ?? null,
          title: agent.title,
          state: agent.state,
          updatedAt: agent.stateStartedAt
        })
      }
    } catch {
      // Ignore if agent:read is unavailable.
    }
  }

  const historySessions: RuntimeStateSnapshot['historySessions'] = histRaw.sessions.map((s) => ({
    sessionId: s.sessionId,
    agent: s.agent,
    title: s.title,
    workspaceId: s.workspaceId,
    branch: s.branch,
    updatedAt: s.updatedAt,
    running: s.running
  }))

  const cliTermByHandle = new Map(
    (cliLayouts?.terminals ?? []).map((t) => [t.handle, t])
  )
  const enrichedTerminals: LiveTerminalRecord[] = terminals.map((term) => {
    const cli = cliTermByHandle.get(term.handle)
    if (!cli) return term
    return {
      ...term,
      ...(cli.ptyId ? { ptyId: cli.ptyId } : {}),
      ...(cli.incarnationId ? { incarnationId: cli.incarnationId } : {}),
      ...(cli.tabId ? { tabId: cli.tabId } : {}),
      ...(cli.leafId ? { leafId: cli.leafId } : {}),
      ...(cli.agentIdentity !== undefined ? { agentIdentity: cli.agentIdentity } : {})
    }
  })

  const hostWorkspaceIds = new Set(workspaces.map((w) => w.id))
  const visualLayouts = (cliLayouts?.visualLayouts ?? []).filter((l) =>
    hostWorkspaceIds.has(l.worktreeId)
  )

  if (!fixture && observedMap.size > 0) {
    const activeHandles =
      enrichedTerminals.length > 0 ? new Set(enrichedTerminals.map((t) => t.handle)) : undefined
    const pruned = pruneObservedSessionEntries([...observedMap.values()], {
      activeHandles,
      maxEntries: MAX_OBSERVED_SESSIONS
    })
    const mapObj: Record<string, JsonValue> = {}
    for (const item of pruned) {
      mapObj[item.terminalId] = item as unknown as JsonValue
    }
    try {
      await orca.storage.set(OBSERVED_KEY, mapObj)
    } catch {
      // Ignore if storage:own is unavailable.
    }
    try {
      const paths = resolvePaths()
      const disk = loadObservedSessions(paths)
      for (const item of pruned) {
        const existing = disk.get(item.terminalId)
        if (!existing || item.updatedAt >= existing.updatedAt || (item.sessionId && !existing.sessionId)) {
          disk.set(item.terminalId, {
            ...existing,
            ...item,
            sessionId: item.sessionId ?? existing?.sessionId ?? null
          })
        }
      }
      saveObservedSessions(paths, disk, { activeHandles, maxEntries: MAX_OBSERVED_SESSIONS })
    } catch {
      // Ignore filesystem errors in restricted environments.
    }
  }

  return {
    runtimeId: 'orca-worker',
    daemonGenerationId: resolveDaemonGenerationId({ fallbackRuntimeId: 'orca-worker' }),
    liveProcesses: inspectLiveOrcaProcesses(),
    workspaces,
    terminals: enrichedTerminals,
    visualLayouts,
    observedAgents: [...observedMap.values()],
    historySessions
  }
}

function createWorkerExecutor(orca: OrcaWorkerApi): RestoreExecutor {
  return {
    async sendText(terminalId: string, text: string, enter: boolean): Promise<void> {
      await orca.host.call('terminal.sendText', { terminalId, text, enter })
    },
    async createTerminal(params: { workspaceId: string; title?: string; command?: string }) {
      const res = await orca.host.call('terminal.create', params)
      return { terminalId: res.terminalId }
    },
    async splitTerminal(params: {
      terminalId: string
      direction: 'horizontal' | 'vertical'
      command?: string
    }): Promise<{ terminalId: string }> {
      try {
        return await createOrcaCliClient().splitTerminal(params)
      } catch {
        // Fall back to creating a terminal in the owning workspace when CLI split is unavailable.
        const wsRes = await orca.host.call('workspace.list', { includeStatus: false })
        for (const ws of wsRes.workspaces) {
          try {
            const termList = await orca.host.call('terminal.list', { workspaceId: ws.id })
            if (termList.terminals.some((t) => t.id === params.terminalId)) {
              const res = await orca.host.call('terminal.create', {
                workspaceId: ws.id,
                command: params.command
              })
              return { terminalId: res.terminalId }
            }
          } catch {
            // Skip inaccessible workspace while searching for owning terminal.
          }
        }
        throw new Error(`Cannot split terminal ${params.terminalId}: owning workspace not found.`)
      }
    },
    async resumeAgent(params: { workspaceId: string; agent: string; sessionId: string }) {
      return orca.host.call('agent.resume', {
        workspaceId: params.workspaceId,
        agent: params.agent as HostParams<'agent.resume'>['agent'],
        sessionId: params.sessionId
      })
    },
    async createWorkspace(params: { projectId: string; name?: string; baseBranch?: string; open?: boolean }) {
      const res = await orca.host.call('workspace.create', params)
      return { workspaceId: res.workspaceId }
    }
  }
}

async function notify(orca: OrcaWorkerApi, title: string, body: string): Promise<void> {
  if (!orca.host.has('notifications.show')) return
  try {
    await orca.host.call('notifications.show', { title, body })
  } catch {
    // Ignore notification errors in headless environments.
  }
}

async function updateStatusBar(orca: OrcaWorkerApi, status: ReviveStatusResult): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  try {
    if (status.recovery.pending) {
      await orca.host.call('statusBar.update', {
        id: 'revive-status',
        text: 'Revive!',
        icon: 'warning',
        tone: 'danger',
        tooltip: `Revive — recovery pending (${status.recovery.pending.generation})`
      })
      return
    }
    const count = status.latest?.summary.commandPaneCount ?? 0
    await orca.host.call('statusBar.update', {
      id: 'revive-status',
      text: count > 0 ? `Revive (${count})` : 'Revive',
      icon: 'refresh',
      tone: count > 0 ? 'accent' : 'neutral',
      tooltip: status.latest
        ? `Revive — ${count} of ${status.latest.summary.paneCount} panes saved`
        : 'Revive — no snapshot saved yet'
    })
  } catch {
    // Ignore status bar update failure in headless test environments.
  }
}

async function loadEffectiveConfig(orca: OrcaWorkerApi): Promise<{
  config: ReviveConfig
  exists: boolean
  source: 'file' | 'defaults' | 'settings'
}> {
  const paths = resolvePaths()
  let fileConfig: ReviveConfig = {
    ...DEFAULT_CONFIG,
    allowed_programs: [],
    agent_extra_args: {},
    agent_launchers: []
  }
  let exists = false
  try {
    const loaded = loadConfigFile(paths.configFile)
    fileConfig = loaded.config
    exists = loaded.exists
  } catch (err) {
    orca.log(`Config load warning: ${err instanceof Error ? err.message : String(err)}`)
  }
  let settings: Record<string, JsonValue> = {}
  try {
    const res = await orca.settings.get()
    settings = res
  } catch {
    settings = {}
  }
  const hasSettingsOverride =
    settings.autoSave === true ||
    settings.autoRestore === true ||
    (typeof settings.allowedPrograms === 'string' && settings.allowedPrograms.trim().length > 0) ||
    settings.matchProgramBasename === true ||
    settings.resumeAgents === false ||
    (typeof settings.retention === 'number' && settings.retention !== DEFAULT_CONFIG.retention)
  return {
    config: mergeConfigWithSettings(fileConfig, settings),
    exists,
    source: exists ? 'file' : hasSettingsOverride ? 'settings' : 'defaults'
  }
}

function fixtureConfig(fixture: CheckFixture): ReviveConfig {
  return {
    ...DEFAULT_CONFIG,
    auto_save: fixture.status.config.auto_save,
    auto_restore: fixture.status.config.auto_restore,
    resume_agents: fixture.status.config.resume_agents,
    match_program_basename: fixture.status.config.match_program_basename,
    retention: fixture.status.config.retention,
    allowed_programs: [...fixture.status.config.allowed_programs],
    agent_launchers: [...fixture.status.config.agent_launchers]
  }
}

function buildStatusForSnapshot(
  base: ReviveStatusResult,
  snapshot: ReviveSnapshot | null
): ReviveStatusResult {
  if (!snapshot) return { ...base, latest: null, panes: [] }
  return {
    ...base,
    latest: {
      id: snapshot.id,
      createdAt: snapshot.createdAt,
      createdAtMs: snapshot.createdAtMs,
      runtimeId: snapshot.runtimeId,
      trigger: snapshot.trigger,
      summary: snapshot.summary
    }
  }
}

async function computeStatus(
  orca: OrcaWorkerApi,
  snapshotId?: string,
  preloadedRuntime?: RuntimeStateSnapshot | null
): Promise<ReviveStatusResult> {
  const fixture = await readFixture(orca)
  if (fixture) {
    if (snapshotId && fixture.snapshots) {
      const selected = fixture.snapshots.find((s) => s.id === snapshotId)
      if (selected) {
        return cloneJson(buildStatusForSnapshot(fixture.status, selected))
      }
    }
    return cloneJson(fixture.status)
  }

  const paths = resolvePaths()
  const { config, exists, source } = await loadEffectiveConfig(orca)
  const runtime =
    preloadedRuntime !== undefined
      ? preloadedRuntime
      : await readRuntimeFromHost(orca).catch(() => null)
  const status = await getReviveStatus({
    paths,
    runtime,
    config,
    configExists: exists,
    configSource: source
  })

  if (snapshotId) {
    const selected = loadSnapshotBySelector(paths, snapshotId)
    if (selected) {
      const preview = previewRestore({
        snapshot: selected,
        runtime: runtime ?? {
          runtimeId: 'offline',
          workspaces: [],
          terminals: [],
          visualLayouts: [],
          observedAgents: [],
          historySessions: []
        },
        config,
        mode: 'rehydrate'
      })
      status.latest = {
        id: selected.id,
        createdAt: selected.createdAt,
        createdAtMs: selected.createdAtMs,
        runtimeId: selected.runtimeId,
        trigger: selected.trigger,
        summary: selected.summary
      }
      status.panes = preview.rows
    }
  }

  const focusedWorkspaceId = await resolveFocusedWorkspaceId(orca)
  if (focusedWorkspaceId) {
    status.focusedWorkspaceId = focusedWorkspaceId
  }

  return status
}

async function emitChanged(orca: OrcaWorkerApi, status: ReviveStatusResult): Promise<void> {
  orca.panels.post('revive.changed', status)
  await updateStatusBar(orca, status)
}

function scheduleDebouncedSave(orca: OrcaWorkerApi): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  const seq = ++debounceSeq
  void (async () => {
    const fixture = await readFixture(orca)
    if (fixture || seq !== debounceSeq) return
    const { config } = await loadEffectiveConfig(orca)
    if (!config.auto_save || seq !== debounceSeq) return
    const delayMs = Math.max(0, config.debounce_ms)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (seq !== debounceSeq) return
      void (async () => {
        if (await readFixture(orca)) return
        const { config: activeConfig } = await loadEffectiveConfig(orca)
        if (!activeConfig.auto_save || seq !== debounceSeq) return
        const paths = resolvePaths()
        const runtime = await readRuntimeFromHost(orca)
        const res = await performSave({ paths, runtime, config: activeConfig, trigger: 'autosave', force: true })
        if (res.ok && res.filePath) {
          const status = await computeStatus(orca, undefined, runtime)
          await emitChanged(orca, status)
        }
      })().catch((err) => {
        orca.log(`Autosave skipped: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, delayMs)
  })().catch((err) => {
    orca.log(`Autosave scheduling skipped: ${err instanceof Error ? err.message : String(err)}`)
  })
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  activeFixtureState = null
  activeDisposables = []

  // Initial status bar sync (never touches disk when __check_fixture__ is seeded).
  const initialStatus = await computeStatus(orca).catch(() => null)
  if (initialStatus) {
    await updateStatusBar(orca, initialStatus)
  }

  // Schedule once-per-boot auto_restore when enabled (never in fixture mode).
  const fixture = await readFixture(orca)
  if (!fixture) {
    try {
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const journal = loadJournal(paths)
      if (config.auto_restore && !journal.pending && loadLatestSnapshot(paths)) {
        const settleMs = Math.max(0, config.settle_ms)
        bootAutoRestoreTimer = setTimeout(() => {
          bootAutoRestoreTimer = null
          void (async () => {
            if (await readFixture(orca)) return
            const activePaths = resolvePaths()
            const { config: activeConfig } = await loadEffectiveConfig(orca)
            if (!activeConfig.auto_restore) return
            if (loadJournal(activePaths).pending) return
            if (!loadLatestSnapshot(activePaths)) return
            const runtime = await readRuntimeFromHost(orca)
            const bootId = runtime.daemonGenerationId ?? runtime.runtimeId
            const executor = createWorkerExecutor(orca)
            const res = await performRestore({
              paths: activePaths,
              runtime,
              config: activeConfig,
              mode: 'rehydrate',
              executor,
              onlyUnclaimedForBoot: true
            })
            if (!res.ok) return
            if (res.result.failed === 0) {
              const latestJournal = loadJournal(activePaths)
              const claimed = latestJournal.claims[bootId]?.panes ?? {}
              for (const term of runtime.terminals) {
                if (term.ptyId && !claimed[term.ptyId]) {
                  markBootPaneClaimed(activePaths, bootId, term.ptyId, 'boot_seen')
                }
                if (!claimed[term.handle]) {
                  markBootPaneClaimed(activePaths, bootId, term.handle, 'boot_seen')
                }
              }
            }
            const nextStatus = await computeStatus(
              orca,
              undefined,
              res.result.executed === 0 ? runtime : undefined
            )
            await emitChanged(orca, nextStatus)
          })().catch((err) => {
            orca.log(`Auto-restore skipped: ${err instanceof Error ? err.message : String(err)}`)
          })
        }, settleMs)
      }
    } catch (err) {
      orca.log(`Auto-restore scheduling skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Event subscriptions.
  activeDisposables.push(
    orca.events.on('agent.status.changed', async (payload) => {
      if (payload.terminalId) {
        await recordObservedSession(orca, {
          terminalId: payload.terminalId,
          workspaceId: payload.workspaceListId ?? payload.workspaceId,
          sessionId: payload.sessionId ?? null,
          title: payload.title ?? null,
          state: payload.state,
          updatedAt: payload.receivedAt
        })
      }
      scheduleDebouncedSave(orca)
    })
  )

  activeDisposables.push(
    orca.events.on('workspace.created', async () => {
      scheduleDebouncedSave(orca)
    })
  )

  activeDisposables.push(
    orca.events.on('workspace.removed', async () => {
      scheduleDebouncedSave(orca)
    })
  )

  activeDisposables.push(
    orca.events.on('workspace.changed', async () => {
      // Passive observation only; avoid noisy writes on tab switch.
    })
  )

  activeDisposables.push(
    orca.settings.onDidChange(() => {
      void (async () => {
        const nextStatus = await computeStatus(orca)
        await emitChanged(orca, nextStatus)
      })().catch((err) => {
        orca.log(`Settings refresh skipped: ${err instanceof Error ? err.message : String(err)}`)
      })
    })
  )

  // Panel request handlers.
  activeDisposables.push(
    orca.panels.handle('revive.status', async (input) => {
      const status = await computeStatus(orca, input?.snapshotId)
      await updateStatusBar(orca, status)
      return status
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.save', async () => {
      const fixture = await readFixture(orca)
      if (fixture) {
        if (fixture.status.recovery.pending) {
          const err = new Error(
            `Recovery pending (${fixture.status.recovery.pending.generation}). Acknowledge it before saving.`
          ) as Error & { code: string }
          err.code = 'conflict'
          throw err
        }
        const nowMs = Date.now()
        const snapId = `snap-fixture-${nowMs}`
        fixture.status.latest = {
          id: snapId,
          createdAt: new Date(nowMs).toISOString(),
          createdAtMs: nowMs,
          runtimeId: fixture.runtimeId ?? 'fixture',
          trigger: 'manual',
          summary: {
            workspaceCount: fixture.status.workspaces.length,
            paneCount: fixture.status.panes.length,
            commandPaneCount: fixture.status.panes.filter((p) => p.decision !== 'nothing_to_relaunch').length,
            agentPaneCount: fixture.status.panes.filter((p) => Boolean(p.agent)).length
          }
        }
        fixture.status.snapshots.unshift({
          id: snapId,
          createdAt: fixture.status.latest.createdAt,
          createdAtMs: nowMs,
          trigger: 'manual',
          paneCount: fixture.status.latest.summary.paneCount,
          commandPaneCount: fixture.status.latest.summary.commandPaneCount,
          agentPaneCount: fixture.status.latest.summary.agentPaneCount
        })
        const nextStatus = cloneJson(fixture.status)
        await emitChanged(orca, nextStatus)
        return {
          status: nextStatus,
          snapshotId: snapId,
          message: `Saved snapshot ${snapId}`
        }
      }

      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      const res = await performSave({ paths, runtime, config, trigger: 'manual' })
      if (!res.ok) {
        const err = new Error('Another orca-revive operation is already running.') as Error & { code: string }
        err.code = 'conflict'
        throw err
      }
      const nextStatus = await computeStatus(orca, undefined, runtime)
      await emitChanged(orca, nextStatus)
      return {
        status: nextStatus,
        snapshotId: res.snapshot.id,
        message: `Saved ${res.snapshot.summary.commandPaneCount} of ${res.snapshot.summary.paneCount} panes.`
      }
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.snapshot.delete', async ({ snapshotId }) => {
      const trimmed = snapshotId.trim()
      if (!trimmed) {
        const err = new Error('Snapshot ID is required.') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const fixture = await readFixture(orca)
      if (fixture) {
        const before = fixture.status.snapshots.length
        fixture.status.snapshots = fixture.status.snapshots.filter((s) => s.id !== trimmed)
        const deleted = fixture.status.snapshots.length < before
        if (deleted && fixture.status.latest?.id === trimmed) {
          if (fixture.status.snapshots.length > 0) {
            const next = fixture.status.snapshots[0]
            fixture.status.latest = {
              id: next.id,
              createdAt: next.createdAt,
              createdAtMs: next.createdAtMs,
              runtimeId: fixture.runtimeId ?? 'fixture',
              trigger: next.trigger,
              summary: {
                workspaceCount: fixture.status.workspaces.length,
                paneCount: next.paneCount,
                commandPaneCount: next.commandPaneCount,
                agentPaneCount: next.agentPaneCount
              }
            }
          } else {
            fixture.status.latest = null
            fixture.status.panes = []
          }
        }
        const nextStatus = cloneJson(fixture.status)
        await emitChanged(orca, nextStatus)
        return { deleted, deletedId: deleted ? trimmed : null, status: nextStatus }
      }
      const paths = resolvePaths()
      const res = await performDeleteSnapshot(paths, trimmed)
      if (!res.ok) {
        const err = new Error('Another orca-revive operation is already running.') as Error & { code: string }
        err.code = 'conflict'
        throw err
      }
      const nextStatus = await computeStatus(orca)
      await emitChanged(orca, nextStatus)
      return { deleted: res.deleted, deletedId: res.deletedId, status: nextStatus }
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.preview', async (input) => {
      const fixture = await readFixture(orca)
      const mode: RestoreMode = input?.mode ?? 'rehydrate'
      if (fixture) {
        return {
          snapshotId: fixture.status.latest?.id ?? null,
          createdAt: fixture.status.latest?.createdAt ?? null,
          mode,
          rows: cloneJson(fixture.status.panes),
          counts: {
            total: fixture.status.panes.length,
            willRelaunch: fixture.status.panes.filter((p) => p.decision === 'will_relaunch').length,
            willResumeAgent: fixture.status.panes.filter((p) => p.decision === 'will_resume_agent').length,
            notAllowed: fixture.status.panes.filter((p) => p.decision === 'not_allowed').length,
            paneBusy: fixture.status.panes.filter((p) => p.decision === 'pane_busy').length,
            paneMissing: fixture.status.panes.filter((p) => p.decision === 'pane_missing').length,
            nothingToRelaunch: fixture.status.panes.filter((p) => p.decision === 'nothing_to_relaunch').length
          }
        }
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      const snapshot = loadSnapshotBySelector(paths, input?.snapshotId)
      return previewRestore({
        snapshot,
        runtime,
        config,
        mode,
        worktreeFilter: input?.worktreeFilter
      })
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.restore', async ({ mode, snapshotId, worktreeFilter }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        if (fixture.status.recovery.pending) {
          const err = new Error(
            `Recovery pending (${fixture.status.recovery.pending.generation}). Acknowledge it first.`
          ) as Error & { code: string }
          err.code = 'conflict'
          throw err
        }
        const actionable = fixture.status.panes.filter(
          (p) => p.decision === 'will_relaunch' || p.decision === 'will_resume_agent'
        )
        const result: RestoreResult = {
          mode,
          generation: 'gen-fixture-1',
          snapshotId: snapshotId ?? fixture.status.latest?.id ?? 'snap-fixture',
          executed: actionable.length,
          skipped: fixture.status.panes.length - actionable.length,
          failed: 0,
          outcomes: actionable.map((row) => ({
            targetKey: row.key,
            handle: row.targetHandle ?? row.handle,
            worktreeId: row.worktreeId,
            command: row.command,
            status: mode === 'rehydrate' ? 'sent' : 'created',
            detail: 'fixture restore',
            updatedAt: new Date().toISOString()
          }))
        }
        const nextStatus = cloneJson(fixture.status)
        await emitChanged(orca, nextStatus)
        return { result, status: nextStatus }
      }

      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      const executor = createWorkerExecutor(orca)
      const res = await performRestore({
        paths,
        runtime,
        config,
        mode,
        executor,
        snapshotSelector: snapshotId,
        worktreeFilter
      })
      if (!res.ok) {
        const err = new Error('Another orca-revive operation is already running.') as Error & { code: string }
        err.code = 'conflict'
        throw err
      }
      const nextStatus = await computeStatus(
        orca,
        undefined,
        res.result.executed === 0 ? runtime : undefined
      )
      await emitChanged(orca, nextStatus)
      return { result: res.result, status: nextStatus }
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.recovery.ack', async ({ generation }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        if (!fixture.status.recovery.pending || fixture.status.recovery.pending.generation !== generation) {
          const err = new Error(`Pending generation mismatch: ${generation}`) as Error & { code: string }
          err.code = 'conflict'
          throw err
        }
        fixture.status.recovery.pending = null
        fixture.status.recovery.acknowledgedCount += 1
        const nextStatus = cloneJson(fixture.status)
        await emitChanged(orca, nextStatus)
        return { status: nextStatus, acknowledged: generation }
      }
      const paths = resolvePaths()
      performAcknowledgeRecovery(paths, generation)
      const nextStatus = await computeStatus(orca)
      await emitChanged(orca, nextStatus)
      return { status: nextStatus, acknowledged: generation }
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.space.save', async ({ name, worktreeId }) => {
      const trimmed = name.trim()
      if (!trimmed) {
        const err = new Error('Space name is required.') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const fixture = await readFixture(orca)
      if (fixture) {
        const nowMs = Date.now()
        const slug = sanitizeSlug(trimmed)
        const fixtureWsId =
          worktreeId ?? fixture.status.focusedWorkspaceId ?? fixture.status.workspaces[0]?.id ?? 'ws-1'
        const fixtureWs = fixture.status.workspaces.find((w) => w.id === fixtureWsId) ?? fixture.status.workspaces[0]
        const space: NamedSpace = {
          schemaVersion: 1,
          name: trimmed,
          slug,
          savedAt: new Date(nowMs).toISOString(),
          savedAtMs: nowMs,
          sourceWorktreeId: fixtureWsId,
          workspace: {
            worktreeId: fixtureWsId,
            worktreePath: fixtureWs?.path ?? '/workspace',
            name: trimmed,
            branch: 'main',
            panes: []
          }
        }
        fixture.status.spaces = [
          {
            name: trimmed,
            slug,
            savedAt: space.savedAt,
            savedAtMs: nowMs,
            sourceWorktreeId: space.sourceWorktreeId,
            paneCount: fixture.status.panes.length,
            commandPaneCount: fixture.status.panes.filter((p) => Boolean(p.command)).length,
            agentPaneCount: fixture.status.panes.filter((p) => Boolean(p.agent)).length
          },
          ...fixture.status.spaces.filter((s) => s.slug !== slug)
        ]
        const nextStatus = cloneJson(fixture.status)
        await emitChanged(orca, nextStatus)
        return { space, status: nextStatus }
      }

      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      const effectiveWorktreeId = worktreeId || (await resolveFocusedWorkspaceId(orca)) || undefined
      const space = await performSaveSpace({
        paths,
        runtime,
        config,
        name: trimmed,
        worktreeSelector: effectiveWorktreeId
      })
      const nextStatus = await computeStatus(orca, undefined, runtime)
      await emitChanged(orca, nextStatus)
      return { space, status: nextStatus }
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.space.preview', async ({ name }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        return {
          snapshotId: `space:${sanitizeSlug(name)}`,
          createdAt: new Date().toISOString(),
          mode: 'recreate' as const,
          rows: cloneJson(fixture.status.panes),
          counts: {
            total: fixture.status.panes.length,
            willRelaunch: fixture.status.panes.filter((p) => p.decision === 'will_relaunch').length,
            willResumeAgent: fixture.status.panes.filter((p) => p.decision === 'will_resume_agent').length,
            notAllowed: fixture.status.panes.filter((p) => p.decision === 'not_allowed').length,
            paneBusy: 0,
            paneMissing: 0,
            nothingToRelaunch: 0
          }
        }
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      return performPreviewSpace({ paths, runtime, config, name })
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.space.open', async ({ name, targetWorktreeId, newWorktreeName, dryRun }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const report: MigrationReport = {
          sourceWorktreeId: fixture.status.workspaces[0]?.id ?? 'ws-1',
          targetWorktreeId,
          targetName: newWorktreeName,
          newWorktree: Boolean(newWorktreeName),
          dryRun: Boolean(dryRun),
          rows: [
            {
              id: sanitizeSlug(name),
              sourceWorktreeId: fixture.status.workspaces[0]?.id ?? 'ws-1',
              sourceName: name,
              tabCount: 1,
              paneCount: 2,
              agentCount: 1,
              action: 'create' as const,
              notes: []
            }
          ],
          warnings: [],
          applied: dryRun ? null : 1,
          totalToCreate: 1
        }
        return { report, status: cloneJson(fixture.status) }
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      const executor = createWorkerExecutor(orca)
      const effectiveTargetId =
        targetWorktreeId || (!newWorktreeName ? ((await resolveFocusedWorkspaceId(orca)) ?? runtime.workspaces[0]?.id) : undefined)
      const res = await performOpenSpace({
        paths,
        runtime,
        config,
        executor,
        name,
        targetWorktreeId: effectiveTargetId,
        newWorktreeName,
        dryRun
      })
      if (!res.ok) {
        const err = new Error('Another orca-revive operation is already running.') as Error & { code: string }
        err.code = 'conflict'
        throw err
      }
      const nextStatus = await computeStatus(orca)
      await emitChanged(orca, nextStatus)
      return { report: res.report, status: nextStatus }
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.space.delete', async ({ name }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const slug = sanitizeSlug(name)
        const before = fixture.status.spaces.length
        fixture.status.spaces = fixture.status.spaces.filter((s) => s.slug !== slug)
        const nextStatus = cloneJson(fixture.status)
        await emitChanged(orca, nextStatus)
        return { deleted: fixture.status.spaces.length < before, status: nextStatus }
      }
      const paths = resolvePaths()
      const deleted = performDeleteSpace(paths, name)
      const nextStatus = await computeStatus(orca)
      await emitChanged(orca, nextStatus)
      return { deleted, status: nextStatus }
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.clone.plan', async ({ sourceWorktreeId, targetWorktreeId, newWorktreeName }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        if (fixture.clonePlan) return cloneJson(fixture.clonePlan)
        const src = fixture.status.workspaces.find((w) => w.id === sourceWorktreeId) ?? fixture.status.workspaces[0]
        const report: MigrationReport = {
          sourceWorktreeId: src?.id ?? 'ws-1',
          targetWorktreeId,
          targetName: newWorktreeName,
          newWorktree: Boolean(newWorktreeName),
          dryRun: true,
          rows: [
            {
              id: src?.id ?? 'ws-1',
              sourceWorktreeId: src?.id ?? 'ws-1',
              sourceName: src?.name ?? 'Workspace',
              tabCount: 2,
              paneCount: 3,
              agentCount: 1,
              action: 'create',
              notes: ['Source agents stay live; copied agents resume by exact session ID.']
            }
          ],
          warnings: [],
          applied: null,
          totalToCreate: 1
        }
        return report
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      return performPlanClone({
        paths,
        runtime,
        config,
        sourceSelector: sourceWorktreeId,
        targetWorktreeId,
        newWorktreeName
      })
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.clone.apply', async ({ sourceWorktreeId, targetWorktreeId, newWorktreeName }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const plan = fixture.clonePlan ?? {
          sourceWorktreeId: sourceWorktreeId ?? 'ws-1',
          targetWorktreeId,
          targetName: newWorktreeName,
          newWorktree: Boolean(newWorktreeName),
          dryRun: false,
          rows: [
            {
              id: sourceWorktreeId ?? 'ws-1',
              sourceWorktreeId: sourceWorktreeId ?? 'ws-1',
              sourceName: fixture.status.workspaces[0]?.name ?? 'Workspace',
              tabCount: 2,
              paneCount: 3,
              agentCount: 1,
              action: 'create' as const,
              notes: []
            }
          ],
          warnings: [],
          applied: 1,
          totalToCreate: 1
        }
        const nextStatus = cloneJson(fixture.status)
        await emitChanged(orca, nextStatus)
        return {
          report: { ...cloneJson(plan), dryRun: false, applied: plan.totalToCreate },
          status: nextStatus
        }
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      const executor = createWorkerExecutor(orca)
      const res = await performApplyClone({
        paths,
        runtime,
        config,
        executor,
        sourceSelector: sourceWorktreeId,
        targetWorktreeId,
        newWorktreeName
      })
      if (!res.ok) {
        const err = new Error('Another orca-revive operation is already running.') as Error & { code: string }
        err.code = 'conflict'
        throw err
      }
      const nextStatus = await computeStatus(orca)
      await emitChanged(orca, nextStatus)
      return { report: res.report, status: nextStatus }
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.terminal.focus', async ({ terminalId }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        return { focused: true }
      }
      return orca.host.call('terminal.focus', { terminalId })
    })
  )

  activeDisposables.push(
    orca.panels.handle('revive.install.setup', async (input) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        fixture.status.install = {
          binPath: '~/.local/bin/orca-revive',
          shells: fixture.status.install.shells.map((s) =>
            !input?.shell || s.shell === input.shell ? { ...s, state: 'installed' as const } : s
          )
        }
        const nextStatus = cloneJson(fixture.status)
        await emitChanged(orca, nextStatus)
        return {
          binPath: '~/.local/bin/orca-revive',
          binAction: 'linked' as const,
          configCreated: !fixture.status.config.exists,
          hooks: nextStatus.install.shells
            .filter((s) => !input?.shell || s.shell === input.shell)
            .map((s) => ({ shell: s.shell, rcPath: s.rcPath, action: 'install' })),
          status: nextStatus
        }
      }
      const repoRoot = fileURLToPath(new URL('..', import.meta.url))
      const installed = installCliAndHooks({
        repoRoot,
        shells: input?.shell ? [input.shell] : undefined
      })
      const nextStatus = await computeStatus(orca)
      await emitChanged(orca, nextStatus)
      return {
        binPath: installed.binPath,
        binAction: installed.binAction,
        configCreated: installed.configCreated,
        hooks: installed.hooks.map((h) => ({ shell: h.shell, rcPath: h.rcPath, action: h.action })),
        status: nextStatus
      }
    })
  )

  // Command palette commands.
  activeDisposables.push(
    orca.commands.register('revive.inspectStatus', async () => {
      const status = await computeStatus(orca)
      await updateStatusBar(orca, status)
      if (status.recovery.pending) {
        return `Recovery pending: ${status.recovery.pending.generation} (${status.recovery.pending.state})`
      }
      if (!status.latest) {
        return 'Revive: No snapshot saved yet.'
      }
      return `Revive: ${status.latest.summary.commandPaneCount} of ${status.latest.summary.paneCount} panes with a command (${status.latest.summary.agentPaneCount} agent).`
    })
  )

  activeDisposables.push(
    orca.commands.register('revive.saveNow', async () => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const msg = `Saved snapshot (${fixture.status.panes.length} panes).`
        await notify(orca, 'Revive', msg)
        return msg
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      const res = await performSave({ paths, runtime, config, trigger: 'manual' })
      if (!res.ok) return 'Another orca-revive operation is in progress.'
      const status = await computeStatus(orca, undefined, runtime)
      await emitChanged(orca, status)
      const msg = `Saved snapshot ${res.snapshot.id} (${res.snapshot.summary.commandPaneCount}/${res.snapshot.summary.paneCount} commands).`
      await notify(orca, 'Revive', msg)
      return msg
    })
  )

  activeDisposables.push(
    orca.commands.register('revive.relaunchIdle', async () => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const msg = `Relaunched ${fixture.status.panes.filter((p) => p.decision === 'will_relaunch' || p.decision === 'will_resume_agent').length} idle pane(s).`
        await notify(orca, 'Revive', msg)
        return msg
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      const executor = createWorkerExecutor(orca)
      const res = await performRestore({ paths, runtime, config, mode: 'rehydrate', executor })
      if (!res.ok) return 'Another orca-revive operation is in progress.'
      const status = await computeStatus(
        orca,
        undefined,
        res.result.executed === 0 ? runtime : undefined
      )
      await emitChanged(orca, status)
      const msg = `Relaunched ${res.result.executed} pane(s), skipped ${res.result.skipped}, failed ${res.result.failed}.`
      await notify(orca, 'Revive', msg)
      return msg
    })
  )

  activeDisposables.push(
    orca.commands.register('revive.acknowledgeRecovery', async () => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const pending = fixture.status.recovery.pending
        if (!pending) return 'No pending recovery.'
        fixture.status.recovery.pending = null
        fixture.status.recovery.acknowledgedCount += 1
        await emitChanged(orca, cloneJson(fixture.status))
        return `Acknowledged recovery ${pending.generation}.`
      }
      const paths = resolvePaths()
      const journal = loadJournal(paths)
      if (!journal.pending) return 'No pending recovery.'
      const gen = journal.pending.generation
      performAcknowledgeRecovery(paths, gen)
      const status = await computeStatus(orca)
      await emitChanged(orca, status)
      return `Acknowledged recovery ${gen}.`
    })
  )

  activeDisposables.push(
    orca.commands.register('revive.saveSpace', async (args) => {
      const argName = typeof args === 'string' && args.trim() ? args.trim() : null
      const name = argName ?? `space-${new Date().toISOString().slice(0, 10)}`
      const fixture = await readFixture(orca)
      if (fixture) {
        return `Saved space "${name}".`
      }
      const ctx = await orca.host.call('workspace.readContext')
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca)
      const space = await performSaveSpace({
        paths,
        runtime,
        config,
        name,
        worktreeSelector: ctx?.workspaceId
      })
      const status = await computeStatus(orca, undefined, runtime)
      await emitChanged(orca, status)
      return `Saved space "${space.name}" (${space.workspace.panes.length} panes).`
    })
  )

  activeDisposables.push(
    orca.commands.register('revive.installCli', async () => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const msg = 'Installed orca-revive CLI and shell hook (fixture).'
        await notify(orca, 'Revive', msg)
        return msg
      }
      const repoRoot = fileURLToPath(new URL('..', import.meta.url))
      const installed = installCliAndHooks({ repoRoot })
      const status = await computeStatus(orca)
      await emitChanged(orca, status)
      const msg = `CLI ${installed.binAction} at ${installed.binPath}; hooks: ${installed.hooks.map((h) => `${h.shell}:${h.action}`).join(', ')}.`
      await notify(orca, 'Revive', msg)
      return msg
    })
  )

  // Suppress unused import lint if tree-shaken in some tools.
  void buildSnapshotFromInputs
  void listNamedSpaces
  void listSnapshots
  void loadLatestSnapshot
  void fixtureConfig
}

export function deactivate(): void {
  debounceSeq += 1
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (bootAutoRestoreTimer) {
    clearTimeout(bootAutoRestoreTimer)
    bootAutoRestoreTimer = null
  }
  for (const d of activeDisposables) {
    try {
      d.dispose()
    } catch {
      // Ignore disposal errors.
    }
  }
  activeDisposables = []
  activeFixtureState = null
}
