import { createHash } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { agentBootClaim, splitCommandLine } from './agents'
import type { LiveTerminalRecord, LiveWorkspaceSummary, SavedPaneRecord } from './types'

type Workspace = Pick<LiveWorkspaceSummary, 'id' | 'rawId' | 'name' | 'branch' | 'path'>

export function selectWorkspace<T extends Workspace>(workspaces: T[], selector: string): T | null {
  const prefix = /^(id|name|branch|path):/.exec(selector)
  const field = prefix?.[1]
  const value = selector.slice(prefix?.[0].length ?? 0)
  if (!value.trim()) throw new Error('Workspace selector cannot be empty.')
  if (!field) {
    const exact = workspaces.filter((w) => w.id === value || (w.rawId !== undefined && w.rawId === value))
    if (exact.length === 1) return exact[0]
    if (exact.length > 1) {
      throw new Error(`Ambiguous workspace "${selector}". Choose one of ${exact.map((w) => 'id:' + w.id).join(', ')}.`)
    }
  }
  const branch = value.replace(/^refs\/heads\//, '')
  const matches = workspaces.filter((w) =>
    (field === 'id' && (w.id === value || (w.rawId !== undefined && w.rawId === value))) ||
    ((!field || field === 'name') && w.name === value) ||
    ((!field || field === 'path') && w.path === value) ||
    ((!field || field === 'branch') && w.branch?.replace(/^refs\/heads\//, '') === branch)
  )
  if (matches.length > 1) {
    throw new Error(`Ambiguous workspace "${selector}". Choose one of ${matches.map((w) => 'id:' + w.id).join(', ')}.`)
  }
  return matches[0] ?? null
}

type TerminalIdentity = Pick<LiveTerminalRecord, 'worktreeId' | 'rawWorktreeId' | 'handle' | 'ptyId' | 'tabId' | 'leafId'>
type Match<T> = { terminal?: T; blocked?: string }

// A filtered preview must never let a weak match steal another saved pane's terminal.
// Resolve the entire snapshot before applying any selection or eligibility rules.
export function matchTerminals<T extends TerminalIdentity>(
  panes: SavedPaneRecord[], terminals: T[], mode: 'standard' | 'tab-leaf' = 'standard'
): Map<SavedPaneRecord, Match<T>> {
  const byIdentity = new Map<string, T[]>()
  function identities(t: TerminalIdentity) {
    const stable = t.tabId && t.leafId && JSON.stringify([t.worktreeId, 'tab', t.tabId, t.leafId])
    if (mode === 'tab-leaf') return [stable]
    return [
      t.ptyId && JSON.stringify([t.worktreeId, 'pty', t.ptyId]),
      JSON.stringify([t.worktreeId, 'handle', t.handle]),
      stable,
      t.leafId && JSON.stringify([t.worktreeId, 'leaf', t.leafId])
    ]
  }
  for (const term of terminals) {
    const wsIds = term.rawWorktreeId && term.rawWorktreeId !== term.worktreeId
      ? [term.worktreeId, term.rawWorktreeId]
      : [term.worktreeId]
    for (const wsId of wsIds) {
      for (const key of identities(wsId === term.worktreeId ? term : { ...term, worktreeId: wsId })) {
        if (!key) continue
        if (!byIdentity.has(key)) byIdentity.set(key, [])
        byIdentity.get(key)!.push(term)
      }
    }
  }
  const matches = new Map<SavedPaneRecord, Match<T>>()
  const owners = new Map<string, { rank: number; pane: SavedPaneRecord | null }>()
  function reservations(t: T) {
    return t.ptyId ? ['pty:' + t.ptyId, 'handle:' + t.handle] : ['handle:' + t.handle]
  }
  for (const pane of panes) {
    for (const [rank, key] of identities(pane).entries()) {
      if (!key) continue
      const candidates = byIdentity.get(key)?.filter((t) => mode === 'tab-leaf' || !pane.ptyId || !t.ptyId || t.ptyId === pane.ptyId)
      if (!candidates?.length) continue
      if (candidates.length !== 1) {
        matches.set(pane, { blocked: 'ambiguous terminal match' })
        break
      }
      const terminal = candidates[0]
      matches.set(pane, { terminal })
      for (const id of reservations(terminal)) {
        const current = owners.get(id)
        if (!current || current.rank > rank) owners.set(id, { rank, pane })
        else if (current.rank === rank) current.pane = null
      }
      break
    }
  }
  for (const [pane, { terminal }] of matches) {
    if (terminal && reservations(terminal).some((key) => owners.get(key)?.pane !== pane)) {
      matches.set(pane, { blocked: 'terminal match conflicts with another saved pane' })
    }
  }
  return matches
}

type Invocation = Pick<SavedPaneRecord, 'command' | 'argv' | 'executable' | 'wsl'> & { cwd?: string }

// Compare all words, including empty arguments. For expansions and shell syntax
// require the original spelling. Never put command text or paths in a boot key.
export function commandClaim(worktreeId: string | undefined, invocation: Invocation): string | undefined {
  const { cwd, command, executable } = invocation
  if (!worktreeId || !cwd || !isAbsolute(cwd)) return
  const words = command ? splitCommandLine(command) : invocation.argv
  if (!words?.length || !words[0]) return
  const key = JSON.stringify([
    worktreeId, invocation.wsl ? [invocation.wsl.distro.toLowerCase(), invocation.wsl.uid, cwd] : resolve(cwd),
    executable || words[0], command && /[|&;<>()$`*?[\]{}~#\\\n]/.test(command) ? command.trim() : words
  ])
  return 'command:' + createHash('sha256').update(key).digest('hex')
}

export function launchClaim(pane: Invocation & Pick<SavedPaneRecord, 'agent' | 'worktreeId'>): string | undefined {
  return pane.agent ? agentBootClaim(pane.agent) : commandClaim(pane.worktreeId, pane)
}

// Moving or duplicating a blocked launch does not authorize an automatic retry.
export function blockedLaunches(panes: SavedPaneRecord[], acknowledged?: ReadonlySet<string>): Set<string> {
  const blocked = new Set<string>()
  for (const pane of panes) {
    if (pane.autoRestoreBlocked || acknowledged?.has(`${pane.worktreeId}::${pane.handle}`)) {
      const key = launchClaim(pane)
      if (key) blocked.add(key)
    }
  }
  return blocked
}
