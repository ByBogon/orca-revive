import { realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { ReviveSnapshot, SavedPaneRecord, SavedWorkspaceRecord, WslContext } from './types'
import { guestPath, windowsPath } from './wsl'

export type CapturePolicy = 'allow' | 'exclude' | 'unknown'

function within(root: string, path: string) {
  const rest = relative(root, path)
  return rest === '' || (rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest))
}

function directory(path: string) {
  try { return statSync(path).isDirectory() ? realpathSync(path) : undefined } catch { return undefined }
}

// Cache only for the duration of one observation. A symlink can be retargeted between requests.
export function captureFilter(roots: readonly string[]) {
  const cache = new Map<string, CapturePolicy>()
  // Some filesystems accept alternate case or Unicode normalization without
  // changing the spelling returned by realpath. Compare actual ancestors too.
  const identities = new Map<string, string | undefined>()
  function identity(path: string) {
    if (!identities.has(path)) {
      try {
        const entry = statSync(path)
        identities.set(path, entry.isDirectory() && entry.ino ? entry.dev + '/' + entry.ino : undefined)
      } catch { identities.set(path, undefined) }
    }
    return identities.get(path)
  }
  const resolved = roots.map(root => isAbsolute(root) ? directory(root) : undefined)
  const rootIds = new Set(resolved.flatMap(path => path && identity(path) ? [identity(path)!] : []))
  function check(path?: string): CapturePolicy {
    if (!path || !isAbsolute(path)) return 'unknown'
    const hit = cache.get(path)
    if (hit) return hit
    const absolute = resolve(path)
    const real = directory(path)
    let result: CapturePolicy = 'allow'
    for (const [i, root] of roots.entries()) {
      const canonical = resolved[i]
      if (within(root, absolute) || (canonical && real && within(canonical, real))) {
        result = 'exclude'
        break
      }
      if (!real || !canonical) result = 'unknown'
    }
    if (result !== 'exclude' && real) {
      for (let at = real; ; at = dirname(at)) {
        const id = identity(at)
        if (!id) result = 'unknown'
        else if (rootIds.has(id)) { result = 'exclude'; break }
        if (dirname(at) === at) break
      }
    }
    cache.set(path, result)
    return result
  }
  return (worktreePath?: string, cwd?: string): CapturePolicy => {
    if (!roots.length) return 'allow'
    const root = check(worktreePath)
    const pane = check(cwd)
    if (root === 'exclude' || pane === 'exclude') return 'exclude'
    return root === 'allow' && pane === 'allow' ? 'allow' : 'unknown'
  }
}

export function capturePolicy(worktreePath: string | undefined, cwd: string | undefined, roots: readonly string[]): CapturePolicy {
  return captureFilter(roots)(worktreePath, cwd)
}

// The Windows process must check exclusions in its own filesystem namespace.
// Only a live guest hook may ask it to resolve WSL UNC paths.
export function wslPolicy(
  wsl: WslContext, root: string | undefined, cwd: string, roots: readonly string[], live = true
): CapturePolicy {
  if (!roots.length) return 'allow'
  const workspace = root && guestPath(root, wsl.distro)
  const winRoot = workspace && windowsPath(workspace, wsl.distro)
  const winCwd = windowsPath(cwd, wsl.distro)
  if (!winRoot || !winCwd || process.platform !== 'win32') return 'unknown'
  const native = roots.map(r => r.startsWith('/') ? windowsPath(r, wsl.distro) : r)
  if (native.some(r => !r) || (!live && [winRoot, winCwd, ...native].some(r => r?.startsWith('\\\\')))) return 'unknown'
  return capturePolicy(winRoot, winCwd, native as string[])
}

export function visibleWslPane(ws: SavedWorkspaceRecord, pane: SavedPaneRecord, roots: readonly string[]): boolean {
  const wsl = pane.wsl
  if (!wsl || (ws.hostId !== 'local' && !ws.hostId?.startsWith('runtime:'))) return false
  return wslPolicy(wsl, ws.worktreePath, pane.cwd, roots, false) === 'allow' &&
    (ws.worktreePath === pane.worktreePath || wslPolicy(wsl, pane.worktreePath, pane.cwd, roots, false) === 'allow')
}

// This projects an older snapshot into memory only. Existing files remain user-managed.
export function permittedSnapshot(snapshot: ReviveSnapshot, roots: readonly string[]): ReviveSnapshot {
  if (!roots.length) return snapshot
  const check = captureFilter(roots)
  const workspaces: SavedWorkspaceRecord[] = []
  for (const ws of snapshot.workspaces) {
    const local = () => ws.hostId === 'local' && check(ws.worktreePath, ws.worktreePath) === 'allow'
    const panes = ws.panes.filter(p => p.wsl ? visibleWslPane(ws, p, roots) : local() && check(p.worktreePath, p.cwd) === 'allow')
    if (ws.panes.length ? !panes.length : !local()) continue
    workspaces.push({ ...ws, panes, layout: panes.length === ws.panes.length ? ws.layout : null })
  }
  const panes = workspaces.flatMap(w => w.panes)
  return { ...snapshot, workspaces, summary: {
    workspaceCount: workspaces.length, paneCount: panes.length, agentPaneCount: panes.filter(p => p.agent).length,
    commandPaneCount: panes.filter(p => p.agent || (p.command && !p.isIdleShell)).length
  } }
}

export function assertCopyAllowed(ws: SavedWorkspaceRecord, roots: readonly string[]) {
  if (!roots.length) return
  const check = captureFilter(roots)
  if (ws.hostId !== 'local' || check(ws.worktreePath, ws.worktreePath) !== 'allow' ||
      ws.panes.some(p => check(p.worktreePath, p.cwd) !== 'allow')) {
    throw new Error('Source is excluded or cannot be verified. Review exclude_roots.')
  }
}
