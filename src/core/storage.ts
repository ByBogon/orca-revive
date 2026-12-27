import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parentDir, sanitizeSlug, type RevivePaths } from './paths'
import type {
  JournalTargetOutcome,
  LockBusyResponse,
  MigrationLedger,
  NamedSpace,
  ObservedAgentSession,
  PaneHookRecord,
  PendingRecovery,
  RecoveryJournal,
  RestoreMode,
  ReviveSnapshot
} from './types'

export class RecoveryPendingError extends Error {
  pending: PendingRecovery
  constructor(pending: PendingRecovery) {
    super(
      `Recovery is pending (generation ${pending.generation}, state ${pending.state}). Acknowledge it before saving or restoring.`
    )
    this.name = 'RecoveryPendingError'
    this.pending = pending
  }
}

export function ensureDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
}

export function atomicWriteJson(filePath: string, data: unknown, pretty = false): void {
  ensureDir(parentDir(filePath))
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  const tempPath = `${filePath}.${suffix}.tmp`
  const content = pretty ? `${JSON.stringify(data, null, 2)}\n` : `${JSON.stringify(data)}\n`
  const fd = openSync(tempPath, 'wx', 0o600)
  try {
    writeSync(fd, content, 0, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tempPath, filePath)
}

export function readJsonIfExists<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  const raw = readFileSync(filePath, 'utf8')
  return JSON.parse(raw) as T
}

export type LockHolder = {
  pid: number
  startedAt: string
  operation: string
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

export async function withOperationLock<T>(
  paths: RevivePaths,
  operation: string,
  fn: () => Promise<T> | T
): Promise<{ locked: true; value: T } | { locked: false; busy: LockBusyResponse }> {
  ensureDir(paths.stateDir)
  const holder: LockHolder = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    operation
  }

  let acquired = false
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(paths.lockFile, 'wx', 0o600)
      try {
        writeSync(fd, `${JSON.stringify(holder)}\n`, 0, 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      acquired = true
      break
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw err
      let existing: LockHolder | null = null
      try {
        existing = JSON.parse(readFileSync(paths.lockFile, 'utf8')) as LockHolder
      } catch {
        existing = null
      }
      if (existing && isProcessAlive(existing.pid)) {
        return {
          locked: false,
          busy: {
            status: 'operation_in_progress',
            holder: existing
          }
        }
      }
      // Dead PID lock file — reclaim once.
      try {
        unlinkSync(paths.lockFile)
      } catch {
        // Another process may have already removed it.
      }
    }
  }

  if (!acquired) {
    return {
      locked: false,
      busy: { status: 'operation_in_progress' }
    }
  }

  try {
    const value = await fn()
    return { locked: true, value }
  } finally {
    try {
      unlinkSync(paths.lockFile)
    } catch {
      // Ignore cleanup errors after release.
    }
  }
}

export function isLockHeld(paths: RevivePaths): boolean {
  if (!existsSync(paths.lockFile)) return false
  try {
    const holder = JSON.parse(readFileSync(paths.lockFile, 'utf8')) as LockHolder
    return isProcessAlive(holder.pid)
  } catch {
    return false
  }
}

export function saveSnapshot(paths: RevivePaths, snapshot: ReviveSnapshot, retention: number): string {
  ensureDir(paths.snapshotsDir)
  const filePath = join(paths.snapshotsDir, `${snapshot.id}.json`)
  atomicWriteJson(filePath, snapshot)
  atomicWriteJson(paths.latestFile, {
    id: snapshot.id,
    filePath,
    createdAt: snapshot.createdAt,
    createdAtMs: snapshot.createdAtMs
  })
  pruneSnapshots(paths, Math.max(1, retention))
  return filePath
}

