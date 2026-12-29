import { createHash, randomBytes } from 'node:crypto'
import { indexActivity } from './activity'
import { currentPaneHook, findLiveProcessForTerminal } from './capture'
import { capturePolicy, wslPolicy } from './exclusions'
import { locationProbe } from './location'
import { blockedLaunches, launchClaim } from './matching'
import { localFolder, powerShellLaunch, type PowerShellLaunch } from './pwsh'
import { evaluatePolicy } from './readiness'
import {
  acknowledgedPaneKeys, loadJournal, loadLatestSnapshot, loadPaneHookRecords, markBootPaneClaimed,
  withOperationLockSync
} from './storage'
import type { RevivePaths } from './paths'
import { guestDirectory, isWslTerminal, validWsl, wslLaunch, wslScope } from './wsl'
import type { OnSkip, SkipCode } from './wsl-outcome'
import type { ReviveConfig, ReviveSnapshot, RuntimeStateSnapshot, WslContext } from './types'

export const PROMPT_LIFETIME_MS = 12_000

export type PowerShellPrompt = {
  worktreeId: string; handle: string; paneKey: string; ptyId?: string; cwd: string; bootId: string
  wsl?: WslContext
}

export type StartupRequest = {
  nonce: string; createdAtMs: number; snapshotId: string; bootId: string; address: string; withPty: boolean
  wsl?: { scope: string; boot: string; withWorkspace: boolean; withPane: boolean }
}

