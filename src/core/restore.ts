import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, sep } from 'node:path'
import {
  agentBootClaim,
  agentCommand,
  agentProfileHints,
  agentSessionKey,
  buildAgentResumeCommand,
  canUseOrcaAgentResume,
  extractAgentSessionFromArgv,
  hasControlCharacters,
  isAgentAllowed,
  isProgramAllowed,
  isRecognizedAgentExecutable,
  isValidSessionId,
  normalizeAgentName,
  orcaResumeAgentId,
  shellQuote
} from './agents'
import { currentPaneHook, findLiveProcessForTerminal } from './capture'
import { blockedSessions, matchTerminals, selectWorkspace } from './matching'
import { type RevivePaths } from './paths'
import {
  acknowledgedPaneKeys,
  beginMutation,
  completeMutation,
  loadJournal,
  loadMigrationLedger,
  recordTargetProgress,
  saveMigrationLedger
} from './storage'
import type {
  CapturedAgentInfo,
  ConfirmedPane,
  JournalTargetOutcome,
  LiveTerminalRecord,
  MigrationLedger,
  MigrationPlanRow,
  MigrationReport,
  NamedSpace,
  PaneHookRecord,
  PanePreviewRow,
  RestoreMode,
  RestorePreviewResult,
  RestoreResult,
  ReviveConfig,
  ReviveSnapshot,
  RuntimeStateSnapshot,
  SavedPaneRecord,
  SavedWorkspaceRecord,
  VisualLayoutNode,
  VisualLayoutTab
} from './types'

export interface RestoreExecutor {
  sendText(terminalId: string, text: string, enter: boolean): Promise<void>
  createTerminal(params: { workspaceId: string; title?: string; command?: string }): Promise<{ terminalId: string }>
  splitTerminal?(params: {
    terminalId: string
    direction: 'horizontal' | 'vertical'
    command?: string
  }): Promise<{ terminalId: string }>
  resumeAgent?(params: { workspaceId: string; agent: string; sessionId: string }): Promise<{
    terminalId: string
    started: boolean
  }>
  createWorkspace?(params: {
    projectId: string
    name?: string
    baseBranch?: string
    open?: boolean
  }): Promise<{ workspaceId: string; workspacePath?: string }>
}

function buildCommandForPane(
  pane: SavedPaneRecord,
  config: ReviveConfig,
  targetWorktreePath?: string
): { allowed: boolean; isAgent: boolean; command?: string; reason: string } {
  if (pane.agent) {
    if (!isValidSessionId(pane.agent.sessionId)) {
      return { allowed: false, isAgent: true, reason: 'agent session ID unavailable or invalid' }
    }
    if (pane.agent.profileExplicit && !pane.agent.launcherExecutable &&
        (!pane.agent.profileDir || !isAbsolute(pane.agent.profileDir))) {
      return { allowed: false, isAgent: true, reason: 'agent profile directory is missing or not absolute' }
    }
    if (!config.resume_agents) {
      return {
        allowed: false,
        isAgent: true,
        reason: 'resume_agents is false'
      }
    }
    if (!isAgentAllowed(pane.agent, config)) {
      const name = pane.agent.launcherExecutable ?? pane.agent.agent
      return {
        allowed: false,
        isAgent: true,
        reason: `"${name}" is not in allowed_programs`
      }
    }
    const resumeCmd = buildAgentResumeCommand(pane.agent, config)
    const needsCd = pane.cwd && targetWorktreePath !== pane.cwd
    const fullCmd = needsCd ? `cd ${shellQuote(pane.cwd)} && ${resumeCmd}` : resumeCmd
    if (hasControlCharacters(fullCmd)) {
      return {
        allowed: false,
        isAgent: true,
        reason: 'command contains control characters or newlines'
      }
    }
    return {
      allowed: true,
      isAgent: true,
      command: fullCmd,
      reason: `resume ${pane.agent.agent} session ${pane.agent.sessionId.slice(0, 12)}`
    }
  }

  if (pane.isIdleShell || !pane.command || !pane.executable) {
    return {
      allowed: false,
      isAgent: false,
      reason: 'idle shell'
    }
  }

  if (isRecognizedAgentExecutable(pane.executable, config.agent_launchers) ||
      agentCommand(pane.command, pane.argv, config.agent_launchers)) {
    return {
      allowed: false,
      isAgent: true,
      reason: 'agent session ID unavailable (refusing raw launch replay)'
    }
  }

  if (!isProgramAllowed(pane.executable, config)) {
    return {
      allowed: false,
      isAgent: false,
      reason: `"${pane.executable}" is not in allowed_programs`
    }
  }

  const needsCd = pane.cwd && targetWorktreePath !== pane.cwd
  const fullCmd = needsCd ? `cd ${shellQuote(pane.cwd)} && ${pane.command}` : pane.command
  if (hasControlCharacters(fullCmd)) {
    return {
      allowed: false,
      isAgent: false,
      reason: 'command contains control characters or newlines'
    }
  }
  return {
    allowed: true,
    isAgent: false,
    command: fullCmd,
    reason: `relaunch ${pane.executable}`
  }
}