export function listSnapshots(paths: RevivePaths): Array<{ filePath: string; snapshot: ReviveSnapshot }> {
  if (!existsSync(paths.snapshotsDir)) return []
  const files = readdirSync(paths.snapshotsDir).filter((name) => name.endsWith('.json'))
  const items: Array<{ filePath: string; snapshot: ReviveSnapshot }> = []
  for (const name of files) {
    const filePath = join(paths.snapshotsDir, name)
    try {
      const snap = readJsonIfExists<ReviveSnapshot>(filePath)
      if (snap && snap.schemaVersion === 1 && Array.isArray(snap.workspaces)) {
        items.push({ filePath, snapshot: snap })
      }
    } catch {
      // Skip corrupted snapshot files during listing.
    }
  }
  items.sort((a, b) => b.snapshot.createdAtMs - a.snapshot.createdAtMs || b.snapshot.id.localeCompare(a.snapshot.id))
  return items
}

export function loadLatestSnapshot(paths: RevivePaths): ReviveSnapshot | null {
  const pointer = readJsonIfExists<{ id?: string; filePath?: string }>(paths.latestFile)
  if (pointer?.id) {
    const candidate = join(paths.snapshotsDir, `${pointer.id}.json`)
    const snap = readJsonIfExists<ReviveSnapshot>(candidate)
    if (snap && snap.schemaVersion === 1) return snap
  }
  const all = listSnapshots(paths)
  return all[0]?.snapshot ?? null
}

export function loadSnapshotBySelector(paths: RevivePaths, selector?: string): ReviveSnapshot | null {
  if (!selector) return loadLatestSnapshot(paths)
  if (isAbsolute(selector) && existsSync(selector)) {
    return readJsonIfExists<ReviveSnapshot>(selector)
  }
  const byId = join(paths.snapshotsDir, selector.endsWith('.json') ? selector : `${selector}.json`)
  if (existsSync(byId)) {
    return readJsonIfExists<ReviveSnapshot>(byId)
  }
  if (existsSync(selector)) {
    return readJsonIfExists<ReviveSnapshot>(selector)
  }
  return null
}

export function pruneSnapshots(paths: RevivePaths, retention: number): number {
  const all = listSnapshots(paths)
  let removed = 0
  for (let i = retention; i < all.length; i += 1) {
    try {
      unlinkSync(all[i].filePath)
      removed += 1
    } catch {
      // Ignore already deleted file.
    }
  }
  return removed
}

export function deleteSnapshot(
  paths: RevivePaths,
  selector: string
): { deleted: boolean; deletedId: string | null; nextLatestId: string | null } {
  const trimmed = selector.trim()
  const id = trimmed.endsWith('.json') ? trimmed.slice(0, -'.json'.length) : trimmed
  if (!id || id === '.' || id === '..' || id.includes('..') || !/^[A-Za-z0-9._-]+$/.test(id)) {
    throw new Error(`Invalid snapshot ID: "${selector}"`)
  }
  const targetPath = join(paths.snapshotsDir, `${id}.json`)
  if (!existsSync(targetPath)) {
    return {
      deleted: false,
      deletedId: null,
      nextLatestId: loadLatestSnapshot(paths)?.id ?? null
    }
  }
  unlinkSync(targetPath)
  const remaining = listSnapshots(paths)
  if (remaining.length > 0) {
    const next = remaining[0]
    atomicWriteJson(paths.latestFile, {
      id: next.snapshot.id,
      filePath: next.filePath,
      createdAt: next.snapshot.createdAt,
      createdAtMs: next.snapshot.createdAtMs
    })
    return { deleted: true, deletedId: id, nextLatestId: next.snapshot.id }
  }
  try {
    if (existsSync(paths.latestFile)) unlinkSync(paths.latestFile)
  } catch {
    // Ignore missing latest pointer file.
  }
  return { deleted: true, deletedId: id, nextLatestId: null }
}

export function loadJournal(paths: RevivePaths): RecoveryJournal {
  const existing = readJsonIfExists<RecoveryJournal>(paths.journalFile)
  if (existing && existing.schemaVersion === 1) {
    return {
      schemaVersion: 1,
      pending: existing.pending ?? null,
      claims: existing.claims ?? {},
      acknowledgedHistory: Array.isArray(existing.acknowledgedHistory) ? existing.acknowledgedHistory : []
    }
  }
  return {
    schemaVersion: 1,
    pending: null,
    claims: {},
    acknowledgedHistory: []
  }
}

export function generateGenerationId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `gen-${stamp}-${randomBytes(3).toString('hex')}`
}

