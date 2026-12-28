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
  const workspaces = snapshot.workspaces.filter(w => w.worktreeId === workspace)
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
export function prepareWslStartup(paths: RevivePaths, prompt: PowerShellPrompt, config: ReviveConfig) {
  const { bootId, handle, worktreeId, paneKey, ptyId, cwd, wsl } = prompt
  if (!validWsl(wsl) || !handle || !guestDirectory(cwd) ||
      (!bootId.startsWith('daemon-v1:') && bootId !== 'orca-worker')) return []
  const snapshot = loadLatestSnapshot(paths)
  if (!snapshot || loadJournal(paths).pending) return []
  const scope = wslScope(wsl)
  const request: StartupRequest = {
    createdAtMs: Date.now(), nonce: randomBytes(16).toString('hex'), snapshotId: snapshot.id, bootId,
    address: address(handle, worktreeId, paneKey, ptyId), withPty: Boolean(ptyId),
    wsl: { scope, boot: wsl.boot, withWorkspace: Boolean(worktreeId), withPane: Boolean(paneKey) }
  }
  return snapshot.workspaces.flatMap(ws => ws.panes.flatMap(pane => {
    if (!pane.wsl || wslScope(pane.wsl) !== scope || !pane.tabId || !pane.leafId ||
        (paneKey && paneKey !== pane.tabId + ':' + pane.leafId) ||
        (snapshot.runtimeId === bootId && wsl.boot === pane.wsl.boot && !pane.retainedFromPrevious) ||
        wslPolicy(wsl, ws.worktreePath, cwd, config.exclude_roots) !== 'allow' ||
        wslPolicy(wsl, ws.worktreePath, pane.cwd, config.exclude_roots) !== 'allow') return []
    const launch = wslLaunch(pane, config)
    return launch ? [{ request, launch, proof: proof(request, ws.worktreeId + '::' + pane.handle, launch) }] : []
  }))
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
  paths: RevivePaths, request: StartupRequest, config: ReviveConfig, runtime: RuntimeStateSnapshot
): string | null {
  if (!currentRequest(request) || !config.auto_restore || !config.allowed_programs.length ||
      runtime.daemonGenerationId !== request.bootId || runtime.agentListIncomplete || runtime.runtimeId === 'offline') return null
  const guest = request.wsl
  const matches = runtime.terminals.filter(term => term.tabId && term.leafId &&
    address(term.handle, guest ? (guest.withWorkspace ? term.rawWorktreeId || term.worktreeId : '') : term.worktreeId,
      guest && !guest.withPane ? '' : term.tabId + ':' + term.leafId, request.withPty ? term.ptyId : undefined) === request.address)
  if (matches.length !== 1) return null
  const term = matches[0]
  if (!term.connected || !term.writable || term.orphaned || term.agentIdentity ||
      (!guest && (term.executionHostId !== 'local' || !localFolder(term.worktreePath))) ||
      !term.ptyId || !term.tabId || !term.leafId ||
      runtime.terminals.some(t => t !== term && (t.handle === term.handle || t.ptyId === term.ptyId ||
        t.worktreeId === term.worktreeId && t.tabId === term.tabId && t.leafId === term.leafId)) ||
      runtime.observedAgents.some(a => !a.cached && a.terminalId === term.handle && a.state !== 'done') ||
      runtime.workspaces.filter(w => w.id === term.worktreeId).length !== 1) return null
  const proc = findLiveProcessForTerminal(term, runtime.liveProcesses)
  if (proc && !proc.isIdle) return null
  const paneKey = term.tabId + ':' + term.leafId
  const lock = withOperationLockSync(paths, 'windows-startup', () => {
    const snapshot = loadLatestSnapshot(paths)
    if (!snapshot || snapshot.id !== request.snapshotId) return null
    const saved = savedTarget(snapshot, term.worktreeId, paneKey, Boolean(guest))
    if (!saved) return null
    const { ws, pane, key } = saved
    if (guest ? (!pane.wsl || guest.scope !== wslScope(pane.wsl) || !isWslTerminal(term, pane.wsl) ||
        wslPolicy(pane.wsl, ws.worktreePath, pane.cwd, config.exclude_roots) !== 'allow')
      : (!localFolder(ws.worktreePath) || capturePolicy(ws.worktreePath, pane.cwd, config.exclude_roots) !== 'allow')) return null
    const launch = guest ? wslLaunch(pane, config) : powerShellLaunch(pane, config)
    if (!launch || (snapshot.runtimeId === request.bootId && !pane.retainedFromPrevious && guest?.boot === pane.wsl?.boot) ||
        !evaluatePolicy(pane, config).allowed || (pane.agent && config.agent_restore_mode !== 'fallback') ||
        locationProbe(runtime)(ws, pane, term).state !== 'same') return null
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
    if (currentPaneHook(term, runtime, hooks)?.state === 'running' || indexActivity(runtime, config, hooks)(pane)) return null
    const journal = loadJournal(paths)
    if (journal.pending) return null
    const acknowledged = acknowledgedPaneKeys(journal, snapshot.id)
    const identity = launchClaim(pane)
    if (!identity || acknowledged.has(key) ||
        blockedLaunches(snapshot.workspaces.flatMap(w => w.panes), acknowledged).has(identity)) return null
    const claims = journal.claims[bootId]?.panes
    const stable = 'prompt:' + digest(term.worktreeId, paneKey)
    if (claims?.[term.handle] || claims?.[term.ptyId!] || claims?.[stable] || claims?.[identity] ||
        !currentRequest(request)) return null
    markBootPaneClaimed(paths, bootId, term.handle, 'unverified', term.ptyId, identity, snapshot.id, key, stable)
    return proof(request, key, launch)
  })
  return lock.locked ? lock.value : null
}