function digest(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function address(handle: string, workspace: string, pane: string, ptyId?: string): string {
  return digest(handle, workspace, pane, ptyId || null)
}

function proof(request: StartupRequest, key: string, launch: PowerShellLaunch) {
  return digest(request.nonce, request.bootId, request.snapshotId, request.address, request.wsl, key, launch)
}

function savedTarget(snapshot: ReviveSnapshot, workspace: string, paneKey: string, guest = false) {
  const workspaces = snapshot.workspaces.filter(w =>
    w.worktreeId === workspace || (w.rawWorktreeId !== undefined && w.rawWorktreeId === workspace))
  if (workspaces.length !== 1 || (!guest && workspaces[0].hostId !== 'local')) return
  const ws = workspaces[0]
  const panes = ws.panes.filter(p => p.tabId && p.leafId && p.tabId + ':' + p.leafId === paneKey)
  if (panes.length !== 1 || panes[0].worktreeId !== ws.worktreeId) return
  const pane = panes[0]
  return { ws, pane, key: ws.worktreeId + '::' + pane.handle }
}

// The profile and worker compute the same plan independently. Neither commands nor
// paths are accepted from the handoff directory, even if a reply is malformed.
export function prepareStartup(paths: RevivePaths, prompt: PowerShellPrompt, config: ReviveConfig) {
  const { bootId, handle, worktreeId, paneKey, ptyId, cwd } = prompt
  if (prompt.wsl || !bootId.startsWith('daemon-v1:') || !handle || !worktreeId || !paneKey || !localFolder(cwd)) return null
  const snapshot = loadLatestSnapshot(paths)
  if (!snapshot) return null
  const saved = savedTarget(snapshot, worktreeId, paneKey)
  if (!saved || (snapshot.runtimeId === bootId && !saved.pane.retainedFromPrevious) ||
      capturePolicy(saved.ws.worktreePath, cwd, config.exclude_roots) !== 'allow' ||
      capturePolicy(saved.ws.worktreePath, saved.pane.cwd, config.exclude_roots) !== 'allow') return null
  const launch = powerShellLaunch(saved.pane, config)
  if (!launch) return null
  const journal = loadJournal(paths)
  if (journal.pending || journal.claims[bootId]?.panes[handle]) return null
  const request: StartupRequest = {
    createdAtMs: Date.now(), nonce: randomBytes(16).toString('hex'), snapshotId: snapshot.id, bootId,
    address: address(handle, worktreeId, paneKey, ptyId), withPty: Boolean(ptyId)
  }
  return { request, launch, proof: proof(request, saved.key, launch) }
}

// WSLENV may forward only the terminal handle. The worker must independently
// resolve the stable workspace/tab/leaf and select exactly one proposed proof.
export function prepareWslStartup(paths: RevivePaths, prompt: PowerShellPrompt, config: ReviveConfig, onSkip?: OnSkip) {
  function skip(code: SkipCode): never[] { onSkip?.(code); return [] }
  const { bootId, handle, worktreeId, paneKey, ptyId, cwd, wsl } = prompt
  if (!validWsl(wsl) || !handle || !guestDirectory(cwd) ||
      (!bootId.startsWith('daemon-v1:') && bootId !== 'orca-worker')) return skip('host')
  const snapshot = loadLatestSnapshot(paths)
  if (loadJournal(paths).pending) return skip('pending')
  if (!snapshot) return skip('no_snapshot')
  const scope = wslScope(wsl)
  // A handle-only prompt may have several candidates. Report a rejection
  // only when the last candidate is eliminated at that gate.
  const guests = snapshot.workspaces.flatMap(ws => ws.panes.flatMap(pane => pane.wsl ? [{ ws, pane }] : []))
  if (!guests.length) return skip('no_command')
  const installed = guests.filter(({ pane }) => wslScope(pane.wsl!) === scope)
  if (!installed.length) return skip('wrong_install')
  const targets = installed.filter(({ pane }) => pane.tabId && pane.leafId &&
    (!paneKey || paneKey === pane.tabId + ':' + pane.leafId))
  if (!targets.length) return skip('wrong_pane')
  const eligible = targets.filter(({ pane }) =>
    snapshot.runtimeId !== bootId || wsl.boot !== pane.wsl!.boot || pane.retainedFromPrevious)
  if (!eligible.length) return skip('same_boot')
  const allowed = eligible.filter(({ ws, pane }) =>
    wslPolicy(wsl, ws.worktreePath, cwd, config.exclude_roots) === 'allow' &&
    wslPolicy(wsl, ws.worktreePath, pane.cwd, config.exclude_roots) === 'allow')
  if (!allowed.length) return skip('excluded')
  const request: StartupRequest = {
    createdAtMs: Date.now(), nonce: randomBytes(16).toString('hex'), snapshotId: snapshot.id, bootId,
    address: address(handle, worktreeId, paneKey, ptyId), withPty: Boolean(ptyId),
    wsl: { scope, boot: wsl.boot, withWorkspace: Boolean(worktreeId), withPane: Boolean(paneKey) }
  }
  const plans = allowed.flatMap(({ ws, pane }) => {
    const launch = wslLaunch(pane, config)
    return launch ? [{ request, launch, proof: proof(request, ws.worktreeId + '::' + pane.handle, launch) }] : []
  })
  if (plans.length) return plans
  if (allowed.some(({ pane }) => pane.autoRestoreBlocked)) return skip('acknowledged')
  return skip(allowed.every(({ pane }) => pane.isIdleShell && !pane.agent) ? 'no_command' : 'unsafe')
}

export function currentRequest(request: StartupRequest, now = Date.now()): boolean {
  return Boolean(request && /^[a-f0-9]{32}$/.test(request.nonce) && /^[a-f0-9]{64}$/.test(request.address) &&
    typeof request.withPty === 'boolean' && typeof request.bootId === 'string' &&
    (request.bootId.startsWith('daemon-v1:') || (request.wsl && request.bootId === 'orca-worker')) &&
    (request.wsl === undefined || (request.wsl && /^[a-f0-9]{64}$/.test(request.wsl.scope) &&
      /^[a-f0-9]{32}$/.test(request.wsl.boot) && typeof request.wsl.withWorkspace === 'boolean' &&
      typeof request.wsl.withPane === 'boolean')) &&
    Number.isSafeInteger(request.createdAtMs) && request.createdAtMs <= now && now - request.createdAtMs < PROMPT_LIFETIME_MS)
}

// The shell owns the first read. The worker authorizes one launch for that read
// without sending a line of text to an arbitrary Windows terminal.
export function claimStartup(
  paths: RevivePaths, request: StartupRequest, config: ReviveConfig, runtime: RuntimeStateSnapshot, onSkip?: OnSkip
): string | null {
  function skip(code: SkipCode) { onSkip?.(code); return null }
  if (!currentRequest(request)) return skip('expired')
  if (!config.auto_restore) return skip('disabled')
  if (!config.allowed_programs.length) return skip('denied')
  if (runtime.agentListIncomplete || runtime.runtimeId === 'offline') return skip('offline')
  if (runtime.daemonGenerationId !== request.bootId) return skip('changed')
  const guest = request.wsl
  const matches = runtime.terminals.filter(term => {
    if (!term.tabId || !term.leafId) return false
    const paneKey = guest && !guest.withPane ? '' : term.tabId + ':' + term.leafId
    const pty = request.withPty ? term.ptyId : undefined
    if (guest) {
      return address(term.handle, guest.withWorkspace ? term.rawWorktreeId || term.worktreeId : '', paneKey, pty) === request.address
    }
    return address(term.handle, term.worktreeId, paneKey, pty) === request.address ||
      (term.rawWorktreeId !== undefined && address(term.handle, term.rawWorktreeId, paneKey, pty) === request.address)
  })
  if (matches.length !== 1) return skip('wrong_pane')
  const term = matches[0]
  if (!term.connected || !term.writable || term.orphaned) return skip('disconnected')
  if (!guest && (term.executionHostId !== 'local' || !localFolder(term.worktreePath))) return skip('host')
  if (!term.ptyId || !term.tabId || !term.leafId ||
      runtime.terminals.some(t => t !== term && (t.handle === term.handle || t.ptyId === term.ptyId ||
        t.worktreeId === term.worktreeId && t.tabId === term.tabId && t.leafId === term.leafId)) ||
      runtime.workspaces.filter(w => w.id === term.worktreeId).length !== 1) return skip('wrong_pane')
  if (term.agentIdentity || runtime.observedAgents.some(a =>
    !a.cached && a.terminalId === term.handle && a.state !== 'done')) return skip('busy')
  const proc = findLiveProcessForTerminal(term, runtime.liveProcesses)
  if (proc && !proc.isIdle) return skip('busy')
  const paneKey = term.tabId + ':' + term.leafId
  const lock = withOperationLockSync(paths, 'windows-startup', () => {
    const snapshot = loadLatestSnapshot(paths)
    if (!snapshot || snapshot.id !== request.snapshotId) return skip('changed')
    const saved = savedTarget(snapshot, term.worktreeId, paneKey, Boolean(guest))
    if (!saved) return skip('wrong_pane')
    const { ws, pane, key } = saved
    if (guest) {
      if (!pane.wsl || guest.scope !== wslScope(pane.wsl)) return skip('wrong_install')
      if (!isWslTerminal(term, pane.wsl)) return skip('host')
      if (wslPolicy(pane.wsl, ws.worktreePath, pane.cwd, config.exclude_roots) !== 'allow') return skip('excluded')
    } else if (!localFolder(ws.worktreePath) || capturePolicy(ws.worktreePath, pane.cwd, config.exclude_roots) !== 'allow') {
      return skip('excluded')
    }
    if (snapshot.runtimeId === request.bootId && !pane.retainedFromPrevious && guest?.boot === pane.wsl?.boot) return skip('same_boot')
    if (pane.autoRestoreBlocked) return skip('acknowledged')
    const policy = evaluatePolicy(pane, config)
    if (policy.reasonCode === 'commands_disabled') return skip('commands_disabled')
    if (policy.reasonCode === 'not_allowed') return skip('denied')
    if (pane.agent && (!config.resume_agents || config.agent_restore_mode !== 'fallback')) return skip('agent_mode')
    if (!policy.allowed) return skip(policy.reasonCode === 'idle' ? 'no_command' : 'unsafe')
    const launch = guest ? wslLaunch(pane, config) : powerShellLaunch(pane, config)
    if (!launch) return skip('unsafe')
    if (locationProbe(runtime)(ws, pane, term).state !== 'same') return skip('location')
    const bootId = guest ? 'wsl-v1:' + digest(request.bootId, pane.wsl!.distro.toLowerCase(), guest.boot) : request.bootId
    const hooks = loadPaneHookRecords(paths)
    if (guest && pane.wsl) {
      // Terminating a distro leaves the Windows daemon (and its hook files)
      // alive. Retire only observations known to predate this guest boot.
      for (const [handle, hook] of hooks) {
        if (hook.wsl && hook.wsl.distro.toLowerCase() === pane.wsl.distro.toLowerCase() &&
            hook.wsl.boot !== guest.boot) hooks.delete(handle)
      }
    }
    if (currentPaneHook(term, runtime, hooks)?.state === 'running') return skip('busy')
    if (indexActivity(runtime, config, hooks)(pane)) return skip('running')
    const journal = loadJournal(paths)
    if (journal.pending) return skip('pending')
    const acknowledged = acknowledgedPaneKeys(journal, snapshot.id)
    const identity = launchClaim(pane)
    if (!identity) return skip('unsafe')
    if (acknowledged.has(key) ||
        blockedLaunches(snapshot.workspaces.flatMap(w => w.panes), acknowledged).has(identity)) return skip('acknowledged')
    const claims = journal.claims[bootId]?.panes
    const stable = 'prompt:' + digest(term.worktreeId, paneKey)
    if (claims?.[term.handle] || claims?.[term.ptyId!] || claims?.[stable] || claims?.[identity]) return skip('duplicate')
    if (!currentRequest(request)) return skip('expired')
    markBootPaneClaimed(paths, bootId, term.handle, 'unverified', term.ptyId, identity, snapshot.id, key, stable)
    return proof(request, key, launch)
  })
  return lock.locked ? lock.value : skip('locked')
}
