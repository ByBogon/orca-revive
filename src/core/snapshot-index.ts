import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ReviveSnapshot, SnapshotListItem } from './types'

// A worker-local display cache. Mutations always validate the original files.
// Only anonymous numeric metadata is checkpointed during a normal save.
type Entry = { signature: string; item: SnapshotListItem }
let directory: string | undefined
const cache = new Map<string, Entry>()

export function snapshotItem(snapshot: ReviveSnapshot): SnapshotListItem {
  return {
    id: snapshot.id, pinned: Boolean(snapshot.pinned),
    createdAt: snapshot.createdAt, createdAtMs: snapshot.createdAtMs, trigger: snapshot.trigger,
    paneCount: snapshot.summary.paneCount, commandPaneCount: snapshot.summary.commandPaneCount,
    agentPaneCount: snapshot.summary.agentPaneCount
  }
}

type Metadata = Omit<SnapshotListItem, 'id' | 'createdAt'>
type Checkpoint = { version: 1; entries: Record<string, Metadata>; checksum: string }

function signature(file: string): string {
  const stat = lstatSync(file)
  if (!stat.isFile()) throw new Error('Not a regular snapshot.')
  return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs].join('/')
}

function checksum(entries: Checkpoint['entries']) {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

// Match a filename to unchanged file metadata without putting the ID on disk again.
function lookupKey(name: string, signature: string) {
  return createHash('sha256').update(name + '/' + signature).digest('hex')
}

export function snapshotCheckpoint(files: { filePath: string; snapshot: ReviveSnapshot }[]): Checkpoint {
  const entries: Checkpoint['entries'] = {}
  for (const { filePath, snapshot } of files) {
    try {
      const stamp = signature(filePath)
      const { id, createdAt, ...item } = snapshotItem(snapshot)
      if (createdAt !== new Date(item.createdAtMs).toISOString()) continue
      entries[lookupKey(id + '.json', stamp)] = item
    } catch { /* Pruned or externally removed. */ }
  }
  return { version: 1, entries, checksum: checksum(entries) }
}

function loadCheckpoint(folder: string): Checkpoint['entries'] {
  try {
    const file = join(folder, '..', 'snapshot-index.json')
    if (!lstatSync(file).isFile()) return {}
    const data = JSON.parse(readFileSync(file, 'utf8')) as Checkpoint
    if (data?.version === 1 && data.entries && data.checksum === checksum(data.entries)) return data.entries
  } catch { /* Optional metadata. Never repair or write files during inspection. */ }
  return {}
}

function restoreItem(name: string, item?: Metadata): SnapshotListItem | undefined {
  if (!item || !/^[A-Za-z0-9._-]+\.json$/.test(name) || name.slice(0, -5).includes('..') ||
      typeof item.pinned !== 'boolean' || !Number.isFinite(item.createdAtMs) ||
      !['manual', 'timer', 'autosave', 'hook'].includes(item.trigger) ||
      ![item.paneCount, item.commandPaneCount, item.agentPaneCount].every(n => Number.isSafeInteger(n) && n >= 0)) return
  const created = new Date(item.createdAtMs)
  if (!Number.isFinite(created.getTime())) return
  return {
    id: name.slice(0, -5), createdAt: created.toISOString(), createdAtMs: item.createdAtMs,
    trigger: item.trigger, pinned: item.pinned, paneCount: item.paneCount,
    commandPaneCount: item.commandPaneCount, agentPaneCount: item.agentPaneCount
  }
}

export function snapshotSummaries(
  folder: string, read: (file: string, name: string) => ReviveSnapshot
): SnapshotListItem[] {
  if (directory !== folder) {
    directory = folder
    cache.clear()
  }
  const names = new Set(readdirSync(folder).filter(name => name.endsWith('.json')))
  for (const name of cache.keys()) if (!names.has(name)) cache.delete(name)
  const items: SnapshotListItem[] = []
  let checkpoint: Checkpoint['entries'] | undefined
  for (const name of names) {
    const file = join(folder, name)
    try {
      const stamp = signature(file)
      let entry = cache.get(name)
      if (!entry || entry.signature !== stamp) {
        checkpoint ??= loadCheckpoint(folder)
        const item = restoreItem(name, checkpoint[lookupKey(name, stamp)]) ?? snapshotItem(read(file, name))
        entry = { signature: stamp, item }
        cache.set(name, entry)
      }
      items.push({ ...entry.item })
    } catch {
      // A concurrently removed or malformed file cannot mask the remaining history.
      cache.delete(name)
    }
  }
  return items
}
