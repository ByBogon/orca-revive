import { createHash } from 'node:crypto'
import {
  buildAgentResumeCommand,
  canUseOrcaAgentResume,
  hasControlCharacters,
  isAgentAllowed,
  isProgramAllowed,
  isRecognizedAgentExecutable,
  orcaResumeAgentId,
  shellQuote
} from './agents'
import { findLiveProcessForTerminal } from './capture'
import { type RevivePaths } from './paths'
import {
  beginMutation,
  completeMutation,
  loadJournal,
  loadMigrationLedger,
  RecoveryPendingError,
  recordTargetProgress,
  saveMigrationLedger
} from './storage'
import type {
  JournalTargetOutcome,
  LiveTerminalRecord,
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
  }): Promise<{ workspaceId: string }>
}

function buildCommandForPane(
  pane: SavedPaneRecord,
  config: ReviveConfig,
  targetWorktreePath?: string
): { allowed: boolean; isAgent: boolean; command?: string; reason: string } {
  if (pane.agent) {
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

  if (isRecognizedAgentExecutable(pane.executable, config.agent_launchers)) {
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

function findMatchingLiveTerminal(
  pane: SavedPaneRecord,
  liveTerminals: LiveTerminalRecord[]
): LiveTerminalRecord | null {
  // Priority 1: ptyId persists across pty-host daemon crashes and OS reboots.
  if (pane.ptyId) {
    const byPty = liveTerminals.find((t) => t.ptyId === pane.ptyId)
    if (byPty) return byPty
  }
  // Priority 2: runtime handle.
  const byHandle = liveTerminals.find((t) => t.handle === pane.handle)
  if (byHandle) return byHandle
  // Priority 3: same worktree + tabId + leafId.
  const sameWs = liveTerminals.filter((t) => t.worktreeId === pane.worktreeId)
  if (pane.leafId) {
    const byTabAndLeaf = pane.tabId
      ? sameWs.find((t) => t.leafId === pane.leafId && t.tabId === pane.tabId)
      : undefined
    if (byTabAndLeaf) return byTabAndLeaf
    const byLeaf = sameWs.find((t) => t.leafId === pane.leafId)
    if (byLeaf) return byLeaf
  }
  return null
}

function isAgentSessionAlreadyRunning(
  sessionId: string,
  runtime: RuntimeStateSnapshot
): boolean {
  if (runtime.historySessions.some((s) => s.sessionId === sessionId && s.running)) {
    return true
  }
  if (
    runtime.observedAgents.some(
      (a) => a.sessionId === sessionId && Boolean(a.state && a.state !== 'done')
    )
  ) {
    return true
  }
  if (
    runtime.liveProcesses?.some(
      (p) => !p.isIdle && Boolean(p.argv?.includes(sessionId) || p.command?.includes(sessionId))
    )
  ) {
    return true
  }
  return false
}

function isLiveTerminalIdle(
  term: LiveTerminalRecord,
  runtime: RuntimeStateSnapshot,
  hookRecords?: Map<string, PaneHookRecord>
): boolean {
  const liveProc = findLiveProcessForTerminal(term, runtime.liveProcesses)
  if (liveProc) {
    return liveProc.isIdle
  }
  const hook = hookRecords?.get(term.handle)
  if (hook) {
    return hook.state === 'idle'
  }
  if (term.agentIdentity) return false
  const hasObservedAgent = runtime.observedAgents.some(
    (a) => a.terminalId === term.handle && a.state && a.state !== 'done'
  )
  return !hasObservedAgent
}

function isPaneClaimedForBoot(
  pane: SavedPaneRecord,
  live: LiveTerminalRecord | null,
  claimedPanes?: Record<string, string>
): boolean {
  if (!claimedPanes) return false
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
  hookRecords?: Map<string, PaneHookRecord>
  onlyUnclaimedForBoot?: boolean
  claimedPanesForBoot?: Record<string, string>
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
  for (const ws of params.snapshot.workspaces) {
    if (params.worktreeFilter && ws.worktreeId !== params.worktreeFilter && ws.worktreePath !== params.worktreeFilter && ws.name !== params.worktreeFilter) {
      continue
    }
    for (const pane of ws.panes) {
      counts.total += 1
      const evalResult = buildCommandForPane(pane, params.config, ws.worktreePath)
      const live = findMatchingLiveTerminal(pane, params.runtime.terminals)
      const key = `${ws.worktreeId}::${pane.handle}`
      const program = pane.agent
        ? pane.agent.launcherExecutable ?? pane.agent.agent
        : pane.executable ?? 'shell'

      let decision: PanePreviewRow['decision']
      let reason = evalResult.reason

      if (!pane.agent && (pane.isIdleShell || !pane.command)) {
        decision = 'nothing_to_relaunch'
        reason = 'nothing to relaunch'
        counts.nothingToRelaunch += 1
      } else if (!evalResult.allowed) {
        decision = 'not_allowed'
        counts.notAllowed += 1
      } else if (
        params.onlyUnclaimedForBoot &&
        isPaneClaimedForBoot(pane, live, params.claimedPanesForBoot)
      ) {
        decision = 'pane_busy'
        reason = 'already claimed for this boot'
        counts.paneBusy += 1
      } else if (
        mode !== 'recreate' &&
        pane.agent &&
        isAgentSessionAlreadyRunning(pane.agent.sessionId, params.runtime)
      ) {
        decision = 'pane_busy'
        reason = 'agent session already running in Orca'
        counts.paneBusy += 1
      } else if (mode === 'rehydrate') {
        if (!live) {
          decision = 'pane_missing'
          reason = 'pane is gone'
          counts.paneMissing += 1
        } else if (!isLiveTerminalIdle(live, params.runtime, params.hookRecords)) {
          decision = 'pane_busy'
          reason = 'pane is not idle'
          counts.paneBusy += 1
        } else {
          decision = evalResult.isAgent ? 'will_resume_agent' : 'will_relaunch'
          if (evalResult.isAgent) counts.willResumeAgent += 1
          else counts.willRelaunch += 1
        }
      } else if (mode === 'restore') {
        if (live && !isLiveTerminalIdle(live, params.runtime, params.hookRecords)) {
          decision = 'pane_busy'
          reason = 'pane already running'
          counts.paneBusy += 1
        } else {
          decision = evalResult.isAgent ? 'will_resume_agent' : 'will_relaunch'
          if (!live) {
            reason = `${reason} (new tab)`
          }
          if (evalResult.isAgent) counts.willResumeAgent += 1
          else counts.willRelaunch += 1
        }
      } else {
        decision = evalResult.isAgent ? 'will_resume_agent' : 'will_relaunch'
        if (evalResult.isAgent) counts.willResumeAgent += 1
        else counts.willRelaunch += 1
      }

      rows.push({
        key,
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
      })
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

export async function runRestore(params: {
  paths: RevivePaths
  snapshot: ReviveSnapshot
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  mode: RestoreMode
  executor: RestoreExecutor
  worktreeFilter?: string
  hookRecords?: Map<string, PaneHookRecord>
  onlyUnclaimedForBoot?: boolean
  claimedPanesForBoot?: Record<string, string>
}): Promise<RestoreResult> {
  const bootId = params.runtime.daemonGenerationId ?? params.runtime.runtimeId
  const claimedPanesForBoot =
    params.claimedPanesForBoot ??
    (params.onlyUnclaimedForBoot ? (loadJournal(params.paths).claims[bootId]?.panes ?? {}) : undefined)

  const preview = previewRestore({
    snapshot: params.snapshot,
    runtime: params.runtime,
    config: params.config,
    mode: params.mode,
    worktreeFilter: params.worktreeFilter,
    hookRecords: params.hookRecords,
    onlyUnclaimedForBoot: params.onlyUnclaimedForBoot,
    claimedPanesForBoot
  })

  const actionable = preview.rows.filter(
    (r) => r.decision === 'will_relaunch' || r.decision === 'will_resume_agent'
  )

  const pending = beginMutation(
    params.paths,
    params.mode,
    bootId,
    actionable.map((row) => ({
      targetKey: row.key,
      handle: row.targetHandle ?? row.handle,
      worktreeId: row.worktreeId,
      command: row.command
    })),
    params.snapshot.id
  )

  const outcomes: JournalTargetOutcome[] = []
  const claimedPanes: Record<string, string> = {}
  let executed = 0
  let skipped = 0
  let failed = 0

  for (const row of actionable) {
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
        recordTargetProgress(params.paths, pending.generation, row.key, 'sent', `sent to ${target}`)
        claimedPanes[target] = row.decision
        const claimedPtyId = row.targetPtyId ?? row.ptyId
        if (claimedPtyId) {
          claimedPanes[claimedPtyId] = row.decision
        }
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
        const paneInfo = params.snapshot.workspaces
          .find((ws) => ws.worktreeId === row.worktreeId)
          ?.panes.find((p) => p.handle === row.handle)
        const useResumeApi =
          paneInfo?.agent &&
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
      // Stop immediately after first uncertain/failed mutation so journal preserves evidence.
      break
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

export function extractLayoutTabs(workspace: SavedWorkspaceRecord): VisualLayoutTab[] {
  const tabs: VisualLayoutTab[] = []
  const visit = (node: VisualLayoutNode | null | undefined): void => {
    if (!node) return
    if (node.type === 'group') {
      for (const tab of node.tabs) {
        tabs.push(tab)
      }
    } else if (node.type === 'split') {
      visit(node.first)
      visit(node.second)
    }
  }
  visit(workspace.layout)
  if (tabs.length === 0 && workspace.panes.length > 0) {
    // Synthesize one tab per distinct tabId (or one tab per pane).
    const grouped = new Map<string, SavedPaneRecord[]>()
    for (const pane of workspace.panes) {
      const key = pane.tabId ?? pane.handle
      const list = grouped.get(key) ?? []
      list.push(pane)
      grouped.set(key, list)
    }
    for (const [tabId, panes] of grouped.entries()) {
      const first = panes[0]
      tabs.push({
        tabId,
        title: first.tabTitle ?? first.title,
        panes: {
          type: 'terminal',
          handle: first.handle,
          tabId,
          title: first.title
        }
      })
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

async function materializePaneTree(params: {
  node: VisualLayoutNode
  paneByHandle: Map<string, SavedPaneRecord>
  targetWorkspaceId: string
  targetWorkspacePath: string
  config: ReviveConfig
  executor: RestoreExecutor
  tabTitle?: string
  existingRootTerminalId?: string
  createdTerminals: string[]
  notes: string[]
}): Promise<string | null> {
  const { node, paneByHandle, targetWorkspaceId, targetWorkspacePath, config, executor } = params

  if (node.type === 'terminal') {
    const pane = node.handle ? paneByHandle.get(node.handle) : undefined
    const evalCmd = pane ? buildCommandForPane(pane, config, targetWorkspacePath) : null
    const command = evalCmd?.allowed ? evalCmd.command : undefined

    if (evalCmd && !evalCmd.allowed && evalCmd.reason !== 'idle shell') {
      params.notes.push(`Skipped command in "${pane?.tabTitle ?? pane?.handle ?? 'pane'}": ${evalCmd.reason}`)
    }

    if (params.existingRootTerminalId) {
      if (command) {
        await executor.sendText(params.existingRootTerminalId, ` ${command}`, true)
      }
      return params.existingRootTerminalId
    }

    if (
      pane?.agent &&
      evalCmd?.allowed &&
      !pane.agent.launcherExecutable &&
      !config.agent_extra_args[pane.agent.agent]?.length &&
      canUseOrcaAgentResume(pane.agent.agent) &&
      typeof executor.resumeAgent === 'function'
    ) {
      const resumed = await executor.resumeAgent({
        workspaceId: targetWorkspaceId,
        agent: orcaResumeAgentId(pane.agent.agent),
        sessionId: pane.agent.sessionId
      })
      if (resumed.started) {
        params.createdTerminals.push(resumed.terminalId)
      } else {
        params.notes.push(`Agent session ${pane.agent.sessionId.slice(0, 12)} is already running.`)
      }
      return resumed.terminalId
    }

    const created = await executor.createTerminal({
      workspaceId: targetWorkspaceId,
      title: params.tabTitle ?? pane?.tabTitle ?? pane?.title,
      command
    })
    params.createdTerminals.push(created.terminalId)
    return created.terminalId
  }

  if (node.type === 'split') {
    const firstId = await materializePaneTree({
      ...params,
      node: node.first
    })
    if (!firstId) return null

    if (typeof executor.splitTerminal === 'function' && node.second.type === 'terminal') {
      const secondPane = node.second.handle ? paneByHandle.get(node.second.handle) : undefined
      const evalSecond = secondPane ? buildCommandForPane(secondPane, config, targetWorkspacePath) : null
      const secondCmd = evalSecond?.allowed ? evalSecond.command : undefined
      if (evalSecond && !evalSecond.allowed && evalSecond.reason !== 'idle shell') {
        params.notes.push(`Skipped command in "${secondPane?.tabTitle ?? secondPane?.handle ?? 'pane'}": ${evalSecond.reason}`)
      }
      const splitRes = await executor.splitTerminal({
        terminalId: firstId,
        direction: node.direction,
        command: secondCmd
      })
      params.createdTerminals.push(splitRes.terminalId)
      return firstId
    }

    await materializePaneTree({
      ...params,
      node: node.second,
      existingRootTerminalId: undefined
    })
    return firstId
  }

  return null
}

export async function openNamedSpace(params: {
  paths: RevivePaths
  space: NamedSpace
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  executor: RestoreExecutor
  targetWorktreeId?: string
  newWorktreeName?: string
  dryRun?: boolean
}): Promise<MigrationReport> {
  const ws = params.space.workspace
  const tabs = extractLayoutTabs(ws)
  const agentCount = ws.panes.filter((p) => Boolean(p.agent)).length
  const notes: string[] = []
  const warnings: string[] = []

  for (const pane of ws.panes) {
    const evalCmd = buildCommandForPane(pane, params.config, ws.worktreePath)
    if (!evalCmd.allowed && evalCmd.reason !== 'idle shell') {
      notes.push(`${pane.executable ?? pane.agent?.agent ?? 'pane'}: ${evalCmd.reason} (opens shell)`)
    }
  }

  const row: MigrationPlanRow = {
    id: params.space.slug,
    sourceWorktreeId: params.space.sourceWorktreeId,
    sourceName: params.space.name,
    tabCount: tabs.length,
    paneCount: ws.panes.length,
    agentCount,
    action: ws.panes.length > 0 ? 'create' : 'skip',
    ...(ws.panes.length === 0 ? { reason: 'space has no panes' } : {}),
    notes
  }

  if (params.dryRun || row.action === 'skip') {
    return {
      sourceWorktreeId: ws.worktreeId,
      targetWorktreeId: params.targetWorktreeId,
      targetName: params.newWorktreeName,
      newWorktree: Boolean(params.newWorktreeName),
      dryRun: Boolean(params.dryRun),
      rows: [row],
      warnings,
      applied: params.dryRun ? null : 0,
      totalToCreate: row.action === 'create' ? 1 : 0
    }
  }

  let targetId = params.targetWorktreeId
  let targetPath = params.runtime.workspaces.find((w) => w.id === targetId)?.path ?? ws.worktreePath
  let createdWorktreeId: string | undefined

  if (!targetId && params.newWorktreeName) {
    if (!params.executor.createWorkspace) {
      throw new Error('Creating a new worktree is not supported by this executor.')
    }
    if (!ws.projectId) {
      throw new Error('Named space does not record a projectId; specify --worktree instead.')
    }
    const createdWs = await params.executor.createWorkspace({
      projectId: ws.projectId,
      name: params.newWorktreeName,
      baseBranch: ws.branch ?? undefined,
      open: false
    })
    targetId = createdWs.workspaceId
    createdWorktreeId = createdWs.workspaceId
    targetPath = ''
  }

  if (!targetId) {
    throw new Error('Specify a target workspace (--worktree) or --new-worktree name.')
  }

  const bootId = params.runtime.daemonGenerationId ?? params.runtime.runtimeId
  const pending = beginMutation(
    params.paths,
    'space-open',
    bootId,
    [{ targetKey: `space:${params.space.slug}`, worktreeId: targetId, command: `open space ${params.space.name}` }]
  )

  const createdTerminals: string[] = []
  const paneByHandle = new Map(ws.panes.map((p) => [p.handle, p]))
  try {
    for (const tab of tabs) {
      await materializePaneTree({
        node: tab.panes,
        paneByHandle,
        targetWorkspaceId: targetId,
        targetWorkspacePath: targetPath,
        config: params.config,
        executor: params.executor,
        tabTitle: tab.title,
        createdTerminals,
        notes: warnings
      })
    }
    recordTargetProgress(
      params.paths,
      pending.generation,
      `space:${params.space.slug}`,
      'created',
      `created ${createdTerminals.length} terminal(s)`
    )
    completeMutation(params.paths, pending.generation, bootId)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    recordTargetProgress(params.paths, pending.generation, `space:${params.space.slug}`, 'failed', detail)
    throw err
  }

  return {
    sourceWorktreeId: ws.worktreeId,
    targetWorktreeId: targetId,
    targetName: params.newWorktreeName,
    newWorktree: Boolean(createdWorktreeId),
    dryRun: false,
    rows: [row],
    warnings,
    applied: 1,
    totalToCreate: 1,
    createdWorktreeId,
    createdTerminals
  }
}

export function planClone(params: {
  paths: RevivePaths
  sourceWorkspace: SavedWorkspaceRecord
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  targetWorktreeId?: string
  newWorktreeName?: string
  only?: string[]
}): MigrationReport {
  const ws = params.sourceWorkspace
  const tabs = extractLayoutTabs(ws)
  const ledger = loadMigrationLedger(params.paths)
  const targetKeySuffix = params.targetWorktreeId ?? params.newWorktreeName ?? 'new'
  const sourceKey = `${ws.worktreeId}::${targetKeySuffix}`
  const fingerprint = fingerprintWorkspace(ws)
  const existingEntry = ledger.entries[sourceKey]
  const notes: string[] = []
  const agentCount = ws.panes.filter((p) => Boolean(p.agent)).length

  if (params.only && params.only.length > 0 && !params.only.includes(ws.worktreeId) && !params.only.includes(ws.name)) {
    return {
      sourceWorktreeId: ws.worktreeId,
      targetWorktreeId: params.targetWorktreeId,
      targetName: params.newWorktreeName,
      newWorktree: Boolean(params.newWorktreeName),
      dryRun: true,
      rows: [
        {
          id: ws.worktreeId,
          sourceWorktreeId: ws.worktreeId,
          sourceName: ws.name,
          tabCount: tabs.length,
          paneCount: ws.panes.length,
          agentCount,
          action: 'skip',
          reason: 'excluded by --only',
          notes: []
        }
      ],
      warnings: [],
      applied: null,
      totalToCreate: 0
    }
  }

  for (const pane of ws.panes) {
    const evalCmd = buildCommandForPane(pane, params.config, ws.worktreePath)
    if (!evalCmd.allowed && evalCmd.reason !== 'idle shell') {
      notes.push(`${pane.executable ?? pane.agent?.agent ?? 'pane'}: ${evalCmd.reason} (opens shell)`)
    }
  }

  if (agentCount > 0) {
    notes.push('Source agents stay live in the original workspace; copied agents resume by exact session ID.')
  }

  const targetStillExists = existingEntry
    ? params.runtime.workspaces.some((w) => w.id === existingEntry.targetWorktreeId)
    : false

  let action: MigrationPlanRow['action'] = 'create'
  let reason: string | undefined
  let existingTargetId: string | undefined

  if (ws.panes.length === 0) {
    action = 'skip'
    reason = 'source workspace has no terminals'
  } else if (existingEntry && existingEntry.fingerprint === fingerprint && targetStillExists) {
    action = 'unchanged'
    existingTargetId = existingEntry.targetWorktreeId
    reason = `already copied to ${existingEntry.targetName}`
  }

  const row: MigrationPlanRow = {
    id: ws.worktreeId,
    sourceWorktreeId: ws.worktreeId,
    sourceName: ws.name,
    tabCount: tabs.length,
    paneCount: ws.panes.length,
    agentCount,
    action,
    ...(reason ? { reason } : {}),
    ...(existingTargetId ? { existingTargetId } : {}),
    notes
  }

  return {
    sourceWorktreeId: ws.worktreeId,
    targetWorktreeId: params.targetWorktreeId,
    targetName: params.newWorktreeName,
    newWorktree: Boolean(params.newWorktreeName),
    dryRun: true,
    rows: [row],
    warnings: [],
    applied: null,
    totalToCreate: action === 'create' ? 1 : 0
  }
}

export async function applyClone(params: {
  paths: RevivePaths
  sourceWorkspace: SavedWorkspaceRecord
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  executor: RestoreExecutor
  targetWorktreeId?: string
  newWorktreeName?: string
  only?: string[]
}): Promise<MigrationReport> {
  const plan = planClone(params)
  const row = plan.rows[0]
  if (row.action !== 'create') {
    return { ...plan, dryRun: false, applied: 0 }
  }

  const ws = params.sourceWorkspace
  const tabs = extractLayoutTabs(ws)
  let targetId = params.targetWorktreeId
  let targetName = params.newWorktreeName ?? ''
  let targetPath = ''
  let createdWorktreeId: string | undefined

  if (!targetId) {
    if (!params.newWorktreeName) {
      throw new Error('Specify --to <worktree> or --new-worktree <name>.')
    }
    if (!params.executor.createWorkspace) {
      throw new Error('Creating a new worktree is not supported by this executor.')
    }
    const projectId = ws.projectId ?? params.runtime.workspaces.find((w) => w.id === ws.worktreeId)?.projectId
    if (!projectId) {
      throw new Error('Source workspace has no projectId; specify --to <existing-worktree>.')
    }
    const createdWs = await params.executor.createWorkspace({
      projectId,
      name: params.newWorktreeName,
      baseBranch: ws.branch ?? undefined,
      open: false
    })
    targetId = createdWs.workspaceId
    createdWorktreeId = createdWs.workspaceId
    targetName = params.newWorktreeName
  } else {
    const found = params.runtime.workspaces.find((w) => w.id === targetId)
    targetName = found?.name ?? targetId
    targetPath = found?.path ?? ''
  }

  const bootId = params.runtime.daemonGenerationId ?? params.runtime.runtimeId
  const pending = beginMutation(
    params.paths,
    'clone',
    bootId,
    [{ targetKey: `clone:${ws.worktreeId}`, worktreeId: targetId, command: `clone to ${targetName}` }]
  )

  const createdTerminals: string[] = []
  const warnings: string[] = []
  const paneByHandle = new Map(ws.panes.map((p) => [p.handle, p]))

  try {
    for (const tab of tabs) {
      await materializePaneTree({
        node: tab.panes,
        paneByHandle,
        targetWorkspaceId: targetId,
        targetWorkspacePath: targetPath,
        config: params.config,
        executor: params.executor,
        tabTitle: tab.title,
        createdTerminals,
        notes: warnings
      })
    }
    recordTargetProgress(
      params.paths,
      pending.generation,
      `clone:${ws.worktreeId}`,
      'created',
      `copied ${createdTerminals.length} terminal(s) into ${targetName}`
    )
    completeMutation(params.paths, pending.generation, bootId)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    recordTargetProgress(params.paths, pending.generation, `clone:${ws.worktreeId}`, 'failed', detail)
    if (err instanceof RecoveryPendingError) throw err
    throw err
  }

  const ledger = loadMigrationLedger(params.paths)
  const targetKeySuffix = params.targetWorktreeId ?? params.newWorktreeName ?? 'new'
  ledger.entries[`${ws.worktreeId}::${targetKeySuffix}`] = {
    sourceKey: `${ws.worktreeId}::${targetKeySuffix}`,
    sourceWorktreeId: ws.worktreeId,
    targetWorktreeId: targetId,
    targetName,
    fingerprint: fingerprintWorkspace(ws),
    copiedAt: new Date().toISOString(),
    tabCount: tabs.length,
    paneCount: ws.panes.length,
    agentCount: ws.panes.filter((p) => Boolean(p.agent)).length
  }
  saveMigrationLedger(params.paths, ledger)

  return {
    sourceWorktreeId: ws.worktreeId,
    targetWorktreeId: targetId,
    targetName,
    newWorktree: Boolean(createdWorktreeId),
    dryRun: false,
    rows: [row],
    warnings,
    applied: 1,
    totalToCreate: 1,
    createdWorktreeId,
    createdTerminals
  }
}