// Resolve active sessions once per plan. Comparing a substring of a process
// command can mistake unrelated text or a longer ID for the saved session.
function runningAgentSessions(runtime: RuntimeStateSnapshot, config: ReviveConfig) {
  const running = new Map<string, Set<string>>()
  function add(sessionId: string, provider?: string | null) {
    if (!running.has(sessionId)) running.set(sessionId, new Set())
    const agent = normalizeAgentName(provider)
    // Some hosts only report a session ID. Keep those matches conservative.
    running.get(sessionId)!.add(agent ? orcaResumeAgentId(agent) : '*')
  }
  for (const s of runtime.historySessions) if (s.running) add(s.sessionId, s.agent)
  for (const a of runtime.observedAgents) {
    if (!a.cached && a.sessionId && a.state && a.state !== 'done') add(a.sessionId, a.agent)
  }
  for (const proc of runtime.liveProcesses ?? []) {
    if (proc.isIdle) continue
    const invocation = agentCommand(proc.command, proc.argv, config.agent_launchers)
    if (!invocation) continue
    const hints = agentProfileHints(invocation.argv, config.agent_launchers, proc.envHints)
    const hit = extractAgentSessionFromArgv(invocation.argv, config.agent_launchers, hints)
    if (hit) add(hit.sessionId, hit.agent)
  }
  return (agent: CapturedAgentInfo) => {
    const providers = running.get(agent.sessionId)
    return providers?.has('*') || providers?.has(orcaResumeAgentId(agent.agent))
  }
}

function inspectTarget(
  term: LiveTerminalRecord,
  runtime: RuntimeStateSnapshot,
  hookRecords?: Map<string, PaneHookRecord>
): { cwd: string; blocked?: string } {
  const process = findLiveProcessForTerminal(term, runtime.liveProcesses)
  const hook = currentPaneHook(term, runtime, hookRecords)
  const cwd = process?.cwd || hook?.cwd || term.worktreePath
  if (term.orphaned) return { cwd, blocked: 'pane is orphaned' }
  if (term.connected === false) return { cwd, blocked: 'pane is disconnected' }
  if (term.writable === false) return { cwd, blocked: 'pane is read-only' }
  if (runtime.observedAgents.some((a) => !a.cached && a.terminalId === term.handle &&
      (!a.workspaceId || a.workspaceId === term.worktreeId) && a.state && a.state !== 'done')) {
    return { cwd, blocked: 'another agent is active in this pane' }
  }
  if (process ? !process.isIdle : hook ? hook.state === 'running' : Boolean(term.agentIdentity)) {
    return { cwd, blocked: 'pane is not idle' }
  }
  return { cwd }
}

function isPaneClaimedForBoot(
  pane: SavedPaneRecord,
  live: LiveTerminalRecord | null,
  claimedPanes?: Record<string, string>
): boolean {
  if (!claimedPanes) return false
  if (pane.agent && claimedPanes[agentBootClaim(pane.agent)]) return true
  if (pane.ptyId && claimedPanes[pane.ptyId]) return true
  if (live?.ptyId && claimedPanes[live.ptyId]) return true
  if (live?.handle && claimedPanes[live.handle]) return true
  if (claimedPanes[pane.handle]) return true
  return false
}

