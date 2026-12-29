import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { guestDirectory, guestPath, isWslTerminal } from './wsl'
import type {
  DirectoryState, LiveTerminalRecord, LiveWorkspaceSummary, LocationState,
  RecoveryLocation, RuntimeStateSnapshot, SavedPaneRecord, SavedWorkspaceRecord
} from './types'

export function inspectDirectory(path: string): DirectoryState {
  if (!path || !isAbsolute(path)) return 'unknown'
  try {
    return statSync(path).isDirectory() ? 'present' : 'missing'
  } catch (error) {
    const code = (error as { code?: string }).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unknown'
  }
}

function samePath(a: string, b: string) {
  return isAbsolute(a) && isAbsolute(b) && resolve(a) === resolve(b)
}

export function normalizeBranch(branch: string | null | undefined): string | null {
  if (branch == null) return null
  return branch.replace(/^refs\/heads\//, '')
}

export function sameBranch(a: string | null | undefined, b: string | null | undefined): boolean {
  return normalizeBranch(a) === normalizeBranch(b)
}

function sameWorkspaceId(savedId: string, live: LiveWorkspaceSummary): boolean {
  return savedId === live.id || (live.rawId !== undefined && savedId === live.rawId)
}

function sameTerminalWorkspace(term: LiveTerminalRecord, live: LiveWorkspaceSummary): boolean {
  return term.worktreeId === live.id ||
    (live.rawId !== undefined && (term.worktreeId === live.rawId || term.rawWorktreeId === live.rawId))
}

export function checkLocation(
  saved: SavedWorkspaceRecord, live: LiveWorkspaceSummary | undefined, pane: SavedPaneRecord, directory: DirectoryState
): LocationState {
  if (!live || !saved.hostId || !live.hostId) return 'unknown'
  if (saved.hostId !== live.hostId) return 'host_changed'
  if (live.hostId !== 'local') return 'unknown'
  if (!sameWorkspaceId(saved.worktreeId, live) || !sameWorkspaceId(pane.worktreeId, live) || !samePath(saved.worktreePath, live.path) ||
      !samePath(pane.worktreePath, live.path)) return 'path_changed'
  if (directory !== 'present') return directory
  if ((!live.branch || !saved.branch) && live.kind !== 'folder') return 'unknown'
  return sameBranch(live.branch, saved.branch) ? 'same' : 'branch_changed'
}

export function locationProbe(runtime: RuntimeStateSnapshot) {
  const directories = new Map<string, DirectoryState>()
  const workspaces = new Map(runtime.workspaces.map(w => [w.id, w]))
  const byRawId = new Map<string, LiveWorkspaceSummary | null>()
  for (const w of runtime.workspaces) {
    if (!w.rawId || w.rawId === w.id) continue
    byRawId.set(w.rawId, byRawId.has(w.rawId) ? null : w)
  }
  function directory(path: string) {
    if (!directories.has(path)) directories.set(path, (runtime.inspectDirectory ?? inspectDirectory)(path))
    return directories.get(path)!
  }
  return (saved: SavedWorkspaceRecord, pane: SavedPaneRecord, terminal?: LiveTerminalRecord | null) => {
    const live = workspaces.get(saved.worktreeId) ?? byRawId.get(saved.worktreeId) ?? undefined
    let state = checkLocation(saved, live, pane, 'unknown')
    const location: RecoveryLocation | undefined = live?.hostId ? {
      hostId: live.hostId, path: live.path, branch: live.branch, bootId: runtime.daemonGenerationId ?? runtime.runtimeId
    } : undefined
    if (runtime.runtimeId === 'offline' || !live) state = 'unknown'
    else if (terminal?.executionHostId && terminal.executionHostId !== live.hostId) state = 'host_changed'
    else if (pane.wsl) {
      const map = (path: string) => guestPath(path, pane.wsl!.distro)
      // The guest checks the actual cwd with a physical cd before running the program.
      if (!terminal || !isWslTerminal(terminal, pane.wsl) || !guestDirectory(pane.cwd)) state = 'unknown'
      else if (live.hostId !== saved.hostId) state = 'host_changed'
      else if (!sameTerminalWorkspace(terminal, live) || !sameWorkspaceId(pane.worktreeId, live) ||
          [saved.worktreePath, pane.worktreePath, terminal.worktreePath].some(p => map(p) !== map(live.path))) state = 'path_changed'
      else if ((!live.branch || !saved.branch) && live.kind !== 'folder') state = 'unknown'
      else state = sameBranch(live.branch, saved.branch) ? 'same' : 'branch_changed'
    } else if (terminal && (!sameTerminalWorkspace(terminal, live) || !samePath(terminal.worktreePath, live.path))) state = 'path_changed'
    else if (live.hostId === 'local' && saved.hostId === 'local' && state === 'unknown') {
      const root = directory(live.path)
      state = checkLocation(saved, live, pane, root === 'present' ? directory(pane.cwd || live.path) : root)
    }
    const reason = state === 'host_changed' ? 'Host changed. Check the destination.'
      : state === 'path_changed' ? 'Workspace moved. Choose a destination in Worktree Clone.'
      : state === 'branch_changed' ? `Branch changed: ${saved.branch ?? '(none)'} → ${live?.branch ?? '(none)'}. Select this pane individually.`
      : state === 'missing' ? 'Working folder missing. Check the saved location.'
      : state === 'unknown' ? 'Cannot verify local workspace, host, branch or working folder.'
      : ''
    return { state, location, reason }
  }
}

export function sameLocation(a?: RecoveryLocation, b?: RecoveryLocation): boolean {
  return Boolean(a && b && a.path === b.path && a.hostId === b.hostId && sameBranch(a.branch, b.branch) && a.bootId === b.bootId)
}

/** Terminals can supply positive evidence for an older workspace row. Mixed hosts are ambiguous. */
export function observedHost(hostId: string | null | undefined, terminals: LiveTerminalRecord[]): string | null {
  const hosts = new Set(terminals.flatMap(t => t.executionHostId ? [t.executionHostId] : []))
  if (hostId) hosts.add(hostId)
  return hosts.size === 1 ? [...hosts][0] : null
}
