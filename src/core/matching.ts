import { agentSessionKey } from './agents'
import type { LiveTerminalRecord, LiveWorkspaceSummary, SavedPaneRecord } from './types'

type Workspace = Pick<LiveWorkspaceSummary, 'id' | 'name' | 'branch' | 'path'>

export function selectWorkspace<T extends Workspace>(workspaces: T[], selector: string): T | null {
  const prefix = /^(id|name|branch|path):/.exec(selector)
  const field = prefix?.[1]
  const value = selector.slice(prefix?.[0].length ?? 0)
  if (!value.trim()) throw new Error('Workspace selector cannot be empty.')
  if (!field) {
    const exact = workspaces.find((w) => w.id === value)
    if (exact) return exact
  }
  const branch = value.replace(/^refs\/heads\//, '')
  const matches = workspaces.filter((w) =>
    (field === 'id' && w.id === value) ||
    ((!field || field === 'name') && w.name === value) ||
    ((!field || field === 'path') && w.path === value) ||
    ((!field || field === 'branch') && w.branch?.replace(/^refs\/heads\//, '') === branch)
  )
  if (matches.length > 1) {
    throw new Error(`Ambiguous workspace "${selector}". Choose one of ${matches.map((w) => 'id:' + w.id).join(', ')}.`)
  }
  return matches[0] ?? null
}

type TerminalIdentity = Pick<LiveTerminalRecord, 'worktreeId' | 'handle' | 'ptyId' | 'tabId' | 'leafId'>
type Match<T> = { terminal?: T; blocked?: string }

// A filtered preview must never let a weak match steal another saved pane's terminal.
// Resolve the entire snapshot before applying any selection or eligibility rules.
export function matchTerminals<T extends TerminalIdentity>(
  panes: SavedPaneRecord[], terminals: T[]
): Map<SavedPaneRecord, Match<T>> {
  const byIdentity = new Map<string, T[]>()
  function identities(t: TerminalIdentity) {
    return [
      t.ptyId && JSON.stringify([t.worktreeId, 'pty', t.ptyId]),
      JSON.stringify([t.worktreeId, 'handle', t.handle]),
      t.tabId && t.leafId && JSON.stringify([t.worktreeId, 'tab', t.tabId, t.leafId]),
      t.leafId && JSON.stringify([t.worktreeId, 'leaf', t.leafId])
    ]
  }
  for (const term of terminals) {
    for (const key of identities(term)) {
      if (!key) continue
      if (!byIdentity.has(key)) byIdentity.set(key, [])
      byIdentity.get(key)!.push(term)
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
      const candidates = byIdentity.get(key)?.filter((t) => !pane.ptyId || !t.ptyId || t.ptyId === pane.ptyId)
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

// A duplicate or moved copy of a session is the same interrupted recovery.
export function blockedSessions(panes: SavedPaneRecord[], acknowledged?: ReadonlySet<string>): Set<string> {
  const sessions = new Set<string>()
  for (const pane of panes) {
    if (pane.agent && (pane.autoRestoreBlocked || acknowledged?.has(`${pane.worktreeId}::${pane.handle}`))) {
      sessions.add(agentSessionKey(pane.agent))
    }
  }
  return sessions
}