export function beginMutation(
  paths: RevivePaths,
  mode: PendingRecovery['mode'],
  runtimeId: string,
  targets: Array<{ targetKey: string; handle?: string; worktreeId: string; command?: string }>,
  snapshotId?: string
): PendingRecovery {
  const journal = loadJournal(paths)
  if (journal.pending) {
    throw new RecoveryPendingError(journal.pending)
  }
  const now = new Date().toISOString()
  const pending: PendingRecovery = {
    generation: generateGenerationId(),
    mode,
    state: 'in_progress',
    startedAt: now,
    runtimeId,
    snapshotId,
    targets: targets.map((t) => ({
      targetKey: t.targetKey,
      handle: t.handle,
      worktreeId: t.worktreeId,
      command: t.command,
      status: 'planned',
      updatedAt: now
    }))
  }
  journal.pending = pending
  atomicWriteJson(paths.journalFile, journal, true)
  return pending
}

export function recordTargetProgress(
  paths: RevivePaths,
  generation: string,
  targetKey: string,
  status: JournalTargetOutcome['status'],
  detail?: string
): void {
  const journal = loadJournal(paths)
  if (!journal.pending || journal.pending.generation !== generation) return
  const target = journal.pending.targets.find((item) => item.targetKey === targetKey)
  if (!target) return
  target.status = status
  target.detail = detail
  target.updatedAt = new Date().toISOString()
  if (status === 'failed') {
    journal.pending.state = 'partial'
  }
  atomicWriteJson(paths.journalFile, journal, true)
}

export const MAX_JOURNAL_CLAIM_GENERATIONS = 32
export const MAX_ACKNOWLEDGED_HISTORY = 50
export const MAX_OBSERVED_SESSIONS = 256
export const MAX_PANE_HOOK_RECORDS = 256
export const PANE_HOOK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export function pruneJournal(journal: RecoveryJournal, keepRuntimeId?: string): void {
  if (journal.acknowledgedHistory.length > MAX_ACKNOWLEDGED_HISTORY) {
    journal.acknowledgedHistory = journal.acknowledgedHistory.slice(-MAX_ACKNOWLEDGED_HISTORY)
  }
  const claimKeys = Object.keys(journal.claims)
  if (claimKeys.length > MAX_JOURNAL_CLAIM_GENERATIONS) {
    claimKeys.sort((a, b) => {
      if (keepRuntimeId) {
        if (a === keepRuntimeId) return -1
        if (b === keepRuntimeId) return 1
      }
      const timeA = Date.parse(journal.claims[a]?.claimedAt ?? '') || 0
      const timeB = Date.parse(journal.claims[b]?.claimedAt ?? '') || 0
      return timeB - timeA || b.localeCompare(a)
    })
    const nextClaims: RecoveryJournal['claims'] = {}
    for (const key of claimKeys.slice(0, MAX_JOURNAL_CLAIM_GENERATIONS)) {
      nextClaims[key] = journal.claims[key]
    }
    journal.claims = nextClaims
  }
}

export function completeMutation(
  paths: RevivePaths,
  generation: string,
  runtimeId: string,
  claimedPaneKeys: Record<string, string> = {}
): void {
  const journal = loadJournal(paths)
  if (!journal.pending || journal.pending.generation !== generation) return
  const hasFailure = journal.pending.targets.some((t) => t.status === 'failed')
  if (hasFailure) {
    journal.pending.state = 'partial'
    atomicWriteJson(paths.journalFile, journal, true)
    return
  }
  journal.pending = null
  if (Object.keys(claimedPaneKeys).length > 0 || journal.claims[runtimeId]) {
    const existing = journal.claims[runtimeId] ?? {
      claimedAt: new Date().toISOString(),
      panes: {}
    }
    journal.claims[runtimeId] = {
      claimedAt: existing.claimedAt,
      panes: {
        ...existing.panes,
        ...claimedPaneKeys
      }
    }
  }
  pruneJournal(journal, runtimeId)
  atomicWriteJson(paths.journalFile, journal, true)
}

