import { sameBranch } from './location'
import { matchTerminals } from './matching'
import { inspectLatestSnapshot, inspectProtection, listSnapshots, localSnapshotId, retainedSnapshot } from './storage'
import type { RevivePaths } from './paths'
import type {
  ReviveSnapshot, SavedPaneRecord, SavedWorkspaceRecord, SnapshotChange, SnapshotComparison, VisualLayoutNode
} from './types'

// Compare the structure and pane order using matched identities. Do not count focus,
// tab IDs, capture times, or connection changes as edits to the saved layout.
function layoutOf(ws: SavedWorkspaceRecord, labels: Map<SavedPaneRecord, number>): string {
  const handles = new Map(ws.panes.map((p) => [p.handle, labels.get(p)]))
  function visit(node: VisualLayoutNode): unknown {
    if (node.type === 'group') return node.tabs.map((tab) => visit(tab.panes))
    if (node.type === 'split') return [node.direction, node.ratio, visit(node.first), visit(node.second)]
    return node.handle ? handles.get(node.handle) : null
  }
  return JSON.stringify(ws.layout ? visit(ws.layout) : ws.panes.map((p) => labels.get(p)))
}

function paneFields(a: SavedPaneRecord, b: SavedPaneRecord): string[] {
  const fields: string[] = []
  if (a.cwd !== b.cwd) fields.push('cwd')
  if (a.executable !== b.executable || a.isIdleShell !== b.isIdleShell) fields.push('program')
  if (a.command !== b.command) fields.push('command')
  if (a.agent?.agent !== b.agent?.agent) fields.push('agent')
  if (a.agent?.sessionId !== b.agent?.sessionId) fields.push('session')
  if (a.agent?.profileDir !== b.agent?.profileDir || Boolean(a.agent?.profileExplicit) !== Boolean(b.agent?.profileExplicit) ||
      a.agent?.launcherExecutable !== b.agent?.launcherExecutable) fields.push('profile')
  if (Boolean(a.autoRestoreBlocked) !== Boolean(b.autoRestoreBlocked)) fields.push('auto-restore block')
  return fields
}

export function compareSnapshots(before: ReviveSnapshot, after: ReviveSnapshot): SnapshotComparison {
  const result: SnapshotComparison = {
    fromId: before.id, toId: after.id, counts: { added: 0, removed: 0, changed: 0, unchanged: 0 },
    workspaces: [], panes: [], warnings: []
  }
  const older = new Map(before.workspaces.map((ws) => [ws.worktreeId, ws]))
  const newer = new Map(after.workspaces.map((ws) => [ws.worktreeId, ws]))
  for (const worktreeId of new Set([...older.keys(), ...newer.keys()])) {
    const a = older.get(worktreeId)
    const b = newer.get(worktreeId)
    const workspaceName = b?.name ?? a!.name
    const left = a?.panes ?? []
    const right = b?.panes ?? []
    const matches = matchTerminals(left, right)
    const labels = new Map<SavedPaneRecord, number>()
    function record(pane: SavedPaneRecord, change: SnapshotChange['change'], fields: string[] = []) {
      result.counts[change] += 1
      result.panes.push({ worktreeId, workspaceName, handle: pane.handle, change, fields })
    }
    for (const [i, pane] of left.entries()) {
      labels.set(pane, i)
      const match = matches.get(pane)
      const next = match?.terminal
      if (!next) {
        if (match?.blocked) result.warnings.push(pane.handle + ' could not be uniquely matched. Counted as removed.')
        record(pane, 'removed')
        continue
      }
      labels.set(next, i)
      const fields = paneFields(pane, next)
      if (fields.length) record(next, 'changed', fields)
      else result.counts.unchanged += 1
    }
    for (const [i, pane] of right.entries()) {
      if (labels.has(pane)) continue
      labels.set(pane, left.length + i)
      record(pane, 'added')
    }
    const fields: string[] = []
    if (a && b) {
      if (a.name !== b.name) fields.push('name')
      if (!sameBranch(a.branch, b.branch)) fields.push('branch')
      if (a.worktreePath !== b.worktreePath) fields.push('path')
      if (layoutOf(a, labels) !== layoutOf(b, labels)) fields.push('layout')
      if (!fields.length) continue
    }
    result.workspaces.push({ worktreeId, workspaceName, change: !a ? 'added' : !b ? 'removed' : 'changed', fields })
  }
  return result
}

export function compareRetained(paths: RevivePaths, fromId?: string, toId?: string): SnapshotComparison {
  const items = fromId && toId ? null : listSnapshots(paths)
  const read = (id: string) => {
    const snapshot = items
      ? items.find(({ snapshot }) => snapshot.id === localSnapshotId(id))?.snapshot
      : retainedSnapshot(paths, id)
    if (!snapshot) throw new Error('Snapshot not found. Choose a retained ID from orca-revive list.')
    return snapshot
  }
  const to = toId ? read(toId) : items?.[0]?.snapshot
  const from = fromId ? read(fromId) : items?.[1]?.snapshot
  if (!from || !to) throw new Error('Save at least two snapshots before comparing.')
  const comparison = compareSnapshots(from, to)
  const protection = inspectProtection(paths)
  if (protection && from.id === protection.protectedId) {
    comparison.warnings.push('The previous snapshot is protected. Comparing it does not change the automatic restore target.')
  }
  const warning = items && inspectLatestSnapshot(paths, items).warning
  if (warning) comparison.warnings.push(warning)
  return comparison
}