export function previewRestore(params: {
  snapshot: ReviveSnapshot | null
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  mode?: RestoreMode
  worktreeFilter?: string
  paneKeys?: string[]
  hookRecords?: Map<string, PaneHookRecord>
  onlyUnclaimedForBoot?: boolean
  claimedPanesForBoot?: Record<string, string>
  acknowledgedKeys?: Set<string>
}): RestorePreviewResult {
  const mode = params.mode ?? 'rehydrate'
  const counts = {
    total: 0,
    willRelaunch: 0,
    willResumeAgent: 0,
    notAllowed: 0,
    paneBusy: 0,
    paneMissing: 0,
    nothingToRelaunch: 0
  }

  if (!params.snapshot) {
    return {
      snapshotId: null,
      createdAt: null,
      mode,
      rows: [],
      counts
    }
  }

  const rows: PanePreviewRow[] = []
  const selected = params.paneKeys && new Set(params.paneKeys)
  const { workspaces } = params.snapshot
  const filter = params.worktreeFilter === undefined ? null : selectWorkspace(
    workspaces.map((w) => ({ id: w.worktreeId, path: w.worktreePath, name: w.name, branch: w.branch })),
    params.worktreeFilter
  )
  if (params.worktreeFilter !== undefined && !filter) throw new Error(`Workspace not found: ${params.worktreeFilter}`)
  const destinations = new Set(params.runtime.workspaces.map((w) => w.id))
  const panes = workspaces.flatMap((ws) => ws.panes)
  const matches = mode === 'recreate' ? null : matchTerminals(panes, params.runtime.terminals)
  const interruptedSessions = blockedSessions(panes, params.acknowledgedKeys)
  const sessions = new Map<string, PanePreviewRow>()
  const running = runningAgentSessions(params.runtime, params.config)
  for (const ws of workspaces) {
    if (filter && filter.id !== ws.worktreeId) continue
    for (const pane of ws.panes) {
      const key = `${ws.worktreeId}::${pane.handle}`
      if (selected && !selected.has(key)) continue
      const match = matches?.get(pane)
      const live = match?.terminal ?? null
      const target = live ? inspectTarget(live, params.runtime, params.hookRecords) : null
      const evalResult = buildCommandForPane(pane, params.config, target?.cwd || ws.worktreePath)
      const program = pane.agent
        ? pane.agent.launcherExecutable ?? pane.agent.agent
        : pane.executable ?? 'shell'

      const autoRestoreBlocked = pane.autoRestoreBlocked || params.acknowledgedKeys?.has(key) ||
        (pane.agent && interruptedSessions.has(agentSessionKey(pane.agent)))
      let decision: PanePreviewRow['decision']
      let reason = evalResult.reason

      if (!pane.agent && (pane.isIdleShell || !pane.command)) {
        decision = 'nothing_to_relaunch'
        reason = 'nothing to relaunch'
      } else if (!evalResult.allowed) {
        decision = 'not_allowed'
      } else if (params.onlyUnclaimedForBoot && autoRestoreBlocked) {
        decision = 'pane_busy'
        reason = 'interrupted recovery acknowledged for this snapshot'
      } else if (
        params.onlyUnclaimedForBoot &&
        isPaneClaimedForBoot(pane, live, params.claimedPanesForBoot)
      ) {
        decision = 'pane_busy'
        reason = 'already claimed for this boot'
      } else if (pane.agent && running(pane.agent)) {
        decision = 'pane_busy'
        reason = 'agent session already running in Orca'
      } else if (match?.blocked || target?.blocked) {
        decision = 'pane_busy'
        reason = match?.blocked ?? target!.blocked!
      } else if (!live && !destinations.has(ws.worktreeId)) {
        decision = 'not_allowed'
        reason = params.runtime.runtimeId === 'offline' ? 'Orca unavailable. Cannot verify workspace.' :
          'workspace not found. Choose an existing destination before restoring.'
      } else if (mode === 'rehydrate' && !live) {
        decision = 'pane_missing'
        reason = 'pane is gone'
      } else {
        decision = evalResult.isAgent ? 'will_resume_agent' : 'will_relaunch'
        if (mode === 'restore' && !live) reason = `${reason} (new tab)`
      }

      const row: PanePreviewRow = {
        key,
        ...(autoRestoreBlocked ? { autoRestoreBlocked: true } : {}),
        handle: pane.handle,
        ...(pane.ptyId ? { ptyId: pane.ptyId } : {}),
        worktreeId: ws.worktreeId,
        workspaceName: ws.name,
        tabTitle: pane.tabTitle,
        cwd: pane.cwd,
        program,
        ...(pane.agent ? { agent: pane.agent.agent, sessionId: pane.agent.sessionId } : {}),
        ...(evalResult.command ? { command: evalResult.command } : {}),
        decision,
        reason,
        ...(live ? { targetHandle: live.handle } : {}),
        ...(live?.ptyId ? { targetPtyId: live.ptyId } : {})
      }
      if (pane.agent && (decision === 'will_resume_agent' || decision === 'pane_missing')) {
        const session = agentSessionKey(pane.agent)
        const prior = sessions.get(session)
        if (prior) {
          // Prefer an existing idle terminal to creating an extra tab.
          const duplicate = !prior.targetHandle && row.targetHandle ? prior : row
          duplicate.decision = 'pane_busy'
          duplicate.reason = 'agent session already scheduled in another pane'
        }
        if (row.decision !== 'pane_busy') sessions.set(session, row)
      }
      rows.push(row)
    }
  }

  // Sum the final decisions after deduplication, including missing panes shown in history.
  counts.total = rows.length
  for (const row of rows) {
    switch (row.decision) {
      case 'will_relaunch': counts.willRelaunch += 1; break
      case 'will_resume_agent': counts.willResumeAgent += 1; break
      case 'pane_busy': counts.paneBusy += 1; break
      case 'pane_missing': counts.paneMissing += 1; break
      case 'not_allowed': counts.notAllowed += 1; break
      case 'nothing_to_relaunch': counts.nothingToRelaunch += 1; break
    }
  }

  return {
    snapshotId: params.snapshot.id,
    createdAt: params.snapshot.createdAt,
    mode,
    rows,
    counts
  }
}

export function buildSinglePaneHookRelaunch(
  pane: SavedPaneRecord,
  config: ReviveConfig,
  currentCwd: string
): { shouldRelaunch: boolean; command?: string; reason: string } {
  const result = buildCommandForPane(pane, config, currentCwd)
  if (!result.allowed || !result.command) {
    return { shouldRelaunch: false, reason: result.reason }
  }
  return { shouldRelaunch: true, command: result.command, reason: result.reason }
}

export function checkedActions(rows: PanePreviewRow[], expectedTargets?: ConfirmedPane[]): PanePreviewRow[] {
  const actions = rows.filter((row) => row.decision === 'will_relaunch' || row.decision === 'will_resume_agent')
  if (expectedTargets) {
    const expected = new Map(expectedTargets.map((target) => [target.key, target]))
    if (actions.length !== expected.size || actions.some((row) => {
      const target = expected.get(row.key)
      return !target || target.command !== row.command ||
        target.targetHandle !== row.targetHandle || target.targetPtyId !== row.targetPtyId
    })) {
      throw new Error('Restore targets or commands changed. Refresh the preview and confirm again.')
    }
  }
  return actions
}

