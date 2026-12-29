import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { HostParams, HostResult, PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca/host'
import type { Disposable, JsonValue, OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { sanitizeJsonValue } from './core/json'
import { buildSupportSummary, runDiagnostics, shareDiagnostics } from './core/doctor'
import { compareRetained, compareSnapshots } from './core/compare'
import { captureRuntime, inspectLiveOrcaProcesses } from './core/capture'
import {
  createOrcaCliClient,
  getReviveStatus,
  performAcknowledgeRecovery,
  performApplyClone,
  performDeleteSnapshot,
  performDeleteSpace,
  performOpenSpace,
  performPinSnapshot,
  performReleaseProtection,
  performPlanClone,
  performPreviewSpace,
  performRestore,
  performSave,
  performSaveSpace
} from './core/engine'
import { installCliAndHooks } from './core/install-cli'
import { listenForPowerShell } from './core/pwsh-handoff'
import { changeWslHook, inspectWsl, type WslSetup } from './core/wsl-setup'
import { resolveDaemonGenerationId, resolvePaths, spaceNameKey, spaceSlug } from './core/paths'
import { checkedActions, previewRestore, type RestoreExecutor } from './core/restore'
import {
  isLockHeld,
  loadJournal,
  loadLatestSnapshot,
  listSnapshotPage,
  latestId,
  loadObservedSessions,
  loadPaneHookRecords,
  loadSnapshotBySelector,
  retainedSnapshot,
  MAX_OBSERVED_SESSIONS,
  pruneObservedSessionEntries,
  saveObservedSessions
} from './core/storage'
import { localSupport } from './core/platform'
import { planStages } from './core/stages'
import { recheckLaunch } from './core/verification'
import { DEFAULT_CONFIG, inspectConfigFile, loadConfigFile } from './core/toml'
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
  ReviveConfigSummary,
  ReviveSnapshot,
  ReviveStatusResult,
  RuntimeStateSnapshot
} from './core/types'

const OBSERVED_KEY = 'observed_sessions'
const FIXTURE_KEY = '__check_fixture__'

type CheckFixture = {
  wsl?: WslSetup
  runtimeId?: string
  status: ReviveStatusResult
  snapshots?: ReviveSnapshot[]
  spaces?: NamedSpace[]
  pending?: PendingRecovery | null
  clonePlan?: MigrationReport
}

let activeDisposables: Disposable[] = []
let activeFixtureState: CheckFixture | null = null

export const startupTimeouts = {
  runtimeMs: 4_500,
  statusMs: 2_000,
  focusMs: 1_500,
  historyMs: 4_000,
  cliLayoutMs: 5_000
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
  })
  return Promise.race([
    promise.catch(() => fallback),
    timeout
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function handlePanelRequest<K extends keyof PluginRequests>(
  orca: OrcaWorkerApi,
  name: K,
  handler: (
    input: PluginRequestInput<K>,
    context: PanelRequestContext
  ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>
): Disposable {
  return orca.panels.handle(name, async (input, context) => sanitizeJsonValue(await handler(input, context)))
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function mergeConfigWithSettings(
  file: ReturnType<typeof loadConfigFile>,
  settings: Record<string, JsonValue>
) {
  const config = { ...file.config }
  const settingsKeys: string[] = []
  // Explicit false, [] and numeric defaults are deliberate choices too.
  for (const [key, setting] of [
    ['auto_save', 'autoSave'], ['auto_restore', 'autoRestore'], ['restore_commands', 'restoreCommands'],
    ['resume_agents', 'resumeAgents'], ['match_program_basename', 'matchProgramBasename']
  ] as const) {
    const value = settings[setting]
    if (!file.fileKeys.includes(key) && typeof value === 'boolean' && value !== config[key]) {
      config[key] = value
      settingsKeys.push(key)
    }
  }
  const mode = settings.agentRestoreMode
  if (!file.fileKeys.includes('agent_restore_mode') && (mode === 'orca' || mode === 'manual' || mode === 'fallback') &&
      mode !== config.agent_restore_mode) {
    config.agent_restore_mode = mode
    settingsKeys.push('agent_restore_mode')
  }
  const retention = settings.retention
  if (!file.fileKeys.includes('retention') && typeof retention === 'number' &&
      Number.isInteger(retention) && retention >= 1 && retention !== config.retention) {
    config.retention = retention
    settingsKeys.push('retention')
  }
  if (!file.fileKeys.includes('allowed_programs') && typeof settings.allowedPrograms === 'string') {
    config.allowed_programs = settings.allowedPrograms.split(',').map((s) => s.trim()).filter(Boolean)
    if (config.allowed_programs.length) settingsKeys.push('allowed_programs')
  }
  return { config, settingsKeys }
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

function observationFilter(runtime: RuntimeStateSnapshot | null, roots: readonly string[]) {
  if (!roots.length) return (_entry: ObservedAgentSession) => true
  if (!runtime) return (_entry: ObservedAgentSession) => false
  const allowed = captureRuntime(runtime, roots, loadPaneHookRecords(resolvePaths())).runtime
  const workspaces = new Map(allowed.terminals.map(t => [t.handle, t.worktreeId]))
  return (entry: ObservedAgentSession) => Boolean(entry.workspaceId && workspaces.get(entry.terminalId) === entry.workspaceId)
}

async function recordObservedSession(orca: OrcaWorkerApi, entry: ObservedAgentSession): Promise<void> {
  const file = inspectConfigFile(resolvePaths().configFile)
  if (file.error) return
  const roots = file.config.exclude_roots
  const runtime = roots.length ? await readRuntimeFromHost(orca, true).catch(() => null) : null
  if (roots.length && !runtime) return
  const permitted = observationFilter(runtime, roots)
  if (!permitted(entry)) return
  // A previous observation has no original cwd. A reused handle cannot
  // establish that a cached session came from a permitted location.
  const sessions = roots.length
    ? runtime!.observedAgents.filter(permitted)
    : [...await readObservedFromStorage(orca), entry]
  if (roots.length && !sessions.some(s => s.terminalId === entry.terminalId && s.sessionId === entry.sessionId)) return
  const pruned = pruneObservedSessionEntries(sessions, {
    maxEntries: MAX_OBSERVED_SESSIONS
  })
  const mapObj: Record<string, JsonValue> = {}
  for (const item of pruned) {
    mapObj[item.terminalId] = {
      ...item,
      agent: item.agent ?? null,
      sessionId: item.sessionId ?? null,
      title: item.title ?? null,
      state: item.state ?? null
    } as unknown as JsonValue
  }
  try {
    await orca.storage.set(OBSERVED_KEY, sanitizeJsonValue(mapObj))
  } catch {
    // Ignore if storage:own is not granted in a test override.
  }

  // Mirror into shared state dir for CLI visibility when not in fixture mode.
  const fixture = await readFixture(orca)
  if (!fixture) {
    try {
      const paths = resolvePaths()
      const disk = roots.length ? new Map(pruned.map(item => [item.terminalId, item])) : loadObservedSessions(paths)
      if (!roots.length) disk.set(entry.terminalId, entry)
      saveObservedSessions(paths, disk, { maxEntries: MAX_OBSERVED_SESSIONS })
    } catch {
      // Ignore filesystem errors in restricted environments.
    }
  }
}

async function resolveFocusedWorkspaceId(orca: OrcaWorkerApi): Promise<string | null> {
  if (!orca.host.has('workspace.readContext')) return null
  try {
    const ctx = await withTimeout(orca.host.call('workspace.readContext'), startupTimeouts.focusMs, null)
    return ctx?.workspaceId ?? null
  } catch {
    return null
  }
}

async function readRuntimeFromHost(orca: OrcaWorkerApi, observeOnly = false): Promise<RuntimeStateSnapshot> {
  const fixture = await readFixture(orca)
  const [wsRes, observedAgents, histRaw, cliLayouts] = await Promise.all([
    orca.host.call('workspace.list', { includeStatus: true }),
    observeOnly ? Promise.resolve([]) : readObservedFromStorage(orca),
    orca.host.has('agent.listSessions')
      ? withTimeout(
          orca.host.call('agent.listSessions', { limit: 100 }).catch(() => ({ sessions: [] })),
          startupTimeouts.historyMs,
          { sessions: [] }
        )
      : Promise.resolve({ sessions: [] }),
    !fixture
      ? Promise.resolve().then(() => createOrcaCliClient().readTerminalLayouts(startupTimeouts.cliLayoutMs)).catch(() => null)
      : Promise.resolve(null)
  ])

  if (wsRes.truncated) throw new Error('Orca returned an incomplete workspace list.')
  const workspaces: LiveWorkspaceSummary[] = wsRes.workspaces.map((ws) => ({
    id: ws.id,
    name: ws.name,
    path: ws.path,
    branch: ws.branch ?? null,
    hostId: ws.hostId ?? null,
    projectId: ws.projectId ?? null,
    project: ws.project ?? null,
    kind: ws.kind,
    terminalCount: ws.status?.terminalCount ?? 0
  }))

  // Storage is useful for a later lookup, but never establishes that an agent is live.
  const observedMap = new Map<string, ObservedAgentSession>()
  let agentListIncomplete = false
  const perWorkspace = await Promise.all(
    wsRes.workspaces.map(async (ws) => {
      const termPromise = orca.host.call('terminal.list', { workspaceId: ws.id })
      const agentPromise =
        orca.api.minor >= 10
          ? orca.host.call('agents.list', { workspaceId: ws.id }).catch(() => null)
          : Promise.resolve(null)
      const [termList, agentRes] = await Promise.all([termPromise, agentPromise])
      if (orca.api.minor >= 10 && (!agentRes || ('truncated' in agentRes && agentRes.truncated))) {
        agentListIncomplete = true
      }
      const wsTerminals: LiveTerminalRecord[] = termList.terminals.map((term) => ({
        handle: term.id,
        worktreeId: ws.id,
        worktreePath: ws.path,
        branch: ws.branch,
        title: term.title,
        executionHostId: ws.hostId
      }))
      if (termList.truncated) {
        // The host limits lists to 50. Use CLI metadata only if it covers the entire visible subset.
        const visibleIds = new Set(wsTerminals.map((t) => t.handle))
        const corroboratedRawIds = new Set(
          (cliLayouts?.terminals ?? [])
            .filter((t) =>
              visibleIds.has(t.handle) &&
              Boolean(ws.path && t.worktreePath === ws.path) &&
              (!ws.hostId || !t.executionHostId || t.executionHostId === ws.hostId)
            )
            .map((t) => t.worktreeId)
            .filter(Boolean)
        )
        const all = (cliLayouts?.terminals ?? []).filter(
          (term) => term.worktreeId === ws.id || (ws.id.startsWith('identity:') && corroboratedRawIds.has(term.worktreeId))
        )
        if (all.length <= wsTerminals.length || !wsTerminals.every((t) => all.some((item) => item.handle === t.handle))) {
          throw new Error(`Incomplete terminal list for ${ws.name}.`)
        }
        wsTerminals.push(
          ...all
            .filter((term) => !wsTerminals.some((t) => t.handle === term.handle))
            .map((term) => ({
              ...term,
              worktreeId: ws.id,
              ...(term.worktreeId && term.worktreeId !== ws.id ? { rawWorktreeId: term.worktreeId } : {})
            }))
        )
      }
      const wsAgents = (agentRes?.agents ?? []).map((agent) => ({ wsId: ws.id, agent }))
      return { wsTerminals, wsAgents }
    })
  )

  const terminals: LiveTerminalRecord[] = []
  const detachedAgents: NonNullable<RuntimeStateSnapshot['detachedAgents']> = []
  function observe(agent: HostResult<'agents.list'>['agents'][number], workspaceId: string | null) {
    if (!agent.terminalId) {
      if (agent.sessionId && agent.state !== 'done') {
        detachedAgents.push({ agent: agent.agent, sessionId: agent.sessionId })
      }
      return
    }
    observedMap.set(agent.terminalId, {
      terminalId: agent.terminalId,
      workspaceId,
      agent: agent.agent ?? null,
      sessionId: agent.sessionId ?? null,
      title: agent.title ?? null,
      state: agent.state ?? null,
      updatedAt: agent.stateStartedAt
    })
  }
  for (const item of perWorkspace) {
    terminals.push(...item.wsTerminals)
    for (const { wsId, agent } of item.wsAgents) observe(agent, wsId)
  }

  // On Host API < 1.10, agents.list ignores workspaceId so fetch once globally.
  if (orca.api.minor < 10) {
    try {
      const agentRes = await orca.host.call('agents.list')
      if ('truncated' in agentRes && agentRes.truncated) agentListIncomplete = true
      const ownerByTerm = new Map(terminals.map((t) => [t.handle, t.worktreeId]))
      for (const agent of agentRes.agents) {
        observe(agent, agent.terminalId ? ownerByTerm.get(agent.terminalId) ?? null : null)
      }
    } catch {
      agentListIncomplete = true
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

  const cliTermByHandle = new Map<string, LiveTerminalRecord | null>()
  for (const t of cliLayouts?.terminals ?? []) cliTermByHandle.set(t.handle, cliTermByHandle.has(t.handle) ? null : t)
  const enrichedTerminals: LiveTerminalRecord[] = terminals.map((term) => {
    const cli = cliTermByHandle.get(term.handle)
    if (!cli) return term
    const raw = Boolean(cli.worktreeId && cli.worktreeId !== term.worktreeId)
    if (
      raw &&
      !(
        term.worktreeId.startsWith('identity:') &&
        (!term.executionHostId || !cli.executionHostId || cli.executionHostId === term.executionHostId) &&
        Boolean(term.worktreePath && cli.worktreePath === term.worktreePath)
      )
    ) {
      return term
    }
    if (
      process.platform === 'win32' &&
      (cli.executionHostId !== term.executionHostId || cli.worktreePath !== term.worktreePath || !cli.worktreeId)
    ) {
      return term
    }
    return {
      ...term,
      ...(raw ? { rawWorktreeId: cli.worktreeId } : {}),
      ...(cli.wslDistro ? { wslDistro: cli.wslDistro } : {}),
      executionHostId: cli.executionHostId ?? term.executionHostId,
      connected: cli.connected,
      writable: cli.writable,
      orphaned: cli.orphaned,
      ...(cli.ptyId ? { ptyId: cli.ptyId } : {}),
      ...(cli.incarnationId ? { incarnationId: cli.incarnationId } : {}),
      ...(cli.tabId ? { tabId: cli.tabId } : {}),
      ...(cli.leafId ? { leafId: cli.leafId } : {}),
      ...(cli.agentIdentity !== undefined ? { agentIdentity: cli.agentIdentity } : {})
    }
  })

  const rawToHostWs = new Map<string, string | null>()
  const hostToRawWs = new Map<string, string | null>()
  const linkWsPair = (rawId: string, hostId: string) => {
    if (!rawId || !hostId || rawId === hostId) return
    rawToHostWs.set(rawId, rawToHostWs.has(rawId) && rawToHostWs.get(rawId) !== hostId ? null : hostId)
    hostToRawWs.set(hostId, hostToRawWs.has(hostId) && hostToRawWs.get(hostId) !== rawId ? null : rawId)
  }
  for (const t of enrichedTerminals) {
    if (t.rawWorktreeId) linkWsPair(t.rawWorktreeId, t.worktreeId)
  }
  const candidateCounts = new Map<string, number>()
  const candidateByHost = new Map<string, string>()
  for (const ws of workspaces) {
    if (!ws.id.startsWith('identity:') || hostToRawWs.has(ws.id) || !ws.projectId || !ws.path) continue
    const candidate = `${ws.projectId.replace(/^repo:/, '')}::${ws.path}`
    candidateByHost.set(ws.id, candidate)
    candidateCounts.set(candidate, (candidateCounts.get(candidate) ?? 0) + 1)
  }
  for (const [hostId, candidate] of candidateByHost) {
    if (candidateCounts.get(candidate) === 1 && !rawToHostWs.has(candidate)) {
      linkWsPair(candidate, hostId)
    }
  }
  const enrichedWorkspaces: LiveWorkspaceSummary[] = workspaces.map((ws) => {
    const rawId = hostToRawWs.get(ws.id)
    return rawId && rawId !== ws.id ? { ...ws, rawId } : ws
  })

  const hostWorkspaceIds = new Set(enrichedWorkspaces.map((w) => w.id))
  const visualLayouts = (cliLayouts?.visualLayouts ?? []).flatMap((l) => {
    let resolvedWsId: string | undefined
    if (hostWorkspaceIds.has(l.worktreeId)) {
      resolvedWsId = l.worktreeId
    } else {
      const mapped = rawToHostWs.get(l.worktreeId)
      if (typeof mapped === 'string' && hostWorkspaceIds.has(mapped)) {
        resolvedWsId = mapped
      } else if (l.worktreePath) {
        const byPath = enrichedWorkspaces.filter(
          (w) => w.id.startsWith('identity:') && w.hostId === 'local' && w.path === l.worktreePath
        )
        if (byPath.length === 1) resolvedWsId = byPath[0].id
      }
    }
    return resolvedWsId ? [{ ...l, worktreeId: resolvedWsId }] : []
  })

  const file = inspectConfigFile(resolvePaths().configFile)
  const roots = file.config.exclude_roots
  const runtime: RuntimeStateSnapshot = {
    runtimeId: 'orca-worker', agentListIncomplete, detachedAgents,
    daemonGenerationId: resolveDaemonGenerationId({ fallbackRuntimeId: 'orca-worker' }),
    liveProcesses: file.error ? [] : inspectLiveOrcaProcesses(undefined, roots),
    workspaces: enrichedWorkspaces, terminals: enrichedTerminals, visualLayouts,
    observedAgents: [...observedMap.values()], historySessions
  }
  if (!fixture && !observeOnly && !file.error && (observedMap.size || observedAgents.length)) {
    const permitted = observationFilter(runtime, roots)
    const activeHandles =
      enrichedTerminals.length > 0 ? new Set(enrichedTerminals.map((t) => t.handle)) : undefined
    const current = [...observedMap.values()].filter(permitted)
    const pruned = pruneObservedSessionEntries(roots.length ? current : [...observedAgents, ...current], {
      activeHandles,
      maxEntries: MAX_OBSERVED_SESSIONS
    })
    if (roots.length && !pruned.length) return runtime
    const mapObj: Record<string, JsonValue> = {}
    for (const item of pruned) {
      mapObj[item.terminalId] = {
        ...item,
        agent: item.agent ?? null,
        sessionId: item.sessionId ?? null,
        title: item.title ?? null,
        state: item.state ?? null
      } as unknown as JsonValue
    }
    try {
      await orca.storage.set(OBSERVED_KEY, sanitizeJsonValue(mapObj))
    } catch {
      // Ignore if storage:own is unavailable.
    }
    try {
      const paths = resolvePaths()
      const disk = roots.length ? new Map<string, ObservedAgentSession>() : loadObservedSessions(paths)
      for (const item of pruned) {
        const existing = disk.get(item.terminalId)
        if (!existing || item.updatedAt >= existing.updatedAt || (item.sessionId && !existing.sessionId)) {
          disk.set(item.terminalId, item)
        }
      }
      saveObservedSessions(paths, disk, { activeHandles, maxEntries: MAX_OBSERVED_SESSIONS })
    } catch {
      // Ignore filesystem errors in restricted environments.
    }
  }

  return runtime
}

function createWorkerExecutor(orca: OrcaWorkerApi): RestoreExecutor {
  let splitTerminal: RestoreExecutor['splitTerminal']
  try {
    const cli = createOrcaCliClient()
    splitTerminal = (params) => cli.splitTerminal(params)
  } catch {
    // Without a CLI the copy engine creates a destination tab. Once a split has been
    // requested, any error is uncertain and must go to the journal without retry.
  }
  return {
    splitTerminal,
    readRuntimeState: () => readRuntimeFromHost(orca, true),
    async sendText(terminalId: string, text: string, enter: boolean): Promise<void> {
      const result = await orca.host.call('terminal.sendText', { terminalId, text, enter })
      if (!result.accepted) throw new Error(`Terminal ${terminalId} rejected the command`)
    },
    async createTerminal(params: { workspaceId: string; title?: string; command?: string }) {
      const res = await orca.host.call('terminal.create', {
        workspaceId: params.workspaceId,
        ...(params.title !== undefined ? { title: params.title } : {}),
        ...(params.command !== undefined ? { command: params.command } : {})
      })
      return { terminalId: res.terminalId }
    },
    async resumeAgent(params: { workspaceId: string; agent: string; sessionId: string }) {
      return orca.host.call('agent.resume', {
        workspaceId: params.workspaceId,
        agent: params.agent as HostParams<'agent.resume'>['agent'],
        sessionId: params.sessionId
      })
    },
    async createWorkspace(params: { projectId: string; name?: string; baseBranch?: string; open?: boolean }) {
      const res = await orca.host.call('workspace.create', {
        projectId: params.projectId,
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.baseBranch !== undefined ? { baseBranch: params.baseBranch } : {}),
        ...(params.open !== undefined ? { open: params.open } : {})
      })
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
    const issue = status.recovery.error || status.config.error || status.snapshotWarning
    if (status.recovery.pending || issue) {
      await orca.host.call('statusBar.update', {
        id: 'revive-status',
        text: 'Revive!',
        icon: 'warning',
        tone: 'danger',
        tooltip: status.recovery.pending
          ? `Revive — recovery pending (${status.recovery.pending.generation})`
          : `Revive — ${issue}`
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

async function loadEffectiveConfig(orca: OrcaWorkerApi, inspect = false): Promise<{
  config: ReviveConfig
  exists: boolean
  source: ReviveConfigSummary['source']
  fileKeys: string[]
  settingsKeys: string[]
  error?: string
}> {
  const path = resolvePaths().configFile
  const file: ReturnType<typeof inspectConfigFile> = inspect ? inspectConfigFile(path) : loadConfigFile(path)
  if (file.error) return { ...file, source: 'defaults', settingsKeys: [] }
  const settings = await orca.settings.get().catch(() => ({}))
  const { config, settingsKeys } = mergeConfigWithSettings(file, settings)
  return {
    config, exists: file.exists, fileKeys: file.fileKeys, settingsKeys,
    source: file.exists ? 'file' : settingsKeys.length ? 'settings' : 'defaults'
  }
}

function fixtureConfig(fixture: CheckFixture): ReviveConfig {
  return {
    ...DEFAULT_CONFIG,
    auto_save: fixture.status.config.auto_save,
    auto_restore: fixture.status.config.auto_restore,
    restore_commands: fixture.status.config.restore_commands === true,
    resume_agents: fixture.status.config.resume_agents,
    agent_restore_mode: fixture.status.config.agent_restore_mode ?? 'fallback',
    match_program_basename: fixture.status.config.match_program_basename,
    retention: fixture.status.config.retention,
    allowed_programs: [...fixture.status.config.allowed_programs],
    agent_launchers: [...fixture.status.config.agent_launchers]
  }
}

function buildStatusForSnapshot(fixture: CheckFixture, snapshot: ReviveSnapshot): ReviveStatusResult {
  const base = fixture.status
  const runtime: RuntimeStateSnapshot = {
    runtimeId: base.runtimeId ?? 'fixture', workspaces: base.workspaces,
    terminals: base.panes.flatMap((row) => row.targetHandle ? [{
      handle: row.targetHandle, ptyId: row.targetPtyId, worktreeId: row.worktreeId,
      worktreePath: base.workspaces.find((ws) => ws.id === row.worktreeId)?.path ?? row.cwd,
      writable: row.decision !== 'pane_busy'
    }] : []),
    observedAgents: [], historySessions: [], visualLayouts: []
  }
  return {
    ...base,
    latest: {
      id: snapshot.id,
      pinned: Boolean(snapshot.pinned),
      createdAt: snapshot.createdAt,
      createdAtMs: snapshot.createdAtMs,
      runtimeId: snapshot.runtimeId,
      trigger: snapshot.trigger,
      summary: snapshot.summary
    },
    panes: previewRestore({ snapshot, runtime, config: fixtureConfig(fixture) }).rows
  }
}

function fixturePreview(
  status: ReviveStatusResult,
  mode: RestoreMode,
  paneKeys?: string[],
  worktreeFilter?: string
): RestorePreviewResult {
  const rows = cloneJson(status.panes).filter((row) =>
    (!paneKeys || paneKeys.includes(row.key)) &&
    (!worktreeFilter || [row.worktreeId, row.workspaceName].includes(worktreeFilter))
  )
  for (const row of rows) {
    if (row.decision === 'manual_only' && row.command && paneKeys?.includes(row.key)) {
      row.decision = !row.targetHandle ? 'pane_missing' : row.agent ? 'will_resume_agent' : 'will_relaunch'
    }
    if (mode !== 'rehydrate' && row.decision === 'pane_missing' && row.command) {
      row.decision = row.agent ? 'will_resume_agent' : 'will_relaunch'
      row.reason = 'new tab'
    }
  }
  return {
    snapshotId: status.latest?.id ?? null,
    createdAt: status.latest?.createdAt ?? null,
    mode, rows,
    counts: {
      total: rows.length,
      willRelaunch: rows.filter((p) => p.decision === 'will_relaunch').length,
      willResumeAgent: rows.filter((p) => p.decision === 'will_resume_agent').length,
      manualOnly: rows.filter((p) => p.decision === 'manual_only').length,
      notAllowed: rows.filter((p) => p.decision === 'not_allowed').length,
      paneBusy: rows.filter((p) => p.decision === 'pane_busy').length,
      paneMissing: rows.filter((p) => p.decision === 'pane_missing').length,
      nothingToRelaunch: rows.filter((p) => p.decision === 'nothing_to_relaunch').length
    }
  }
}

let statusSequence = Date.now()

async function computeStatus(
  orca: OrcaWorkerApi,
  snapshotId?: string,
  preloadedRuntime?: RuntimeStateSnapshot | null
): Promise<ReviveStatusResult> {
  // Preserve request order across asynchronous workspace and host reads.
  const sequence = ++statusSequence
  const fixture = await readFixture(orca)
  if (fixture) {
    if (snapshotId && fixture.snapshots) {
      const selected = fixture.snapshots.find((s) => s.id === snapshotId)
      if (selected) {
        return cloneJson(buildStatusForSnapshot(fixture, selected))
      }
    }
    return cloneJson(fixture.status)
  }

  const paths = resolvePaths()
  const { config, exists, source, fileKeys, settingsKeys, error } = await loadEffectiveConfig(orca, true)
  const runtime =
    preloadedRuntime !== undefined
      ? preloadedRuntime
      : await readRuntimeFromHost(orca, true).catch(() => null)
  const status = await getReviveStatus({
    snapshotSelector: snapshotId,
    pageSize: 20,
    paths,
    runtime,
    config,
    configExists: exists,
    configError: error,
    configSource: source
  })

  status.statusSequence = sequence
  status.config = { ...status.config, fileKeys, settingsKeys, ...(error ? { error } : {}) }
  const focusedWorkspaceId = await resolveFocusedWorkspaceId(orca)
  if (focusedWorkspaceId) {
    status.focusedWorkspaceId = focusedWorkspaceId
  }

  return sanitizeJsonValue(status)
}

async function emitChanged(orca: OrcaWorkerApi, status: ReviveStatusResult): Promise<void> {
  const safe = sanitizeJsonValue(status)
  orca.panels.post('revive.changed', safe)
  await updateStatusBar(orca, safe)
}

function createAutosave(orca: OrcaWorkerApi, runtime: RuntimeStateSnapshot | null, bootReady: () => boolean) {
  const paths = resolvePaths()
  const terminalSets = new Map<string, string>()
  const signature = (ids: string[]) => JSON.stringify(ids.sort())
  for (const ws of runtime?.workspaces ?? []) {
    terminalSets.set(ws.id, signature(runtime!.terminals.filter((t) => t.worktreeId === ws.id).map((t) => t.handle)))
  }

  let disposed = false
  let capturing = false
  let queued = false
  let revision = 0
  let period = 0
  let interval: ReturnType<typeof setTimeout> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined

  function armInterval(): void {
    if (disposed || !period || interval !== undefined) return
    interval = setTimeout(() => {
      interval = undefined
      void capture('timer').finally(armInterval)
    }, period)
  }

  function configure(config: ReviveConfig | ReviveConfigSummary): void {
    if (disposed) return
    const seconds = config.interval_seconds ?? DEFAULT_CONFIG.interval_seconds
    const next = config.auto_save ? Math.min(2_147_483_647, Math.max(1, seconds) * 1000) : 0
    if (next === period) return
    if (interval !== undefined) clearTimeout(interval)
    interval = undefined
    period = next
    if (!period) {
      revision += 1
      if (debounce !== undefined) clearTimeout(debounce)
      debounce = undefined
      queued = false
    }
    armInterval()
  }

  async function capture(trigger: 'timer' | 'autosave'): Promise<void> {
    if (disposed || !period) return
    if (!bootReady() || capturing) {
      if (trigger === 'autosave') queued = true
      return
    }
    capturing = true
    try {
      const { config } = await loadEffectiveConfig(orca)
      if (disposed || !period) return
      configure(config)
      if (!config.auto_save || isLockHeld(paths) || loadJournal(paths).pending) return
      const expectedLatestId = latestId(paths)
      const current = await readRuntimeFromHost(orca)
      if (disposed || !period) return
      if (!bootReady()) { queued = true; return }
      const res = await performSave({ paths, runtime: current, config, trigger, expectedLatestId, alreadyDebounced: true })
      if (!disposed && res.ok && res.filePath) {
        const status = await computeStatus(orca, undefined, current)
        if (!disposed) await emitChanged(orca, status)
      }
    } catch (err) {
      orca.log(`Autosave skipped: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      capturing = false
      flush()
    }
  }

  function flush(): void {
    if (!queued || disposed || !bootReady() || capturing) return
    queued = false
    schedule()
  }

  function schedule(): void {
    if (disposed) return
    if (debounce !== undefined) clearTimeout(debounce)
    const seq = ++revision
    void loadEffectiveConfig(orca).then(({ config }) => {
      if (disposed || seq !== revision) return
      configure(config)
      if (!period) return
      debounce = setTimeout(() => {
        debounce = undefined
        if (seq === revision) void capture('autosave')
      }, Math.min(config.debounce_ms, 2_147_483_647))
    }).catch((err) => orca.log(`Autosave scheduling skipped: ${String(err)}`))
  }

  return {
    schedule, configure, flush,
    observe(workspaceId: string, ids: string[]) {
      const next = signature(ids)
      const previous = terminalSets.get(workspaceId)
      terminalSets.set(workspaceId, next)
      if (previous !== undefined && next !== previous) schedule()
    },
    forget(workspaceId: string) { terminalSets.delete(workspaceId) },
    dispose() {
      disposed = true
      if (interval !== undefined) clearTimeout(interval)
      if (debounce !== undefined) clearTimeout(debounce)
    }
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  activeFixtureState = null
  activeDisposables = []
  let bootPending = false
  let disposed = false
  let bootAutoRestoreTimer: ReturnType<typeof setTimeout> | null = null
  activeDisposables.push({ dispose() {
    disposed = true
    if (bootAutoRestoreTimer !== null) clearTimeout(bootAutoRestoreTimer)
  } })

  // Initial status bar sync (never touches disk when __check_fixture__ is seeded).
  const fixture = await readFixture(orca)
  let autosave: ReturnType<typeof createAutosave> | null = null
  let powerShell: ReturnType<typeof listenForPowerShell> | undefined
  if (!fixture && process.platform === 'win32') {
    try {
      powerShell = listenForPowerShell(resolvePaths(), {
        config: async () => (await loadEffectiveConfig(orca)).config,
        read: () => readRuntimeFromHost(orca, true),
        changed() {
          void computeStatus(orca).then(status => {
            if (!disposed) return emitChanged(orca, status)
          }).catch(() => orca.log('Windows startup status refresh skipped.'))
        },
        idle: () => autosave?.flush(),
        error: () => orca.log('Could not verify Windows shell startup. Check Revive Setup.')
      })
      activeDisposables.push(powerShell)
    } catch {
      orca.log('Windows shell startup unavailable. Check the Revive state directory.')
    }
  }
  const initialRuntime = fixture
    ? null
    : await withTimeout(readRuntimeFromHost(orca), startupTimeouts.runtimeMs, null)
  autosave = fixture ? null : createAutosave(orca, initialRuntime, () => !bootPending && !powerShell?.busy)
  if (autosave) activeDisposables.push(autosave)
  const initialStatus = await withTimeout(
    computeStatus(orca, undefined, initialRuntime),
    startupTimeouts.statusMs,
    null
  )
  if (initialStatus) {
    await updateStatusBar(orca, initialStatus)
  }

  // Schedule once-per-boot auto_restore when enabled (never in fixture mode).
  if (!fixture) {
    try {
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      autosave?.configure(config)
      const journal = loadJournal(paths)
      // The PowerShell or WSL2 hook owns startup. A timer cannot verify an idle prompt.
      if (process.platform !== 'win32' && config.auto_restore && !journal.pending && loadLatestSnapshot(paths)) {
        bootPending = true
        const settleMs = Math.max(0, config.settle_ms)
        bootAutoRestoreTimer = setTimeout(() => {
          bootAutoRestoreTimer = null
          void (async () => {
            if (disposed) return
            const activePaths = paths
            const { config: activeConfig } = await loadEffectiveConfig(orca)
            if (disposed || !activeConfig.auto_restore) return
            if (loadJournal(activePaths).pending) return
            if (!loadLatestSnapshot(activePaths)) return
            const runtime = await readRuntimeFromHost(orca)
            if (disposed) return
            const executor = createWorkerExecutor(orca)
            const res = await performRestore({
              paths: activePaths,
              runtime,
              config: activeConfig,
              mode: 'rehydrate',
              executor,
              onlyUnclaimedForBoot: true
            })
            if (!res.ok || disposed) return
            const nextStatus = await computeStatus(
              orca,
              undefined,
              res.result.executed === 0 ? runtime : undefined
            )
            await emitChanged(orca, nextStatus)
          })().catch((err) => {
            orca.log(`Auto-restore skipped: ${err instanceof Error ? err.message : String(err)}`)
          }).finally(() => {
            bootPending = false
            autosave?.flush()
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
          agent: null,
          sessionId: payload.sessionId ?? null,
          title: payload.title ?? null,
          state: payload.state ?? null,
          updatedAt: payload.receivedAt
        })
      }
      autosave?.schedule()
    })
  )

  activeDisposables.push(
    orca.events.on('workspace.created', async () => {
      autosave?.schedule()
    })
  )

  activeDisposables.push(
    orca.events.on('workspace.removed', async (payload) => {
      autosave?.forget(payload.workspaceListId ?? payload.workspaceId)
      autosave?.schedule()
    })
  )

  activeDisposables.push(
    orca.events.on('workspace.changed', ({ context }) => {
      if (context?.workspaceId) autosave?.observe(context.workspaceId, context.terminals.map((t) => t.id))
    })
  )

  activeDisposables.push(
    orca.settings.onDidChange(() => {
      void (async () => {
        const nextStatus = await computeStatus(orca)
        if (disposed) return
        autosave?.configure(nextStatus.config)
        await emitChanged(orca, nextStatus)
      })().catch((err) => {
        orca.log(`Settings refresh skipped: ${err instanceof Error ? err.message : String(err)}`)
      })
    })
  )

  // Panel request handlers.
  let changingWsl = false
  activeDisposables.push(
    handlePanelRequest(orca, 'revive.wsl.inspect', async input => {
      const fixture = await readFixture(orca)
      if (fixture) return fixture.wsl ?? { distros: [], connection: 'empty' as const, shells: [], message: 'No WSL2 fixture.' }
      return inspectWsl(resolvePaths(), input)
    }),
    handlePanelRequest(orca, 'revive.wsl.change', async input => {
      if (await readFixture(orca)) throw new Error('Guest profile changes are unavailable in panel checks.')
      if (process.platform !== 'win32') throw new Error('WSL2 setup requires Windows.')
      if (changingWsl) throw new Error('A WSL2 profile change is already in progress.')
      changingWsl = true
      try {
        return await changeWslHook(resolvePaths(), input)
      } finally { changingWsl = false }
    })
  )
  activeDisposables.push(
    handlePanelRequest(orca, 'revive.doctor.share', async () => {
      const manifest = fileURLToPath(new URL('../orca-plugin.json', import.meta.url))
      const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string }
      if (await readFixture(orca)) {
        return buildSupportSummary({ checks: [], counts: { ok: 0, warning: 0, error: 0 } }, localSupport(), version)
      }
      const paths = resolvePaths()
      const report = await runDiagnostics(paths, { effective: await loadEffectiveConfig(orca, true) })
      return shareDiagnostics(paths, report, version)
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.doctor', async () => {
      const fixture = await readFixture(orca)
      if (fixture) {
        return {
          counts: { ok: 1, warning: 0, error: 0 },
          checks: [{ id: 'fixture', level: 'ok' as const, message: 'Fixture mode. Local configuration was not read.' }]
        }
      }
      return runDiagnostics(resolvePaths(), { effective: await loadEffectiveConfig(orca, true) })
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.snapshots.page', async ({ cursor }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const start = fixture.status.snapshots.findIndex(s => s.id === cursor) + 1
        const items = fixture.status.snapshots.slice(start, start + 20)
        return { items, nextCursor: start + items.length < fixture.status.snapshots.length ? items[items.length - 1].id : null }
      }
      return listSnapshotPage(resolvePaths(), cursor, 20)
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.status', async (input) => {
      const status = await computeStatus(orca, input?.snapshotId)
      autosave?.configure(status.config)
      await updateStatusBar(orca, status)
      return status
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.save', async () => {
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
    handlePanelRequest(orca, 'revive.snapshot.diff', async ({ fromId, toId }) => {
      const fixture = await readFixture(orca)
      if (!fixture) return compareRetained(resolvePaths(), fromId, toId)
      const from = fixture.snapshots?.find((s) => s.id === fromId)
      const to = fixture.snapshots?.find((s) => s.id === toId)
      if (!from || !to) throw new Error('Snapshot not found in fixture.')
      return compareSnapshots(from, to)
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.snapshot.release', async ({ snapshotId }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        if (fixture.status.protection?.protectedId !== snapshotId) throw new Error('Protected snapshot changed.')
        delete fixture.status.protection
      } else performReleaseProtection(resolvePaths(), snapshotId)
      const status = await computeStatus(orca)
      await emitChanged(orca, status)
      return { status, released: snapshotId }
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.snapshot.pin', async ({ snapshotId, pinned }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const item = fixture.status.snapshots.find((s) => s.id === snapshotId)
        if (!item) throw new Error('Snapshot not found.')
        item.pinned = pinned
        if (pinned && fixture.status.protection?.protectedId === snapshotId) delete fixture.status.protection
        const snapshot = fixture.snapshots?.find((s) => s.id === snapshotId)
        if (snapshot) snapshot.pinned = pinned
        if (fixture.status.latest?.id === snapshotId) fixture.status.latest.pinned = pinned
      } else {
        performPinSnapshot(resolvePaths(), snapshotId, pinned)
      }
      const status = await computeStatus(orca)
      await emitChanged(orca, status)
      return { snapshotId, pinned, status }
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.snapshot.delete', async ({ snapshotId }) => {
      const trimmed = snapshotId.trim()
      if (!trimmed) {
        const err = new Error('Snapshot ID is required.') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const fixture = await readFixture(orca)
      if (fixture) {
        if (fixture.status.snapshots.find((s) => s.id === trimmed)?.pinned) throw new Error('Unpin this snapshot before deleting it.')
        if (fixture.snapshots) fixture.snapshots = fixture.snapshots.filter((s) => s.id !== trimmed)
        const before = fixture.status.snapshots.length
        fixture.status.snapshots = fixture.status.snapshots.filter((s) => s.id !== trimmed)
        const deleted = fixture.status.snapshots.length < before
        if (deleted && fixture.status.latest?.id === trimmed) {
          if (fixture.status.snapshots.length > 0) {
            const next = fixture.status.snapshots[0]
            fixture.status.latest = {
              id: next.id,
              pinned: Boolean(next.pinned),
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
    handlePanelRequest(orca, 'revive.preview', async (input) => {
      const fixture = await readFixture(orca)
      const mode: RestoreMode = input?.mode ?? 'rehydrate'
      if (fixture) {
        const status = await computeStatus(orca, input?.snapshotId)
        return fixturePreview(status, mode, input?.paneKeys, input?.worktreeFilter)
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca, true)
      const snapshot = loadSnapshotBySelector(paths, input?.snapshotId)
      return previewRestore({
        snapshot,
        runtime,
        config,
        mode,
        paneKeys: input?.paneKeys,
        journal: loadJournal(paths),
        hookRecords: loadPaneHookRecords(paths),
        worktreeFilter: input?.worktreeFilter
      })
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.stages.plan', async ({ snapshotId, stages }) => {
      if (await readFixture(orca)) {
        const status = await computeStatus(orca, snapshotId)
        if (status.latest?.id !== snapshotId || status.recovery.pending) throw new Error('Refresh recovery before planning.')
        return planStages(snapshotId, stages, status.panes)
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca, true)
      const journal = loadJournal(paths)
      if (journal.pending) throw new Error('Review pending recovery before planning.')
      const snapshot = retainedSnapshot(paths, snapshotId)
      if (!snapshot) throw new Error('Snapshot changed. Refresh recovery before planning.')
      const preview = previewRestore({
        snapshot, runtime, config, journal, paneKeys: stages.flatMap(s => s.paneKeys), mode: 'rehydrate',
        hookRecords: loadPaneHookRecords(paths)
      })
      return planStages(snapshotId, stages, preview.rows)
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.restore', async ({ mode, snapshotId, worktreeFilter, paneKeys, expectedTargets }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        if (fixture.status.recovery.pending) {
          const err = new Error(
            `Recovery pending (${fixture.status.recovery.pending.generation}). Acknowledge it first.`
          ) as Error & { code: string }
          err.code = 'conflict'
          throw err
        }
        const status = await computeStatus(orca, snapshotId)
        const { rows } = fixturePreview(status, mode, paneKeys, worktreeFilter)
        const actionable = checkedActions(rows, expectedTargets)
        const result: RestoreResult = {
          mode,
          generation: 'gen-fixture-1',
          snapshotId: snapshotId ?? fixture.status.latest?.id ?? 'snap-fixture',
          executed: actionable.length,
          verified: 0,
          unverified: actionable.length,
          skipped: rows.length - actionable.length,
          failed: 0,
          outcomes: actionable.map((row) => ({
            targetKey: row.key,
            handle: row.targetHandle ?? row.handle,
            worktreeId: row.worktreeId,
            command: row.command,
            status: mode !== 'recreate' && row.targetHandle ? 'sent' : 'created',
            detail: 'fixture restore',
            verification: 'unverified',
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
        paneKeys,
        expectedTargets,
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
    handlePanelRequest(orca, 'revive.recovery.recheck', async (input) => {
      if (await readFixture(orca)) return { state: 'unverified' as const, reasonCode: 'fixture' }
      const { config } = await loadEffectiveConfig(orca)
      return recheckLaunch(resolvePaths(), input, config, () => readRuntimeFromHost(orca, true))
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.recovery.ack', async ({ generation }) => {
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
    handlePanelRequest(orca, 'revive.space.save', async ({ name, worktreeId }) => {
      const trimmed = name.trim()
      if (!trimmed) {
        const err = new Error('Space name is required.') as Error & { code: string }
        err.code = 'invalid_params'
        throw err
      }
      const fixture = await readFixture(orca)
      if (fixture) {
        const nowMs = Date.now()
        const slug = spaceSlug(trimmed)
        if (fixture.status.spaces.some((s) => s.slug === slug && spaceNameKey(s.name) !== spaceNameKey(trimmed))) {
          throw new Error('A different space uses this filename. Choose a different name.')
        }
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
    handlePanelRequest(orca, 'revive.space.preview', async ({ name }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        return {
          snapshotId: `space:${spaceSlug(name)}`,
          createdAt: new Date().toISOString(),
          mode: 'recreate' as const,
          rows: cloneJson(fixture.status.panes),
          counts: {
            total: fixture.status.panes.length,
            willRelaunch: fixture.status.panes.filter((p) => p.decision === 'will_relaunch').length,
            willResumeAgent: fixture.status.panes.filter((p) => p.decision === 'will_resume_agent').length,
            manualOnly: fixture.status.panes.filter((p) => p.decision === 'manual_only').length,
            notAllowed: fixture.status.panes.filter((p) => p.decision === 'not_allowed').length,
            paneBusy: 0,
            paneMissing: 0,
            nothingToRelaunch: 0
          }
        }
      }
      const paths = resolvePaths()
      const { config } = await loadEffectiveConfig(orca)
      const runtime = await readRuntimeFromHost(orca, true)
      return performPreviewSpace({ paths, runtime, config, name })
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.space.open', async ({ name, targetWorktreeId, newWorktreeName, dryRun, expectedPlanId }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const report: MigrationReport = {
          sourceWorktreeId: fixture.status.workspaces[0]?.id ?? 'ws-1',
          ...(targetWorktreeId !== undefined ? { targetWorktreeId } : {}),
          ...(newWorktreeName !== undefined ? { targetName: newWorktreeName } : {}),
          newWorktree: Boolean(newWorktreeName),
          dryRun: Boolean(dryRun),
          rows: [
            {
              id: spaceSlug(name),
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
      const runtime = await readRuntimeFromHost(orca, Boolean(dryRun))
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
        expectedPlanId,
        dryRun
      })
      if (!res.ok) {
        const err = new Error('Another orca-revive operation is already running.') as Error & { code: string }
        err.code = 'conflict'
        throw err
      }
      const nextStatus = await computeStatus(orca, undefined, dryRun ? runtime : undefined)
      if (!dryRun) await emitChanged(orca, nextStatus)
      return { report: res.report, status: nextStatus }
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.space.delete', async ({ name }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const before = fixture.status.spaces.length
        fixture.status.spaces = fixture.status.spaces.filter((s) => spaceNameKey(s.name) !== spaceNameKey(name))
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
    handlePanelRequest(orca, 'revive.clone.plan', async ({ paneHandles, sourceWorktreeId, targetWorktreeId, newWorktreeName }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        if (fixture.clonePlan) return cloneJson(fixture.clonePlan)
        const src = fixture.status.workspaces.find((w) => w.id === sourceWorktreeId) ?? fixture.status.workspaces[0]
        const report: MigrationReport = {
          sourceWorktreeId: src?.id ?? 'ws-1',
          ...(targetWorktreeId !== undefined ? { targetWorktreeId } : {}),
          ...(newWorktreeName !== undefined ? { targetName: newWorktreeName } : {}),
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
      const runtime = await readRuntimeFromHost(orca, true)
      return performPlanClone({
        paths,
        runtime,
        config,
        sourceSelector: sourceWorktreeId,
        paneHandles,
        targetWorktreeId,
        newWorktreeName
      })
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.clone.apply', async ({ paneHandles, sourceWorktreeId, targetWorktreeId, newWorktreeName, expectedPlanId }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        const plan = fixture.clonePlan ?? {
          sourceWorktreeId: sourceWorktreeId ?? 'ws-1',
          ...(targetWorktreeId !== undefined ? { targetWorktreeId } : {}),
          ...(newWorktreeName !== undefined ? { targetName: newWorktreeName } : {}),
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
        paneHandles,
        expectedPlanId,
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
    handlePanelRequest(orca, 'revive.terminal.focus', async ({ terminalId }) => {
      const fixture = await readFixture(orca)
      if (fixture) {
        return { focused: true }
      }
      return orca.host.call('terminal.focus', { terminalId })
    })
  )

  activeDisposables.push(
    handlePanelRequest(orca, 'revive.install.setup', async (input) => {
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
      const issue = status.recovery.error || status.config.error || status.snapshotWarning
      if (issue) return 'Revive: ' + issue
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
      const msg = `Recovery · ${res.result.verified} verified, ${res.result.unverified} unverified, ${res.result.skipped} skipped, ${res.result.failed} failed.`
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
      const msg = installed.binAction === 'direct'
        ? 'PowerShell 7 hook installed. Open a new local Orca terminal.'
        : `CLI ${installed.binAction} at ${installed.binPath}. Hooks: ${installed.hooks.map((h) => `${h.shell}:${h.action}`).join(', ')}.`
      await notify(orca, 'Revive', msg)
      return msg
    })
  )
}

export function deactivate(): void {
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
