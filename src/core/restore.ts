import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, sep } from 'node:path'
import {
  agentRestoreMode,
  buildAgentResumeCommand,
  canUseOrcaAgentResume,
  orcaResumeAgentId,
  shellQuote
} from './agents'
import { assertCopyAllowed, captureFilter, visibleWslPane } from './exclusions'
import { evaluatePolicy } from './readiness'
import { isWslTerminal } from './wsl'
import { inspectDirectory, locationProbe, sameBranch, sameLocation } from './location'
import { destinationSupport } from './platform'
import { indexActivity, pendingLaunch } from './activity'
import { currentPaneHook, findLiveProcessForTerminal } from './capture'
import { verifyLaunches } from './verification'
import { blockedLaunches, launchClaim, matchTerminals, selectWorkspace } from './matching'
import { type RevivePaths } from './paths'
import {
  acknowledgedPaneKeys,
  beginMutation,
  completeMutation,
  loadJournal,
  loadMigrationLedger,
  loadPaneHookRecords,
  recordTargetProgress,
  saveMigrationLedger
} from './storage'
import type {
  ConfirmedPane,
  JournalTargetOutcome,
  LiveTerminalRecord,
  MigrationLedger,
  MigrationPlanRow,
  MigrationReport,
  NamedSpace,
  PaneHookRecord,
  PanePreviewRow,
  RecoveryJournal,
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
  readRuntimeState?(): Promise<RuntimeStateSnapshot>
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
  const policy = evaluatePolicy(pane, config)
  const isAgent = Boolean(pane.agent || policy.reasonCode === 'raw_agent')
  if (pane.wsl) return { allowed: false, isAgent, reason: 'WSL2 recovery requires the original guest shell at its first prompt.' }
  if (!policy.allowed) {
    const name = pane.agent?.launcherExecutable ?? pane.agent?.agent ?? pane.executable
    const reasons = {
      idle: 'idle shell', invalid_session: 'agent session ID unavailable or invalid',
      invalid_profile: 'agent profile directory is missing or not absolute',
      managed: 'agent recovery is managed by Orca', agents_disabled: 'resume_agents is false',
      commands_disabled: 'Restore CLI commands is off (restore_commands).',
      raw_agent: 'agent session ID unavailable (refusing raw launch replay)',
      not_allowed: `"${name}" is not in allowed_programs`,
      unsafe_input: 'command contains control characters or newlines', allowed: ''
    }
    return { allowed: false, isAgent, reason: reasons[policy.reasonCode] }
  }
  const launch = pane.agent ? buildAgentResumeCommand(pane.agent, config) : pane.command!
  const needsCd = pane.cwd && targetWorktreePath !== pane.cwd
  return {
    allowed: true, isAgent, command: needsCd ? `cd ${shellQuote(pane.cwd)} && ${launch}` : launch,
    reason: pane.agent ? `resume ${pane.agent.agent} session ${pane.agent.sessionId.slice(0, 12)}` : `relaunch ${pane.executable}`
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
  const key = launchClaim(pane)
  if (key && claimedPanes[key]) return true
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
  journal?: RecoveryJournal
  acknowledgedKeys?: Set<string>
}): RestorePreviewResult {
  const mode = params.mode ?? 'rehydrate'
  const counts = {
    total: 0,
    willRelaunch: 0,
    willResumeAgent: 0,
    manualOnly: 0,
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
    workspaces.map((w) => ({
      id: w.worktreeId,
      ...(w.rawWorktreeId ? { rawId: w.rawWorktreeId } : {}),
      path: w.worktreePath,
      name: w.name,
      branch: w.branch
    })),
    params.worktreeFilter
  )
  if (params.worktreeFilter !== undefined && !filter) throw new Error(`Workspace not found: ${params.worktreeFilter}`)
  const capture = captureFilter(params.config.exclude_roots)
  const probe = locationProbe(params.runtime)
  const destinations = new Map<string, (typeof params.runtime.workspaces)[number]>()
  const rawDestSeen = new Set<string>()
  for (const w of params.runtime.workspaces) {
    destinations.set(w.id, w)
    if (w.rawId && w.rawId !== w.id) {
      if (rawDestSeen.has(w.rawId)) destinations.delete(w.rawId)
      else {
        rawDestSeen.add(w.rawId)
        if (!destinations.has(w.rawId)) destinations.set(w.rawId, w)
      }
    }
  }
  const panes = workspaces.flatMap((ws) => ws.panes)
  const matches = mode === 'recreate' ? null : matchTerminals(panes, params.runtime.terminals,
    process.platform === 'win32' ? 'tab-leaf' : 'standard')
  const bootId = params.runtime.daemonGenerationId ?? params.runtime.runtimeId
  const boot = params.journal?.claims[bootId]
  const acknowledged = params.acknowledgedKeys ?? (params.journal && acknowledgedPaneKeys(params.journal, params.snapshot.id))
  const interrupted = blockedLaunches(panes, acknowledged)
  const scheduled = new Map<string, PanePreviewRow>()
  const running = indexActivity(params.runtime, params.config, params.hookRecords)
  const agentMode = agentRestoreMode(params.config)
  const pending = params.journal?.pending
  const failures = new Set(pending?.snapshotId === params.snapshot.id
    ? pending.targets.filter((t) => t.status === 'failed').map((t) => t.targetKey) : [])
  for (const ws of workspaces) {
    if (filter && filter.id !== ws.worktreeId) continue
    for (const pane of ws.panes) {
      const key = `${ws.worktreeId}::${pane.handle}`
      if (selected && !selected.has(key)) continue
      const match = matches?.get(pane)
      const live = match?.terminal ?? null
      const target = live ? inspectTarget(live, params.runtime, params.hookRecords) : null
      const blockedByPrivacy = params.config.exclude_roots.length > 0 && (pane.wsl
        ? !visibleWslPane(ws, pane, params.config.exclude_roots)
        : ws.hostId !== 'local' ||
        capture(ws.worktreePath, pane.cwd) !== 'allow' || capture(pane.worktreePath, pane.cwd) !== 'allow' ||
        (live && (capture(ws.worktreePath, findLiveProcessForTerminal(live, params.runtime.liveProcesses)?.cwd) !== 'allow' ||
          capture(ws.worktreePath, target?.cwd) !== 'allow')))
      if (blockedByPrivacy) continue
      const { state, location, reason: locationReason } = probe(ws, pane, live)
      const branchChanged = state === 'branch_changed'
      const support = destinationSupport(ws.hostId, live?.executionHostId, destinations.get(ws.worktreeId)?.hostId)
      const evalResult = support.sendShellCommand || pane.wsl
        ? buildCommandForPane(pane, params.config, target?.cwd || ws.worktreePath)
        : { allowed: false, isAgent: Boolean(pane.agent), reason: support.reason, command: undefined }
      const program = pane.agent
        ? pane.agent.launcherExecutable ?? pane.agent.agent
        : pane.executable ?? 'shell'

      const identity = launchClaim(pane)
      const autoRestoreBlocked = pane.autoRestoreBlocked || acknowledged?.has(key) || (identity && interrupted.has(identity))
      const active = running(pane)
      const last = pendingLaunch(identity ? boot?.launches?.[identity] : undefined, params.runtime, params.hookRecords)
      let recoveryState: PanePreviewRow['recoveryState']
      let decision: PanePreviewRow['decision']
      let reason = evalResult.reason

      if (!pane.agent && (pane.isIdleShell || !pane.command)) {
        decision = 'nothing_to_relaunch'
        reason = 'nothing to relaunch'
      } else if (active) {
        decision = 'pane_busy'
        recoveryState = 'running'
        reason = pane.agent ? 'agent session already running in Orca' :
          active.handle === live?.handle ? 'command already running in this pane' : 'command already running in another pane'
      } else if (!evalResult.allowed) {
        decision = 'not_allowed'
        if (pane.agent && agentMode === 'orca') recoveryState = 'managed'
      } else if (last?.state === 'queued') {
        decision = 'pane_busy'
        recoveryState = 'queued'
        reason = 'input queued in the shell. Press Enter or clear the line there.'
      } else if (params.onlyUnclaimedForBoot && autoRestoreBlocked) {
        decision = 'pane_busy'
        reason = 'interrupted recovery acknowledged for this snapshot'
      } else if (
        params.onlyUnclaimedForBoot &&
        isPaneClaimedForBoot(pane, live, params.claimedPanesForBoot ?? boot?.panes)
      ) {
        decision = 'pane_busy'
        reason = 'already claimed for this boot'
      } else if (match?.blocked || target?.blocked) {
        decision = 'pane_busy'
        reason = match?.blocked ?? target!.blocked!
      } else if (!live && !destinations.has(ws.worktreeId)) {
        decision = 'not_allowed'
        reason = params.runtime.runtimeId === 'offline' ? 'Orca unavailable. Cannot verify workspace.' :
          'workspace not found. Choose an existing destination before restoring.'
      } else if (!branchChanged && state !== 'same') {
        decision = 'not_allowed'
        reason = locationReason
      } else if (pane.agent && (params.runtime.agentListIncomplete || live?.agentIdentity)) {
        decision = 'pane_busy'
        reason = params.runtime.agentListIncomplete ? 'Orca agent list unavailable or incomplete' : 'Orca reports an agent in this pane'
      } else if (branchChanged && (!selected || params.onlyUnclaimedForBoot)) {
        decision = 'manual_only'
        reason = locationReason
      } else if (pane.agent && agentMode === 'manual' && (!selected || params.onlyUnclaimedForBoot)) {
        decision = 'manual_only'
        reason = 'manual agent recovery. Select this pane individually to resume.'
      } else if ((last?.state === 'unverified' || last?.state === 'failed') && !selected) {
        decision = 'manual_only'
        reason = last.state === 'failed' ? 'last attempt failed. Check the pane before retrying.' :
          'sent but running state unverified. Check the pane before retrying.'
      } else if (mode === 'rehydrate' && !live) {
        decision = 'pane_missing'
        reason = 'pane is gone'
      } else {
        decision = evalResult.isAgent ? 'will_resume_agent' : 'will_relaunch'
        if (mode === 'restore' && !live) reason = `${reason} (new tab)`
      }

      if (!recoveryState && (failures.has(key) || last?.state === 'failed')) recoveryState = 'failed'
      if (!recoveryState && last?.state === 'unverified') recoveryState = 'unverified'
      const focusHandle = active ? params.runtime.terminals.find((t) => t.handle === active.handle &&
        (!active.worktreeId || t.worktreeId === active.worktreeId) &&
        (!active.ptyId || !t.ptyId || t.ptyId === active.ptyId))?.handle : (last && params.runtime.terminals.find((t) =>
        t.handle === last.handle && (!last.ptyId || !t.ptyId || last.ptyId === t.ptyId))?.handle)
      if (branchChanged && reason !== locationReason) reason = locationReason + ' ' + reason
      const row: PanePreviewRow = {
        ...(last && !last.superseded && last.snapshotId === params.snapshot.id && (!last.paneKey || last.paneKey === key)
          ? { observedAt: last.updatedAt } : {}),
        ...(location ? { location } : {}),
        locationState: state,
        ...(match?.blocked || live?.connected === false || live?.writable === false || live?.orphaned ||
          (process.platform === 'win32' && (!live?.connected || !live.writable || !live.ptyId ||
            (pane.wsl ? !isWslTerminal(live, pane.wsl) : live.executionHostId !== 'local')))
          ? { destinationUnavailable: true } : {}),
        ...(branchChanged || (pane.agent && agentMode === 'manual') || last?.state === 'unverified' || last?.state === 'failed'
          ? { requiresSelection: true } : {}),
        ...(recoveryState ? { recoveryState } : {}),
        ...(focusHandle ? { focusHandle } : {}),
        key,
        ...(autoRestoreBlocked ? { autoRestoreBlocked: true } : {}),
        handle: pane.handle,
        ...(pane.ptyId ? { ptyId: pane.ptyId } : {}),
        worktreeId: ws.worktreeId,
        workspaceName: ws.name,
        ...(pane.tabTitle !== undefined ? { tabTitle: pane.tabTitle } : {}),
        cwd: pane.cwd,
        program,
        ...(pane.agent ? { agent: pane.agent.agent, sessionId: pane.agent.sessionId } : {}),
        ...(evalResult.command && (branchChanged || state === 'same') ? { command: evalResult.command } : {}),
        decision,
        reason,
        ...(live ? { targetHandle: live.handle } : {}),
        ...(live?.ptyId ? { targetPtyId: live.ptyId } : {})
      }
      if (identity && (decision === 'will_resume_agent' || decision === 'will_relaunch' || decision === 'pane_missing')) {
        const prior = scheduled.get(identity)
        if (prior) {
          // Prefer an existing idle terminal to creating an extra tab.
          const duplicate = !prior.targetHandle && row.targetHandle ? prior : row
          duplicate.decision = 'pane_busy'
          duplicate.reason = pane.agent ? 'agent session already scheduled in another pane' : 'command already scheduled in another pane'
        }
        if (row.decision !== 'pane_busy') scheduled.set(identity, row)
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
      case 'manual_only': counts.manualOnly += 1; break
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
  if (pane.agent) return { shouldRelaunch: false, reason: 'agent recovery waits for Orca' }
  const result = buildCommandForPane(pane, config, currentCwd)
  if (!result.allowed || !result.command) {
    return { shouldRelaunch: false, reason: result.reason }
  }
  return { shouldRelaunch: true, command: result.command, reason: result.reason }
}

function matchesConfirmation(row: PanePreviewRow, expected: ConfirmedPane | undefined): boolean {
  return Boolean(expected && sameLocation(expected.location, row.location) && expected.command === row.command &&
    Boolean(expected.requiresSelection) === Boolean(row.requiresSelection) &&
    expected.targetHandle === row.targetHandle && expected.targetPtyId === row.targetPtyId)
}

export function checkedActions(rows: PanePreviewRow[], expectedTargets?: ConfirmedPane[]): PanePreviewRow[] {
  const actions = rows.filter((row) => row.decision === 'will_relaunch' || row.decision === 'will_resume_agent')
  if (expectedTargets) {
    const expected = new Map(expectedTargets.map((target) => [target.key, target]))
    if (actions.length !== expected.size || actions.some((row) => !matchesConfirmation(row, expected.get(row.key)))) {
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
  const journal = loadJournal(params.paths)
  let runtime = params.runtime
  const preview = previewRestore({ ...params, journal })
  let actionable = checkedActions(preview.rows, params.expectedTargets)
  // Re-read under the operation lock, before opening a journal or dispatching anything.
  if (params.executor.readRuntimeState && actionable.length) {
    const fresh = await params.executor.readRuntimeState()
    if ((fresh.daemonGenerationId ?? fresh.runtimeId) !== bootId) {
      throw new Error('Orca restarted. Refresh the preview before restoring.')
    }
    runtime = fresh
    const initial = new Map(actionable.map((row) => [row.key, row]))
    const freshPlan = previewRestore({ ...params, runtime, journal, hookRecords: loadPaneHookRecords(params.paths) })
    // A second observation may remove actions. Never pick up an extra pane that
    // became idle after the original plan or silently swap its destination.
    actionable = checkedActions(freshPlan.rows, params.expectedTargets)
      .filter((row) => matchesConfirmation(row, initial.get(row.key)))
  }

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
  let skipped = preview.rows.length - actionable.length
  let failed = 0

  const saved = new Map<string, SavedPaneRecord>(params.snapshot.workspaces.flatMap((ws) =>
    ws.panes.map((pane) => [`${ws.worktreeId}::${pane.handle}`, pane] as const)))
  for (const [index, row] of actionable.entries()) {
    const paneInfo = saved.get(row.key)!
    const command = row.command!
    const updatedAt = new Date().toISOString()
    try {
      if (index > 0 && params.executor.readRuntimeState) {
        runtime = await params.executor.readRuntimeState()
        const next = previewRestore({ ...params, runtime, journal, hookRecords: loadPaneHookRecords(params.paths) })
        const action = checkedActions(next.rows).find(r => r.key === row.key)
        if (!action || !matchesConfirmation(action, row)) {
          throw new Error('Restore destination changed between sends. Refresh the preview and confirm again.')
        }
      }
      let handle = row.targetHandle
      let status: JournalTargetOutcome['status'] = 'sent'
      const targetWorkspaceId =
        runtime.workspaces.find((w) => w.id === row.worktreeId || (w.rawId !== undefined && w.rawId === row.worktreeId))?.id ??
        row.worktreeId
      if (handle) {
        // Leading space keeps relaunches out of history on shells with ignorespace enabled.
        await params.executor.sendText(handle, ` ${command}`, true)
      } else if (params.mode === 'rehydrate') {
        throw new Error('Missing live target terminal handle')
      } else if (paneInfo.agent && (!paneInfo.cwd || paneInfo.cwd === paneInfo.worktreePath) &&
          !paneInfo.agent.profileExplicit && !paneInfo.agent.launcherExecutable &&
          !params.config.agent_extra_args[paneInfo.agent.agent]?.length &&
          canUseOrcaAgentResume(paneInfo.agent.agent) && params.executor.resumeAgent) {
        const res = await params.executor.resumeAgent({
          workspaceId: targetWorkspaceId,
          agent: orcaResumeAgentId(paneInfo.agent.agent),
          sessionId: paneInfo.agent.sessionId
        })
        handle = res.terminalId
        status = res.started ? 'created' : 'skipped'
      } else {
        const created = await params.executor.createTerminal({
          workspaceId: targetWorkspaceId,
          ...(row.tabTitle !== undefined ? { title: row.tabTitle } : {}),
          command
        })
        handle = created.terminalId
        status = 'created'
      }
      const detail = status === 'skipped' ? 'session already running' : `${status} ${handle}`
      recordTargetProgress(params.paths, pending.generation, row.key, status, detail, {
        claim: row.decision,
        launchKey: launchClaim(paneInfo),
        createdHandle: status === 'created' ? handle : undefined,
        verification: status === 'skipped' ? undefined : 'unverified'
      })
      outcomes.push({
        targetKey: row.key,
        ...(handle !== undefined ? { handle } : {}),
        ...(row.targetPtyId !== undefined ? { ptyId: row.targetPtyId } : {}),
        worktreeId: row.worktreeId,
        command,
        status,
        detail,
        updatedAt
      })
      if (status === 'skipped') skipped += 1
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

  await verifyLaunches({
    read: params.executor.readRuntimeState?.bind(params.executor),
    bootId, config: params.config, outcomes, saved, hooks: () => loadPaneHookRecords(params.paths)
  })
  let verified = 0
  let unverified = 0
  for (const item of outcomes) {
    if (!item.verification) continue
    if (item.verification === 'verified') verified += 1
    if (item.verification === 'unverified') unverified += 1
    if (item.verification === 'failed') failed += 1
    recordTargetProgress(params.paths, pending.generation, item.targetKey, item.status, item.detail, {
      launchKey: launchClaim(saved.get(item.targetKey)!), verification: item.verification
    })
  }
  if (params.onlyUnclaimedForBoot && !params.worktreeFilter && !params.paneKeys && failed === 0) {
    for (const term of runtime.terminals) {
      claimedPanes[term.handle] = 'boot_seen'
      if (term.ptyId) claimedPanes[term.ptyId] = 'boot_seen'
    }
  }
  completeMutation(params.paths, pending.generation, bootId, claimedPanes)

  return {
    mode: params.mode,
    generation: pending.generation,
    snapshotId: params.snapshot.id,
    executed: verified + unverified,
    verified,
    unverified,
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
  const target = runtime.workspaces.find((w) => w.id === targetWorktreeId || (w.rawId !== undefined && w.rawId === targetWorktreeId))
  if (targetWorktreeId && !target) throw new Error(`Target workspace not found: ${targetWorktreeId}`)
  if (!source.space && (target?.id === source.workspace.worktreeId ||
      (target?.rawId !== undefined && target.rawId === source.workspace.worktreeId))) {
    throw new Error('Choose a clone destination different from the source.')
  }
  if (!target) {
    if (!newWorktreeName?.trim()) throw new Error('Specify a target workspace or --new-worktree name.')
    const projectId = source.workspace.projectId ?? runtime.workspaces.find((w) =>
      w.id === source.workspace.worktreeId || (w.rawId !== undefined && w.rawId === source.workspace.worktreeId))?.projectId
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
      return { reason: 'working directory is outside the source worktree', command: undefined, atRoot: false, cwd }
    }
    // A newly allocated worktree may initially have only an ID. Its terminal starts at the new root.
    cwd = !suffix ? targetPath : targetPath ? join(targetPath, suffix) : `./${suffix}`
  }
  const result = buildCommandForPane({ ...pane, cwd }, params.config, targetPath)
  return { reason: result.reason, command: result.command, cwd, atRoot: !cwd || cwd === targetPath }
}

function copyLaunches(ws: SavedWorkspaceRecord, params: CopyOptions, targetPath: string, targetId?: string) {
  const scheduled = new Set<string>()
  const { runtime, config } = params
  const target = runtime.workspaces.find(w => w.id === targetId || (w.rawId !== undefined && w.rawId === targetId))
  const support = destinationSupport(ws.hostId, target?.hostId)
  const inspect = runtime.inspectDirectory ?? inspectDirectory
  const capture = captureFilter(config.exclude_roots)
  const hooks = loadPaneHookRecords(params.paths)
  const running = indexActivity(runtime, config, hooks)
  const boot = loadJournal(params.paths).claims[runtime.daemonGenerationId ?? runtime.runtimeId]
  return new Map(ws.panes.map((pane) => {
    const launch = commandForCopy(pane, ws, params, targetPath)
    if (target && (target.hostId === 'local' ? capture(target.path, launch.cwd || target.path) !== 'allow' : config.exclude_roots.length)) {
      throw new Error('Copy destination is excluded or cannot be verified.')
    }
    if (launch.command) {
      const destination = targetId ? { ...pane, worktreeId: targetId, cwd: launch.cwd } : pane
      const key = launchClaim(destination) ?? launchClaim(pane)
      const subject = pane.agent ? 'agent session' : 'command'
      const checkLive = Boolean(pane.agent || targetId)
      let blocked: string | undefined
      if (!support.sendShellCommand) blocked = support.reason
      else if (!ws.hostId || (target && !target.hostId)) blocked = 'cannot verify local source or destination host'
      else if (target && (inspect(target.path) !== 'present' || inspect(launch.cwd || target.path) !== 'present')) {
        blocked = 'destination folder missing or unavailable'
      }
      else if (pane.agent && agentRestoreMode(config) === 'manual') blocked = 'manual agent recovery only'
      else if (pane.agent && runtime.agentListIncomplete) blocked = 'Orca agent list unavailable or incomplete'
      else if (checkLive && running(destination)) blocked = subject + ' is already running'
      else if (key && checkLive && pendingLaunch(boot?.launches?.[key], runtime, hooks)) blocked = subject + ' awaiting review'
      else if (key && scheduled.has(key)) blocked = subject + ' already scheduled in another pane'
      if (blocked) {
        launch.command = undefined
        launch.reason = blocked
      } else if (key) scheduled.add(key)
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

function planCopy(params: CopyOptions, source: CopySource) {
  const { workspace: ws, space, only } = source
  assertCopyAllowed(ws, params.config.exclude_roots)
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
    const existingTarget = entry && params.runtime.workspaces.find((w) =>
      w.id === entry.targetWorktreeId || (w.rawId !== undefined && w.rawId === entry.targetWorktreeId))
    if (entry && entry.fingerprint === fingerprint &&
        (!entry.layoutFingerprint || entry.layoutFingerprint === layoutFingerprint) &&
        existingTarget) {
      target = existingTarget
      row.action = 'unchanged'
      row.existingTargetId = entry.targetWorktreeId
      row.reason = `already copied to ${entry.targetName}`
    }
  }
  const launches = copyLaunches(ws, params, target?.path ?? '', target?.id)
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
    project: ws.projectId, sourceHost: ws.hostId, row, target: target?.id, path: target?.path,
    host: target?.hostId, targetBranch: target?.branch, boot: params.runtime.daemonGenerationId ?? params.runtime.runtimeId,
    name: params.newWorktreeName
  })).digest('hex')
  const targetName = target?.name ?? params.newWorktreeName
  const report: MigrationReport = {
    planId,
    sourceWorktreeId: ws.worktreeId,
    ...(target?.id !== undefined ? { targetWorktreeId: target.id } : {}),
    ...(targetName !== undefined ? { targetName } : {}),
    newWorktree: !target,
    dryRun: true,
    rows: [row],
    warnings,
    applied: null,
    totalToCreate: row.action === 'create' ? 1 : 0
  }
  return { report, launches }
}

export function planClone(params: CloneOptions): MigrationReport {
  return planCopy(params, { workspace: params.sourceWorkspace, only: params.only }).report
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
    if (command && executor.readRuntimeState) {
      const fresh = await executor.readRuntimeState()
      const destination = fresh.workspaces.find(w => w.id === workspaceId || (w.rawId !== undefined && w.rawId === workspaceId))
      const confirmed = params.runtime.workspaces.find(w => w.id === workspaceId || (w.rawId !== undefined && w.rawId === workspaceId))
      if (!destination || destination.hostId !== 'local' ||
          (fresh.daemonGenerationId ?? fresh.runtimeId) !== (params.runtime.daemonGenerationId ?? params.runtime.runtimeId) ||
          (confirmed && (destination.hostId !== confirmed.hostId || destination.path !== confirmed.path ||
            !sameBranch(destination.branch, confirmed.branch)))) {
        throw new Error('Copy destination changed. Review the plan again.')
      }
      const current = copyLaunches(ws, { ...params, runtime: fresh }, destination.path, workspaceId).get(pane.handle)
      if (!current?.command || current.command !== command) throw new Error('Copy commands changed. Review the plan again.')
    }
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
      const leafTitle = title ?? pane.tabTitle ?? pane.title
      const result = split && executor.splitTerminal
        ? await executor.splitTerminal({ ...split, ...(command !== undefined ? { command } : {}) })
        : await executor.createTerminal({
            workspaceId,
            ...(leafTitle !== undefined ? { title: leafTitle } : {}),
            ...(command !== undefined ? { command } : {})
          })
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
  const { report: plan, launches: reviewed } = planCopy(params, source)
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
  const target = runtime.workspaces.find((w) =>
    w.id === plan.targetWorktreeId || (w.rawId !== undefined && w.rawId === plan.targetWorktreeId))
  const projectId = ws.projectId ?? runtime.workspaces.find((w) =>
    w.id === ws.worktreeId || (w.rawId !== undefined && w.rawId === ws.worktreeId))?.projectId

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
        projectId: projectId!,
        name: targetName,
        ...(ws.branch ? { baseBranch: ws.branch } : {}),
        open: false
      })
      targetId = created.workspaceId
      if (!targetId) throw new Error('Host did not return a workspace ID')
      recordTargetProgress(paths, generation, targetKey, 'planned', 'workspace created', { worktreeId: targetId })
      if (targetId === ws.worktreeId) throw new Error('Host returned the source workspace')
      targetPath = created.workspacePath ?? ''
    }

    let execution = params
    if (!target && executor.readRuntimeState) {
      const fresh = await executor.readRuntimeState()
      const created = fresh.workspaces.find(w => w.id === targetId || (w.rawId !== undefined && w.rawId === targetId))
      if (!created || created.hostId !== 'local' || (targetPath && created.path !== targetPath) ||
          (fresh.daemonGenerationId ?? fresh.runtimeId) !== bootId) {
        throw new Error('Cannot verify new worktree. Review its location before copying.')
      }
      execution = { ...params, runtime: fresh }
      targetId = created.id
      targetPath = created.path
    }
    const launches = copyLaunches(ws, execution, targetPath, targetId)
    // Allocation can change live activity. Never upgrade a reviewed blank shell.
    for (const [handle, planned] of reviewed) {
      if (!planned.command) launches.set(handle, planned)
    }
    const createdTerminals = await copyTerminals(execution, ws, targetId, launches, plan.warnings, row.selectedPanes)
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