export function markBootPaneClaimed(paths: RevivePaths, runtimeId: string, paneKey: string, decision: string): void {
  const journal = loadJournal(paths)
  const existing = journal.claims[runtimeId] ?? {
    claimedAt: new Date().toISOString(),
    panes: {}
  }
  existing.panes[paneKey] = decision
  journal.claims[runtimeId] = existing
  pruneJournal(journal, runtimeId)
  atomicWriteJson(paths.journalFile, journal, true)
}

export function isBootPaneClaimed(paths: RevivePaths, runtimeId: string, paneKey: string): boolean {
  const journal = loadJournal(paths)
  return Boolean(journal.claims[runtimeId]?.panes[paneKey])
}

export function acknowledgeRecovery(paths: RevivePaths, generation: string): RecoveryJournal {
  const journal = loadJournal(paths)
  if (!journal.pending) {
    throw new Error('No pending recovery to acknowledge.')
  }
  if (journal.pending.generation !== generation) {
    throw new Error(
      `Pending recovery generation mismatch: expected "${journal.pending.generation}", got "${generation}".`
    )
  }
  journal.acknowledgedHistory.push({
    generation: journal.pending.generation,
    mode: journal.pending.mode,
    state: journal.pending.state,
    startedAt: journal.pending.startedAt,
    acknowledgedAt: new Date().toISOString(),
    targetCount: journal.pending.targets.length
  })
  journal.pending = null
  pruneJournal(journal)
  atomicWriteJson(paths.journalFile, journal, true)
  return journal
}

export function saveNamedSpace(paths: RevivePaths, space: NamedSpace): string {
  ensureDir(paths.spacesDir)
  const slug = sanitizeSlug(space.name)
  const normalized: NamedSpace = { ...space, slug }
  const filePath = join(paths.spacesDir, `${slug}.json`)
  atomicWriteJson(filePath, normalized, true)
  return filePath
}

export function loadNamedSpace(paths: RevivePaths, name: string): NamedSpace | null {
  const slug = sanitizeSlug(name)
  const filePath = join(paths.spacesDir, `${slug}.json`)
  const data = readJsonIfExists<NamedSpace>(filePath)
  if (!data || data.schemaVersion !== 1) return null
  return data
}

export function listNamedSpaces(paths: RevivePaths): NamedSpace[] {
  if (!existsSync(paths.spacesDir)) return []
  const files = readdirSync(paths.spacesDir).filter((name) => name.endsWith('.json'))
  const spaces: NamedSpace[] = []
  for (const name of files) {
    try {
      const space = readJsonIfExists<NamedSpace>(join(paths.spacesDir, name))
      if (space && space.schemaVersion === 1) spaces.push(space)
    } catch {
      // Ignore unreadable space file.
    }
  }
  spaces.sort((a, b) => b.savedAtMs - a.savedAtMs || a.name.localeCompare(b.name))
  return spaces
}

export function deleteNamedSpace(paths: RevivePaths, name: string): boolean {
  const slug = sanitizeSlug(name)
  const filePath = join(paths.spacesDir, `${slug}.json`)
  if (!existsSync(filePath)) return false
  unlinkSync(filePath)
  return true
}

export function loadMigrationLedger(paths: RevivePaths): MigrationLedger {
  const existing = readJsonIfExists<MigrationLedger>(paths.migratedFile)
  if (existing && existing.schemaVersion === 1 && existing.entries) {
    return existing
  }
  return { schemaVersion: 1, entries: {} }
}

export function saveMigrationLedger(paths: RevivePaths, ledger: MigrationLedger): void {
  atomicWriteJson(paths.migratedFile, ledger)
}

export function savePaneHookRecord(paths: RevivePaths, record: PaneHookRecord): void {
  ensureDir(paths.panesDir)
  const key = sanitizeSlug(record.handle || record.paneKey || 'unknown')
  atomicWriteJson(join(paths.panesDir, `${key}.json`), record)
}

export function loadPaneHookRecords(paths: RevivePaths): Map<string, PaneHookRecord> {
  const map = new Map<string, PaneHookRecord>()
  if (!existsSync(paths.panesDir)) return map
  for (const file of readdirSync(paths.panesDir)) {
    if (!file.endsWith('.json')) continue
    try {
      const record = readJsonIfExists<PaneHookRecord>(join(paths.panesDir, file))
      if (record && record.handle) {
        map.set(record.handle, record)
      }
    } catch {
      // Skip malformed hook record.
    }
  }
  return map
}