export async function runRestore(params: {
  paths: RevivePaths
  snapshot: ReviveSnapshot
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  mode: RestoreMode
  executor: RestoreExecutor
  expectedTargets?: ConfirmedPane[]
  worktreeFilter?: string
  paneKeys?: string[]
  hookRecords?: Map<string, PaneHookRecord>
  onlyUnclaimedForBoot?: boolean
  claimedPanesForBoot?: Record<string, string>
}): Promise<RestoreResult> {
  const bootId = params.runtime.daemonGenerationId ?? params.runtime.runtimeId
  const journal = params.onlyUnclaimedForBoot ? loadJournal(params.paths) : null
  const claimedPanesForBoot = params.claimedPanesForBoot ?? journal?.claims[bootId]?.panes

  const preview = previewRestore({
    snapshot: params.snapshot,
    runtime: params.runtime,
    config: params.config,
    mode: params.mode,
    worktreeFilter: params.worktreeFilter,
    paneKeys: params.paneKeys,
    hookRecords: params.hookRecords,
    onlyUnclaimedForBoot: params.onlyUnclaimedForBoot,
    claimedPanesForBoot,
    acknowledgedKeys: journal ? acknowledgedPaneKeys(journal, params.snapshot.id) : undefined
  })

  const actionable = checkedActions(preview.rows, params.expectedTargets)

  const pending = beginMutation(
    params.paths,
    params.mode,
    bootId,
    actionable.map((row) => ({
      targetKey: row.key,
      handle: row.targetHandle ?? row.handle,
      ptyId: row.targetPtyId ?? row.ptyId,
      worktreeId: row.worktreeId,
      command: row.command
    })),
    params.snapshot.id
  )

  const outcomes: JournalTargetOutcome[] = []
  const claimedPanes: Record<string, string> = {}
  let executed = 0
  let skipped = preview.rows.length - actionable.length
  let failed = 0

  const saved = new Map<string, SavedPaneRecord>(params.snapshot.workspaces.flatMap((ws) =>
    ws.panes.map((pane) => [`${ws.worktreeId}::${pane.handle}`, pane] as const)))
  for (const [index, row] of actionable.entries()) {
    const paneInfo = saved.get(row.key)
    const command = row.command
    if (!command) {
      recordTargetProgress(params.paths, pending.generation, row.key, 'skipped', 'empty command')
      outcomes.push({
        targetKey: row.key,
        handle: row.handle,
        worktreeId: row.worktreeId,
        status: 'skipped',
        detail: 'empty command',
        updatedAt: new Date().toISOString()
      })
      skipped += 1
      continue
    }

    try {
      if (params.mode === 'rehydrate' || (params.mode === 'restore' && row.targetHandle)) {
        const target = row.targetHandle
        if (!target) {
          throw new Error('Missing live target terminal handle')
        }
        // Leading space avoids polluting shell history when HIST_IGNORE_SPACE / ignorespace is enabled.
        await params.executor.sendText(target, ` ${command}`, true)
        recordTargetProgress(params.paths, pending.generation, row.key, 'sent', `sent to ${target}`, {
          claim: row.decision, agentClaim: paneInfo?.agent && agentBootClaim(paneInfo.agent)
        })
        outcomes.push({
          targetKey: row.key,
          handle: target,
          worktreeId: row.worktreeId,
          command,
          status: 'sent',
          detail: `sent to ${target}`,
          updatedAt: new Date().toISOString()
        })
        executed += 1
      } else {
        const useResumeApi =
          paneInfo?.agent &&
          (!paneInfo.cwd || paneInfo.cwd === paneInfo.worktreePath) &&
          !paneInfo.agent.profileExplicit &&
          !paneInfo.agent.launcherExecutable &&
          !params.config.agent_extra_args[paneInfo.agent.agent]?.length &&
          canUseOrcaAgentResume(paneInfo.agent.agent) &&
          typeof params.executor.resumeAgent === 'function'

        if (useResumeApi && paneInfo?.agent && params.executor.resumeAgent) {
          const res = await params.executor.resumeAgent({
            workspaceId: row.worktreeId,
            agent: orcaResumeAgentId(paneInfo.agent.agent),
            sessionId: paneInfo.agent.sessionId
          })
          recordTargetProgress(
            params.paths,
            pending.generation,
            row.key,
            res.started ? 'created' : 'skipped',
            res.started ? `resumed in ${res.terminalId}` : 'session already running'
          )
          outcomes.push({
            targetKey: row.key,
            handle: res.terminalId,
            worktreeId: row.worktreeId,
            command,
            status: res.started ? 'created' : 'skipped',
            detail: res.started ? `resumed in ${res.terminalId}` : 'session already running',
            updatedAt: new Date().toISOString()
          })
          if (res.started) executed += 1
          else skipped += 1
        } else {
          const created = await params.executor.createTerminal({
            workspaceId: row.worktreeId,
            title: row.tabTitle,
            command
          })
          recordTargetProgress(
            params.paths,
            pending.generation,
            row.key,
            'created',
            `created ${created.terminalId}`
          )
          outcomes.push({
            targetKey: row.key,
            handle: created.terminalId,
            worktreeId: row.worktreeId,
            command,
            status: 'created',
            detail: `created ${created.terminalId}`,
            updatedAt: new Date().toISOString()
          })
          executed += 1
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      recordTargetProgress(params.paths, pending.generation, row.key, 'failed', detail)
      outcomes.push({
        targetKey: row.key,
        handle: row.targetHandle ?? row.handle,
        worktreeId: row.worktreeId,
        command,
        status: 'failed',
        detail,
        updatedAt: new Date().toISOString()
      })
      failed += 1
      // Leave unattempted journal entries planned, but account for them in the returned summary.
      for (const next of actionable.slice(index + 1)) {
        skipped += 1
        outcomes.push({
          targetKey: next.key, handle: next.targetHandle ?? next.handle,
          worktreeId: next.worktreeId, status: 'skipped', detail: 'not attempted after previous failure',
          updatedAt: new Date().toISOString()
        })
      }
      break
    }
  }

  if (params.onlyUnclaimedForBoot && !params.worktreeFilter && !params.paneKeys && failed === 0) {
    for (const term of params.runtime.terminals) {
      claimedPanes[term.handle] = 'boot_seen'
      if (term.ptyId) claimedPanes[term.ptyId] = 'boot_seen'
    }
  }
  completeMutation(params.paths, pending.generation, bootId, claimedPanes)

  return {
    mode: params.mode,
    generation: pending.generation,
    snapshotId: params.snapshot.id,
    executed,
    skipped,
    failed,
    outcomes
  }
}

// Use the saved layout where it still identifies a pane. Reconcile missing, duplicate
// and stale leaves against the captured terminals before making any host calls.
export function extractLayoutTabs(workspace: SavedWorkspaceRecord): VisualLayoutTab[] {
  const remaining = new Map(workspace.panes.map((pane) => [pane.handle, pane]))
  const tabs: VisualLayoutTab[] = []
  const reconcile = (node: VisualLayoutNode, tabId?: string): VisualLayoutNode | null => {
    if (node.type === 'split') {
      const first = reconcile(node.first, tabId)
      const second = reconcile(node.second, tabId)
      return first && second ? { ...node, first, second } : first ?? second
    }
    if (node.type !== 'terminal') return null
    const pane = node.handle ? remaining.get(node.handle) : [...remaining.values()].find((item) =>
      item.tabId === (node.tabId ?? tabId) && (!node.leafId || node.leafId === item.leafId)
    )
    if (!pane) return null
    remaining.delete(pane.handle)
    return { ...node, handle: pane.handle }
  }
  const visit = (node?: VisualLayoutNode | null): void => {
    if (node?.type === 'group') {
      for (const tab of node.tabs) {
        const panes = reconcile(tab.panes, tab.tabId)
        if (panes) tabs.push({ ...tab, panes })
      }
    } else if (node?.type === 'split') {
      visit(node.first)
      visit(node.second)
    }
  }
  visit(workspace.layout)
  const byTab = new Map(tabs.map((tab) => [tab.tabId, tab]))
  for (const pane of remaining.values()) {
    const leaf: VisualLayoutNode = { type: 'terminal', handle: pane.handle, tabId: pane.tabId, title: pane.title }
    const tab = pane.tabId ? byTab.get(pane.tabId) : undefined
    if (tab) {
      tab.panes = { type: 'split', direction: 'horizontal', first: tab.panes, second: leaf }
    } else {
      const created = { tabId: pane.tabId, title: pane.tabTitle ?? pane.title, panes: leaf }
      tabs.push(created)
      if (pane.tabId) byTab.set(pane.tabId, created)
    }
  }
  return tabs
}

function fingerprintWorkspace(ws: SavedWorkspaceRecord): string {
  const payload = JSON.stringify({
    worktreeId: ws.worktreeId,
    panes: ws.panes.map((p) => ({
      tabTitle: p.tabTitle,
      cwd: p.cwd,
      executable: p.executable,
      command: p.command,
      agent: p.agent ? { agent: p.agent.agent, sessionId: p.agent.sessionId, launcher: p.agent.launcherExecutable } : null
    }))
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 16)
}

// Persist the split structure separately to keep existing v1 ledger fingerprints usable.
// Runtime handles, focus and connectivity can all change without altering the copy.
function fingerprintLayout(tabs: VisualLayoutTab[]): string {
  function shape(node: VisualLayoutNode): string {
    if (node.type === 'split') return `${node.direction}(${shape(node.first)},${shape(node.second)})`
    return 'pane'
  }
  return createHash('sha256').update(tabs.map((tab) => shape(tab.panes)).join('|')).digest('hex').slice(0, 16)
}

type CopyOptions = {
  expectedPlanId?: string
  paths: RevivePaths
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  targetWorktreeId?: string
  newWorktreeName?: string
  paneHandles?: string[]
}
type CloneOptions = CopyOptions & { sourceWorkspace: SavedWorkspaceRecord; only?: string[] }
type CopySource = { workspace: SavedWorkspaceRecord; space?: NamedSpace; only?: string[] }

function destination(params: CopyOptions, source: CopySource) {
  const { targetWorktreeId, newWorktreeName, runtime } = params
  if (targetWorktreeId && newWorktreeName) throw new Error('Choose either an existing worktree or a new one.')
  const target = runtime.workspaces.find((w) => w.id === targetWorktreeId)
  if (targetWorktreeId && !target) throw new Error(`Target workspace not found: ${targetWorktreeId}`)
  if (!source.space && target?.id === source.workspace.worktreeId) {
    throw new Error('Choose a clone destination different from the source.')
  }
  if (!target) {
    if (!newWorktreeName?.trim()) throw new Error('Specify a target workspace or --new-worktree name.')
    const projectId = source.workspace.projectId ?? runtime.workspaces.find((w) => w.id === source.workspace.worktreeId)?.projectId
    if (!projectId) throw new Error('Source has no projectId. Choose an existing worktree.')
  }
  return target
}

function commandForCopy(
  pane: SavedPaneRecord, ws: SavedWorkspaceRecord, params: CopyOptions, targetPath: string
) {
  let cwd = pane.cwd
  if (params.targetWorktreeId !== ws.worktreeId && cwd) {
    const suffix = relative(ws.worktreePath, cwd)
    if (!isAbsolute(ws.worktreePath) || !isAbsolute(cwd) || isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep)) {
      return { reason: 'working directory is outside the source worktree', command: undefined, atRoot: false }
    }
    // A newly allocated worktree may initially have only an ID. Its terminal starts at the new root.
    cwd = !suffix ? targetPath : targetPath ? join(targetPath, suffix) : `./${suffix}`
  }
  const result = buildCommandForPane({ ...pane, cwd }, params.config, targetPath)
  return { reason: result.reason, command: result.command, atRoot: !cwd || cwd === targetPath }
}

function copyLaunches(ws: SavedWorkspaceRecord, params: CopyOptions, targetPath: string) {
  const sessions = new Set<string>()
  const running = runningAgentSessions(params.runtime, params.config)
  return new Map(ws.panes.map((pane) => {
    const launch = commandForCopy(pane, ws, params, targetPath)
    if (pane.agent && launch.command) {
      const key = agentSessionKey(pane.agent)
      if (running(pane.agent) || sessions.has(key)) {
        launch.command = undefined
        launch.reason = sessions.has(key) ? 'agent session already scheduled in another pane' : 'agent session is already running'
      }
      sessions.add(key)
    }
    return [pane.handle, launch] as const
  }))
}

function launchFingerprints(ws: SavedWorkspaceRecord, launches: ReturnType<typeof copyLaunches>, config: ReviveConfig) {
  // The workspace fingerprint already covers the source folder. A newly created
  // worktree can initially report only an ID, so omit the generated cd prefix.
  return ws.panes.map((pane) => {
    if (!launches.get(pane.handle)?.command) return null
    const command = buildCommandForPane(pane, config, pane.cwd).command
    return command ? createHash('sha256').update(command).digest('hex') : null
  })
}

function copyKey(params: CopyOptions, ws: SavedWorkspaceRecord, ledger: MigrationLedger) {
  const direct = `${ws.worktreeId}::${params.targetWorktreeId ?? params.newWorktreeName}`
  if (params.targetWorktreeId && !ledger.entries[direct]) {
    // A prior --new-worktree record is keyed by the requested name, not the host's assigned ID.
    const prior = Object.values(ledger.entries).find((item) =>
      item.sourceWorktreeId === ws.worktreeId && item.targetWorktreeId === params.targetWorktreeId)
    if (prior) return prior.sourceKey
  }
  return direct
}

function planCopy(params: CopyOptions, source: CopySource): MigrationReport {
  const { workspace: ws, space, only } = source
  let target = destination(params, source)
  const warnings: string[] = []
  const selected = new Set(params.paneHandles)
  const tabs = extractLayoutTabs(ws)
  const fingerprint = fingerprintWorkspace(ws)
  const layoutFingerprint = fingerprintLayout(tabs)
  const row: MigrationPlanRow = {
    id: space?.slug ?? ws.worktreeId,
    sourceWorktreeId: ws.worktreeId,
    sourceName: space?.name ?? ws.name,
    tabCount: tabs.length,
    paneCount: ws.panes.length,
    agentCount: ws.panes.filter((p) => p.agent).length,
    action: 'create',
    notes: []
  }
  const ledger = space ? undefined : loadMigrationLedger(params.paths)
  const entry = ledger?.entries[copyKey(params, ws, ledger)]
  if (entry && (entry.sourceWorktreeId !== ws.worktreeId ||
      (params.targetWorktreeId && params.targetWorktreeId !== entry.targetWorktreeId))) {
    throw new Error('Stored clone destination does not match the selection. Check the migration ledger.')
  }
  if (only?.length && !only.includes(ws.worktreeId) && !only.includes(ws.name)) {
    row.action = 'skip'
    row.reason = 'excluded by --only'
  } else if (!ws.panes.length) {
    row.action = 'skip'
    row.reason = space ? 'space has no panes' : 'source workspace has no terminals'
  } else if (!space) {
    if (entry && entry.fingerprint === fingerprint &&
        (!entry.layoutFingerprint || entry.layoutFingerprint === layoutFingerprint) &&
        params.runtime.workspaces.some((w) => w.id === entry.targetWorktreeId)) {
      target = params.runtime.workspaces.find((w) => w.id === entry.targetWorktreeId)
      row.action = 'unchanged'
      row.existingTargetId = entry.targetWorktreeId
      row.reason = `already copied to ${entry.targetName}`
    }
  }
  const launches = copyLaunches(ws, params, target?.path ?? '')
  const fingerprints = launchFingerprints(ws, launches, params.config)
  if (row.action === 'unchanged') {
    const prior = entry?.launchFingerprints
    if (prior && prior.length === fingerprints.length) {
      const changed = ws.panes.filter((_, i) => prior[i] !== fingerprints[i])
      if (changed.length) {
        row.changedPanes = changed.filter((p) => launches.get(p.handle)?.command).map((p) => p.handle)
        if (!selected.size) {
          warnings.push('Launch decisions changed since the last copy. Existing tabs will stay untouched.')
          if (row.changedPanes.length) warnings.push('Select a changed pane with --pane <handle> to open its command in a new tab.')
          for (const pane of changed) {
            const launch = launches.get(pane.handle)!
            row.notes.push(`${pane.handle}: ${launch.command ?? launch.reason}`)
          }
        }
      }
    } else {
      warnings.push('This older copy has no launch history. Review its destination before copying again.')
    }
  }
  if (selected.size) {
    if (!row.changedPanes || [...selected].some((handle) => !row.changedPanes!.includes(handle))) {
      throw new Error('Select a changed, allowed pane from the previous clone plan.')
    }
    row.action = 'create'
    row.reason = 'open selected commands as new tabs in the existing destination'
    row.selectedPanes = [...selected]
    row.paneCount = row.tabCount = selected.size
    row.agentCount = ws.panes.filter((p) => selected.has(p.handle) && p.agent).length
  }
  if (row.action === 'create') {
    for (const pane of ws.panes) {
      if (selected.size && !selected.has(pane.handle)) continue
      const { command, reason } = launches.get(pane.handle)!
      if (command) row.notes.push(`${pane.handle}: ${command}`)
      else if (reason !== 'idle shell') row.notes.push(`${pane.handle}: ${reason} (opens shell)`)
    }
  }
  const planId = createHash('sha256').update(JSON.stringify({
    source: fingerprint, layoutFingerprint, sourcePath: ws.worktreePath, branch: ws.branch,
    project: ws.projectId, row, target: target?.id, path: target?.path, name: params.newWorktreeName
  })).digest('hex')
  return {
    planId,
    sourceWorktreeId: ws.worktreeId,
    targetWorktreeId: target?.id,
    targetName: target?.name ?? params.newWorktreeName,
    newWorktree: !target,
    dryRun: true,
    rows: [row],
    warnings,
    applied: null,
    totalToCreate: row.action === 'create' ? 1 : 0
  }
}

export function planClone(params: CloneOptions): MigrationReport {
  return planCopy(params, { workspace: params.sourceWorkspace, only: params.only })
}

type CopyExecution = CopyOptions & { executor: RestoreExecutor }

async function copyTerminals(
  params: CopyExecution,
  ws: SavedWorkspaceRecord,
  workspaceId: string,
  launches: ReturnType<typeof copyLaunches>,
  warnings: string[],
  selected?: string[]
): Promise<string[]> {
  const { executor, config } = params
  const panes = new Map(ws.panes.map((pane) => [pane.handle, pane]))
  const created: string[] = []
  const sourceHandles = new Set(ws.panes.map((p) => p.handle))

  async function createLeaf(
    node: VisualLayoutNode, title?: string, split?: { terminalId: string; direction: 'horizontal' | 'vertical' }
  ): Promise<string> {
    while (node.type === 'split') node = node.first
    const pane = node.type === 'terminal' && node.handle ? panes.get(node.handle) : undefined
    if (!pane) throw new Error('Unknown terminal in saved layout')
    const plan = launches.get(pane.handle)!
    let command = plan.command
    let terminalId: string | undefined
    if (!command && plan.reason !== 'idle shell') warnings.push(`${pane.handle}: ${plan.reason} (opened shell)`)

    if (!split && command && plan.atRoot && pane.agent && executor.resumeAgent &&
        !pane.agent.launcherExecutable && !pane.agent.profileExplicit &&
        !config.agent_extra_args[pane.agent.agent]?.length && canUseOrcaAgentResume(pane.agent.agent)) {
      const resumed = await executor.resumeAgent({
        workspaceId, agent: orcaResumeAgentId(pane.agent.agent), sessionId: pane.agent.sessionId
      })
      if (resumed.started) {
        terminalId = resumed.terminalId
      } else {
        // The returned terminal may belong to the source. Never send to it or use it for a split.
        warnings.push(`${pane.handle}: session already running (opened shell)`)
        command = undefined
        plan.command = undefined
      }
    }
    if (terminalId === undefined) {
      const result = split && executor.splitTerminal
        ? await executor.splitTerminal({ ...split, command })
        : await executor.createTerminal({ workspaceId, title: title ?? pane.tabTitle ?? pane.title, command })
      terminalId = result.terminalId
    }
    if (!terminalId || sourceHandles.has(terminalId)) throw new Error('Expected a new destination terminal')
    created.push(terminalId)
    return terminalId
  }

  async function expand(node: VisualLayoutNode, terminalId: string): Promise<void> {
    if (node.type !== 'split') return
    // Split the enclosing rectangle before subdividing either of its children.
    const right = await createLeaf(node.second, undefined, { terminalId, direction: node.direction })
    await expand(node.first, terminalId)
    await expand(node.second, right)
  }

  if (selected?.length) {
    for (const handle of selected) await createLeaf({ type: 'terminal', handle })
    return created
  }
  for (const tab of extractLayoutTabs(ws)) {
    const rootId = await createLeaf(tab.panes, tab.title)
    await expand(tab.panes, rootId)
  }
  return created
}

async function applyCopy(params: CopyExecution, source: CopySource, dryRun = false): Promise<MigrationReport> {
  const plan = planCopy(params, source)
  if (plan.newWorktree && plan.totalToCreate && !params.executor.createWorkspace) {
    throw new Error('Creating a new worktree is not supported by this executor.')
  }
  if (dryRun) return plan
  if (params.expectedPlanId && params.expectedPlanId !== plan.planId) {
    throw new Error('The source, destination or commands changed. Review the copy plan again.')
  }
  const row = plan.rows[0]
  if (row.action !== 'create') return { ...plan, dryRun: false, applied: 0 }

  const { workspace: ws, space } = source
  const { paths, runtime, executor, newWorktreeName } = params
  const target = runtime.workspaces.find((w) => w.id === plan.targetWorktreeId)
  const projectId = ws.projectId ?? runtime.workspaces.find((w) => w.id === ws.worktreeId)?.projectId

  const bootId = runtime.daemonGenerationId ?? runtime.runtimeId
  const targetKey = space ? `space:${space.slug}` : `clone:${ws.worktreeId}`
  const targetName = target?.name ?? newWorktreeName!
  const { generation } = beginMutation(paths, space ? 'space-open' : 'clone', bootId, [{
    targetKey, worktreeId: target?.id ?? `new:${targetName}`,
    command: space ? `open space ${space.name}` : `clone to ${targetName}`
  }])

  try {
    let targetId = target?.id
    let targetPath = target?.path ?? ''
    if (!targetId) {
      const created = await executor.createWorkspace!({
        projectId: projectId!, name: targetName, baseBranch: ws.branch ?? undefined, open: false
      })
      targetId = created.workspaceId
      if (!targetId) throw new Error('Host did not return a workspace ID')
      recordTargetProgress(paths, generation, targetKey, 'planned', 'workspace created', { worktreeId: targetId })
      if (targetId === ws.worktreeId) throw new Error('Host returned the source workspace')
      targetPath = created.workspacePath ?? ''
    }

    const launches = copyLaunches(ws, params, targetPath)
    const createdTerminals = await copyTerminals(params, ws, targetId, launches, plan.warnings, row.selectedPanes)
    if (!space) {
      const ledger = loadMigrationLedger(paths)
      const sourceKey = copyKey(params, ws, ledger)
      const fingerprints = launchFingerprints(ws, launches, params.config)
      const previous = ledger.entries[sourceKey]
      if (row.selectedPanes && previous?.launchFingerprints) {
        for (const [i, pane] of ws.panes.entries()) {
          if (row.selectedPanes.includes(pane.handle)) previous.launchFingerprints[i] = fingerprints[i]
        }
        previous.copiedAt = new Date().toISOString()
      } else ledger.entries[sourceKey] = {
        launchFingerprints: fingerprints,
        sourceKey, sourceWorktreeId: ws.worktreeId, targetWorktreeId: targetId, targetName,
        fingerprint: fingerprintWorkspace(ws), layoutFingerprint: fingerprintLayout(extractLayoutTabs(ws)),
        copiedAt: new Date().toISOString(),
        tabCount: row.tabCount, paneCount: createdTerminals.length, agentCount: row.agentCount
      }
      saveMigrationLedger(paths, ledger)
    }
    recordTargetProgress(paths, generation, targetKey, 'created', `created ${createdTerminals.length} terminal(s)`)
    completeMutation(paths, generation, bootId)
    return {
      ...plan, targetWorktreeId: targetId, dryRun: false, applied: 1,
      ...(!target ? { createdWorktreeId: targetId } : {}), createdTerminals
    }
  } catch (err) {
    recordTargetProgress(paths, generation, targetKey, 'failed', err instanceof Error ? err.message : String(err))
    throw err
  }
}

export function openNamedSpace(params: CopyExecution & { space: NamedSpace; dryRun?: boolean }): Promise<MigrationReport> {
  return applyCopy(params, { workspace: params.space.workspace, space: params.space }, params.dryRun)
}

export function applyClone(params: CloneOptions & { executor: RestoreExecutor }): Promise<MigrationReport> {
  return applyCopy(params, { workspace: params.sourceWorkspace, only: params.only })
}