export function loadObservedSessions(paths: RevivePaths): Map<string, ObservedAgentSession> {
  const raw = readJsonIfExists<Record<string, ObservedAgentSession>>(paths.observedSessionsFile)
  const map = new Map<string, ObservedAgentSession>()
  if (!raw) return map
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === 'object' && v.terminalId) {
      map.set(k, v)
    }
  }
  return map
}

export function prunePaneHookRecords(
  paths: RevivePaths,
  options: {
    activeHandles?: ReadonlySet<string>
    maxRecords?: number
    maxAgeMs?: number
    nowMs?: number
  } = {}
): number {
  if (!existsSync(paths.panesDir)) return 0
  const maxRecords = options.maxRecords ?? MAX_PANE_HOOK_RECORDS
  const maxAgeMs = options.maxAgeMs ?? PANE_HOOK_MAX_AGE_MS
  const nowMs = options.nowMs ?? Date.now()
  let activeCount = 0
  let removed = 0
  const remainingInactive: Array<{ filePath: string; updatedMs: number }> = []

  for (const file of readdirSync(paths.panesDir)) {
    if (!file.endsWith('.json')) continue
    const filePath = join(paths.panesDir, file)
    let record: PaneHookRecord | null = null
    try {
      record = readJsonIfExists<PaneHookRecord>(filePath)
    } catch {
      record = null
    }
    if (record?.handle && options.activeHandles?.has(record.handle)) {
      activeCount += 1
      continue
    }
    const updatedMs = record?.updatedAt ? Date.parse(record.updatedAt) : NaN
    if (Number.isFinite(updatedMs) && nowMs - updatedMs > maxAgeMs) {
      try {
        unlinkSync(filePath)
        removed += 1
      } catch {
        // Ignore already removed hook file.
      }
      continue
    }
    remainingInactive.push({ filePath, updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0 })
  }

  const allowedInactive = Math.max(0, maxRecords - activeCount)
  if (remainingInactive.length > allowedInactive) {
    remainingInactive.sort((a, b) => b.updatedMs - a.updatedMs)
    for (let i = allowedInactive; i < remainingInactive.length; i += 1) {
      try {
        unlinkSync(remainingInactive[i].filePath)
        removed += 1
      } catch {
        // Ignore already removed hook file.
      }
    }
  }
  return removed
}

export function pruneObservedSessionEntries(
  entries: ObservedAgentSession[],
  options: {
    activeHandles?: ReadonlySet<string>
    maxEntries?: number
  } = {}
): ObservedAgentSession[] {
  const maxEntries = options.maxEntries ?? MAX_OBSERVED_SESSIONS
  const deduped = new Map<string, ObservedAgentSession>()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !entry.terminalId) continue
    const existing = deduped.get(entry.terminalId)
    if (!existing || entry.updatedAt >= existing.updatedAt) {
      deduped.set(entry.terminalId, entry)
    }
  }
  const sorted = [...deduped.values()].sort((a, b) => {
    const activeA = options.activeHandles?.has(a.terminalId) ? 1 : 0
    const activeB = options.activeHandles?.has(b.terminalId) ? 1 : 0
    if (activeA !== activeB) return activeB - activeA
    return b.updatedAt - a.updatedAt
  })
  return sorted.slice(0, Math.max(0, maxEntries))
}

export function saveObservedSessions(
  paths: RevivePaths,
  sessions: Map<string, ObservedAgentSession>,
  options: {
    activeHandles?: ReadonlySet<string>
    maxEntries?: number
  } = {}
): void {
  const pruned = pruneObservedSessionEntries([...sessions.values()], options)
  const obj: Record<string, ObservedAgentSession> = {}
  for (const entry of pruned) {
    obj[entry.terminalId] = entry
  }
  atomicWriteJson(paths.observedSessionsFile, obj)
}

export function generateSnapshotId(nowMs = Date.now()): string {
  const iso = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
  return `snap-${iso}-${randomBytes(3).toString('hex')}`
}

export type RestoreModeCheck = RestoreMode
