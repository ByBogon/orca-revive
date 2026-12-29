import { isRecognizedAgentExecutable, isValidSessionId } from './agents'
import { snapshotCheckpoint, snapshotSummaries } from './snapshot-index'
import { readReports, recordReport } from './reports'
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
  statSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parentDir, sanitizeSlug, spaceNameKey, spaceSlug, type RevivePaths } from './paths'
import { validWsl } from './wsl'
import type {
  JournalTargetOutcome,
  LaunchObservation,
  LockBusyResponse,
  MigrationLedger,
  NamedSpace,
  ObservedAgentSession,
  PaneHookRecord,
  PendingRecovery,
  RecoveryJournal,
  SnapshotProtection,
  SnapshotPage,
  RestoreMode,
  ReviveSnapshot,
  SavedWorkspaceRecord,
  VisualLayoutNode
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

type LockResult<T> = { locked: true; value: T } | { locked: false; busy: LockBusyResponse }

function acquireOperationLock(paths: RevivePaths, operation: string): LockResult<() => void> {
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
        // A concurrent writer can be between exclusive creation and its first write.
        try {
          if (Date.now() - statSync(paths.lockFile).mtimeMs < 30_000) {
            return { locked: false, busy: { status: 'operation_in_progress' } }
          }
        } catch {
          continue
        }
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

  const release = () => {
    try {
      unlinkSync(paths.lockFile)
    } catch {
      // Ignore cleanup errors after release.
    }
  }
  return { locked: true, value: release }
}

export function withOperationLockSync<T>(paths: RevivePaths, operation: string, fn: () => T): LockResult<T> {
  const lock = acquireOperationLock(paths, operation)
  if (!lock.locked) return lock
  try {
    return { locked: true, value: fn() }
  } finally {
    lock.value()
  }
}

export async function withOperationLock<T>(
  paths: RevivePaths,
  operation: string,
  fn: () => Promise<T> | T
): Promise<LockResult<T>> {
  const lock = acquireOperationLock(paths, operation)
  if (!lock.locked) return lock
  try {
    return { locked: true, value: await fn() }
  } finally {
    lock.value()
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

type SnapshotFile = { filePath: string; snapshot: ReviveSnapshot }

export function localSnapshotId(selector: string): string {
  const trimmed = selector.trim()
  const id = trimmed.endsWith('.json') ? trimmed.slice(0, -5) : trimmed
  if (!id || id.includes('..') || id === '.' || !/^[A-Za-z0-9._-]+$/.test(id)) {
    throw new Error('Invalid snapshot ID. Use an ID from orca-revive list.')
  }
  return id
}

function validLayout(node: VisualLayoutNode): boolean {
  if (!node) return false
  if (node.type === 'group') return Array.isArray(node.tabs) && node.tabs.every((tab) => tab && validLayout(tab.panes))
  if (node.type === 'split') {
    return (node.direction === 'horizontal' || node.direction === 'vertical') &&
      validLayout(node.first) && validLayout(node.second)
  }
  return node.type === 'terminal' && (node.handle == null || typeof node.handle === 'string')
}

function validWorkspace(ws: SavedWorkspaceRecord): boolean {
  if (!ws || typeof ws.worktreeId !== 'string' || !ws.worktreeId ||
      (ws.rawWorktreeId != null && typeof ws.rawWorktreeId !== 'string') ||
      typeof ws.worktreePath !== 'string' ||
      typeof ws.name !== 'string' || (ws.branch != null && typeof ws.branch !== 'string') ||
      (ws.layout != null && !validLayout(ws.layout)) || !Array.isArray(ws.panes)) return false
  const handles = new Set<string>()
  for (const pane of ws.panes) {
    if (!pane || typeof pane.handle !== 'string' || !pane.handle || handles.has(pane.handle) ||
        pane.worktreeId !== ws.worktreeId || typeof pane.cwd !== 'string' || typeof pane.isIdleShell !== 'boolean' ||
        (pane.wsl !== undefined && !validWsl(pane.wsl)) ||
        [pane.command, pane.executable, pane.ptyId, pane.tabId, pane.leafId].some((field) => field != null && typeof field !== 'string') ||
        (pane.argv != null && (!Array.isArray(pane.argv) || pane.argv.some((arg) => typeof arg !== 'string'))) ||
        (pane.autoRestoreBlocked !== undefined && typeof pane.autoRestoreBlocked !== 'boolean')) return false
    const agent = pane.agent
    if (agent != null && (typeof agent.agent !== 'string' || typeof agent.sessionId !== 'string' ||
        (agent.launcherExecutable != null && typeof agent.launcherExecutable !== 'string') ||
        (agent.profileDir != null && typeof agent.profileDir !== 'string') ||
        (agent.profileExplicit != null && typeof agent.profileExplicit !== 'boolean'))) return false
    handles.add(pane.handle)
  }
  return true
}

function readSnapshot(filePath: string, expectedId?: string): ReviveSnapshot {
  let snap: ReviveSnapshot | null
  try {
    snap = readJsonIfExists<ReviveSnapshot>(filePath)
  } catch {
    throw new Error('Snapshot is unreadable or contains invalid JSON.')
  }
  return validateSnapshot(snap, expectedId)
}

function validateSnapshot(snap: ReviveSnapshot | null, expectedId?: string): ReviveSnapshot {
  if (!snap || snap.schemaVersion !== 1 || typeof snap.id !== 'string' || !snap.id ||
      (expectedId !== undefined && snap.id !== expectedId) ||
      typeof snap.runtimeId !== 'string' || typeof snap.createdAt !== 'string' ||
      !Number.isFinite(snap.createdAtMs) || !['manual', 'timer', 'hook', 'autosave'].includes(snap.trigger) ||
      (snap.pinned !== undefined && typeof snap.pinned !== 'boolean') ||
      !Array.isArray(snap.workspaces) || !snap.summary ||
      ![snap.summary.workspaceCount, snap.summary.paneCount, snap.summary.commandPaneCount, snap.summary.agentPaneCount]
        .every((count) => Number.isSafeInteger(count) && count >= 0)) {
    throw new Error('Snapshot metadata is invalid.')
  }
  const keys = new Set<string>()
  const workspaces = new Set<string>()
  for (const ws of snap.workspaces) {
    if (!validWorkspace(ws) || workspaces.has(ws.worktreeId)) throw new Error('Invalid workspace in snapshot.')
    workspaces.add(ws.worktreeId)
    for (const pane of ws.panes) {
      const key = ws.worktreeId + '::' + pane.handle
      if (keys.has(key)) throw new Error('Duplicate pane in snapshot.')
      keys.add(key)
    }
  }
  if (snap.summary.paneCount !== keys.size || snap.summary.workspaceCount !== workspaces.size) {
    throw new Error('Snapshot counts do not match its contents.')
  }
  return snap
}

export function protectionReason(previous: ReviveSnapshot, next: ReviveSnapshot): SnapshotProtection['protectionReason'] | null {
  if (next.trigger === 'manual') return null
  const count = (workspace: ReviveSnapshot['workspaces'][number]) => workspace.panes.filter(pane =>
    pane.agent ? isValidSessionId(pane.agent.sessionId) : !pane.isIdleShell && pane.command && pane.executable &&
      !isRecognizedAgentExecutable(pane.executable)).length
  const counts = new Map(next.workspaces.map(ws => [ws.worktreeId, count(ws)]))
  let drop = false
  for (const ws of previous.workspaces) {
    const prior = count(ws)
    const current = counts.get(ws.worktreeId)
    if (!prior || current === undefined) continue
    if (!current) return 'empty'
    if (prior >= 4 && current * 2 <= prior) drop = true
  }
  return drop ? 'large_drop' : null
}

function protectedPointer(paths: RevivePaths): SnapshotProtection | undefined {
  try {
    const pointer = readJsonIfExists<Partial<SnapshotProtection> & { id?: string }>(paths.latestFile)
    if (!pointer?.protectedId || typeof pointer.protectedId !== 'string' || pointer.id === pointer.protectedId ||
        !['empty', 'large_drop'].includes(pointer.protectionReason ?? '') ||
        localSnapshotId(pointer.protectedId) !== pointer.protectedId) return
    return { protectedId: pointer.protectedId, protectionReason: pointer.protectionReason! }
  } catch { return }
}

export function inspectProtection(paths: RevivePaths): SnapshotProtection | undefined {
  const protection = protectedPointer(paths)
  if (!protection) return
  try {
    if (retainedSnapshot(paths, protection.protectedId)) return protection
  } catch { /* Keep the reference visible even when its snapshot cannot be opened. */ }
  return { ...protection, warning: 'Protected snapshot is missing or damaged. Review the history and release protection.' }
}

function writeLatest(paths: RevivePaths, { filePath, snapshot }: SnapshotFile, protection?: SnapshotProtection) {
  atomicWriteJson(paths.latestFile, {
    id: snapshot.id, filePath, createdAt: snapshot.createdAt, createdAtMs: snapshot.createdAtMs, ...protection
  })
}

export function releaseProtection(paths: RevivePaths, selector: string) {
  const protection = protectedPointer(paths)
  if (!protection || protection.protectedId !== localSnapshotId(selector)) {
    throw new Error('Protected snapshot changed. Refresh the history before releasing it.')
  }
  const snapshot = loadLatestSnapshot(paths)
  if (!snapshot) throw new Error('Latest snapshot missing.')
  writeLatest(paths, { snapshot, filePath: join(paths.snapshotsDir, snapshot.id + '.json') })
  return { released: protection.protectedId }
}

export function saveSnapshot(
  paths: RevivePaths, snapshot: ReviveSnapshot, retention: number, prior?: ReviveSnapshot | null
): string {
  validateSnapshot(snapshot, localSnapshotId(snapshot.id))
  let protection = protectedPointer(paths)
  if (!protection && snapshot.trigger !== 'manual') {
    const previous = prior === undefined ? loadLatestSnapshot(paths) : prior
    if (previous && previous.id !== snapshot.id && !previous.pinned) {
      const reason = protectionReason(previous, snapshot)
      if (reason) protection = { protectedId: previous.id, protectionReason: reason }
    }
  }
  const filePath = join(paths.snapshotsDir, snapshot.id + '.json')
  atomicWriteJson(filePath, snapshot)
  writeLatest(paths, { filePath, snapshot }, protection)
  pruneSnapshots(paths, Math.max(1, retention))
  return filePath
}

export function latestId(paths: RevivePaths): string | null {
  const pointer = readJsonIfExists<{ id?: string }>(paths.latestFile)
  if (!pointer && !existsSync(paths.latestFile)) return null
  if (!pointer?.id || localSnapshotId(pointer.id) !== pointer.id) throw new Error('Invalid latest snapshot reference.')
  return pointer.id
}

export function listSnapshotPage(paths: RevivePaths, cursor: string | null, limit: number): SnapshotPage {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Choose a page size from 1 to 100.')
  const summaries = existsSync(paths.snapshotsDir) ? snapshotSummaries(paths.snapshotsDir, (file, name) => {
    const id = localSnapshotId(name)
    if (name !== id + '.json') throw new Error('Invalid snapshot file name.')
    return readSnapshot(file, id)
  }) : []
  let current: string | null = null
  try { current = latestId(paths) } catch { /* A separate inspection reports pointer damage. */ }
  summaries.sort((a, b) => Number(b.id === current) - Number(a.id === current) ||
    b.createdAtMs - a.createdAtMs || b.id.localeCompare(a.id))
  const start = cursor === null ? 0 : summaries.findIndex(s => s.id === cursor) + 1
  if (cursor !== null && !start) throw new Error('Snapshot history changed. Refresh the first page.')
  const items = summaries.slice(start, start + limit)
  return { items, nextCursor: start + limit < summaries.length ? items[items.length - 1].id : null }
}

export function displayedSnapshot(paths: RevivePaths, page: SnapshotPage, selector?: string) {
  const first = page.items[0]?.id
  const exists = Boolean(first || (existsSync(paths.snapshotsDir) && readdirSync(paths.snapshotsDir).some(n => n.endsWith('.json'))))
  let currentId: string | null
  let damaged = false
  try {
    currentId = latestId(paths)
    damaged = Boolean(currentId ? currentId !== first : exists)
  } catch {
    damaged = true
    currentId = null
  }
  let snapshot: ReviveSnapshot | null = null
  const id = selector ?? first
  if (id) {
    try {
      if (localSnapshotId(id) === id) snapshot = retainedSnapshot(paths, id)
      if (!snapshot && id === currentId) damaged = true
    } catch { damaged = true }
  }
  return { snapshot, currentId, ...(damaged ? {
    warning: 'Latest snapshot or its reference is missing or damaged. Automatic actions are paused. Save a new snapshot or explicitly select a valid ID.'
  } : {}) }
}

export function listSnapshots(paths: RevivePaths): SnapshotFile[] {
  if (!existsSync(paths.snapshotsDir)) return []
  const items: SnapshotFile[] = []
  for (const name of readdirSync(paths.snapshotsDir)) {
    if (!name.endsWith('.json')) continue
    const filePath = join(paths.snapshotsDir, name)
    try {
      const id = localSnapshotId(name)
      if (name === id + '.json') items.push({ filePath, snapshot: readSnapshot(filePath, id) })
    } catch {
      // Keep damaged files intact. Only validated records can be listed, pruned or executed.
    }
  }
  let current: string | null = null
  try { current = latestId(paths) } catch { /* Inspection reports a damaged pointer separately. */ }
  items.sort((a, b) => Number(b.snapshot.id === current) - Number(a.snapshot.id === current) ||
    b.snapshot.createdAtMs - a.snapshot.createdAtMs || b.snapshot.id.localeCompare(a.snapshot.id))
  return items
}

// Only inspection may fall back to a different record. Hooks, timers and untargeted
// restores must never use an older set of commands because the current one is damaged.
export function loadLatestSnapshot(paths: RevivePaths): ReviveSnapshot | null {
  try {
    const id = latestId(paths)
    if (id) return readSnapshot(join(paths.snapshotsDir, id + '.json'), id)
    if (!existsSync(paths.snapshotsDir) || !readdirSync(paths.snapshotsDir).some((name) => name.endsWith('.json'))) {
      return null
    }
  } catch {
    // Report a stable diagnostic without including any fragment of the saved JSON.
  }
  throw new Error('Latest snapshot or its reference is missing or damaged. Automatic actions are paused. Save a new snapshot or explicitly select a valid ID.')
}

export function inspectLatestSnapshot(paths: RevivePaths, items?: SnapshotFile[]): {
  snapshot: ReviveSnapshot | null; warning?: string
} {
  try {
    return { snapshot: loadLatestSnapshot(paths) }
  } catch (err) {
    const snapshot = (items ?? listSnapshots(paths))[0]?.snapshot ?? null
    return { snapshot, warning: (err as Error).message }
  }
}

export function retainedSnapshot(paths: RevivePaths, selector: string): ReviveSnapshot | null {
  const id = localSnapshotId(selector)
  const filePath = join(paths.snapshotsDir, id + '.json')
  return existsSync(filePath) ? readSnapshot(filePath, id) : null
}

export function loadSnapshotBySelector(paths: RevivePaths, selector?: string): ReviveSnapshot | null {
  if (selector === undefined) return loadLatestSnapshot(paths)
  if (!isAbsolute(selector) && !selector.includes('/') && !selector.includes('\\')) {
    const local = retainedSnapshot(paths, selector)
    if (local) return local
  }
  return existsSync(selector) ? readSnapshot(selector) : null
}

export function pruneSnapshots(paths: RevivePaths, retention: number): number {
  const protectedId = protectedPointer(paths)?.protectedId
  const files = listSnapshots(paths)
  const unpinned = files.filter(({ snapshot }) => !snapshot.pinned && snapshot.id !== protectedId)
  let removed = 0
  for (const item of unpinned.slice(Math.max(1, retention))) {
    try {
      unlinkSync(item.filePath)
      removed += 1
    } catch {
      // Ignore already deleted files.
    }
  }
  // Reuse the originals already validated for pruning. A cache failure cannot undo a save.
  try { atomicWriteJson(join(paths.stateDir, 'snapshot-index.json'), snapshotCheckpoint(files)) } catch { /* optional */ }
  return removed
}

export function setSnapshotPinned(paths: RevivePaths, selector: string, pinned: boolean) {
  const snapshot = retainedSnapshot(paths, selector)
  if (!snapshot) throw new Error('Snapshot not found. Refresh the history.')
  if (typeof pinned !== 'boolean') throw new Error('Expected a boolean pin state.')
  if (Boolean(snapshot.pinned) !== pinned) {
    atomicWriteJson(join(paths.snapshotsDir, snapshot.id + '.json'), { ...snapshot, pinned })
  }
  if (pinned && protectedPointer(paths)?.protectedId === snapshot.id) releaseProtection(paths, snapshot.id)
  return { snapshotId: snapshot.id, pinned }
}

export function inspectSnapshotDeletion(paths: RevivePaths, selector: string) {
  const id = localSnapshotId(selector)
  const snapshot = retainedSnapshot(paths, id)
  const protection = protectedPointer(paths)
  const protectedSnapshot = protection?.protectedId === id
  const lastNormal = Boolean(protection && latestId(paths) === id &&
    !listSnapshots(paths).some(item => item.snapshot.id !== id && item.snapshot.id !== protection.protectedId))
  return { id, dryRun: true, deleted: false, pinned: Boolean(snapshot?.pinned),
    ...(protectedSnapshot || lastNormal ? { protected: true } : {}),
    wouldDelete: Boolean(snapshot && !snapshot.pinned && !protectedSnapshot && !lastNormal) }
}

export function deleteSnapshot(
  paths: RevivePaths, selector: string
): { deleted: boolean; deletedId: string | null; nextLatestId: string | null } {
  const { id, wouldDelete, pinned, protected: blocked } = inspectSnapshotDeletion(paths, selector)
  if (blocked) throw new Error('Release protection before deleting the protected snapshot or the last regular snapshot.')
  if (pinned) throw new Error('Unpin the snapshot before deleting it.')
  const current = inspectLatestSnapshot(paths)
  if (!wouldDelete) return { deleted: false, deletedId: null, nextLatestId: current.snapshot?.id ?? null }
  unlinkSync(join(paths.snapshotsDir, id + '.json'))
  const protection = protectedPointer(paths)
  const next = listSnapshots(paths).find(item => item.snapshot.id !== protection?.protectedId)
  if (!current.warning && current.snapshot?.id === id) {
    if (next) writeLatest(paths, next, protection)
    else if (existsSync(paths.latestFile)) unlinkSync(paths.latestFile)
  }
  return { deleted: true, deletedId: id, nextLatestId: next?.snapshot.id ?? null }
}

function validPending(pending: PendingRecovery): boolean {
  return Boolean(pending && typeof pending.generation === 'string' && pending.generation &&
    typeof pending.runtimeId === 'string' && typeof pending.startedAt === 'string' &&
    ['rehydrate', 'restore', 'recreate', 'clone', 'space-open', 'hook-rehydrate'].includes(pending.mode) &&
    ['in_progress', 'partial', 'interrupted'].includes(pending.state) &&
    Array.isArray(pending.targets) && pending.targets.every((target) =>
      target && typeof target.targetKey === 'string' && typeof target.worktreeId === 'string' &&
      ['planned', 'sent', 'created', 'skipped', 'failed'].includes(target.status)))
}

export function loadJournal(paths: RevivePaths): RecoveryJournal {
  if (!existsSync(paths.journalFile)) {
    return { schemaVersion: 1, pending: null, claims: {}, acknowledgedHistory: [] }
  }
  try {
    const existing = readJsonIfExists<RecoveryJournal>(paths.journalFile)
    if (existing?.schemaVersion === 1 && (existing.pending === null || validPending(existing.pending)) &&
        (existing.claims === undefined || (existing.claims && typeof existing.claims === 'object' &&
          !Array.isArray(existing.claims) && Object.values(existing.claims).every((item) =>
            item?.panes && typeof item.panes === 'object' && !Array.isArray(item.panes) &&
            (item.launches === undefined || (item.launches && typeof item.launches === 'object' &&
              !Array.isArray(item.launches) && Object.values(item.launches).every((launch) =>
                launch && typeof launch.handle === 'string' && typeof launch.updatedAt === 'string' &&
                ['queued', 'unverified', 'verified', 'failed'].includes(launch.state))))))) &&
        (existing.acknowledgedHistory === undefined || (Array.isArray(existing.acknowledgedHistory) &&
          existing.acknowledgedHistory.every((entry) => entry && typeof entry.generation === 'string' &&
            (entry.targetKeys === undefined || Array.isArray(entry.targetKeys)))))) {
      return {
        schemaVersion: 1, pending: existing.pending, claims: existing.claims ?? {},
        ...readReports(existing.reports),
        acknowledgedHistory: existing.acknowledgedHistory ?? []
      }
    }
  } catch {
    // A broken journal cannot safely establish that there is no outstanding operation.
  }
  throw new Error('Recovery journal is invalid or unreadable. Preserve journal.json and inspect it before continuing.')
}

export function generateGenerationId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `gen-${stamp}-${randomBytes(3).toString('hex')}`
}

export function beginMutation(
  paths: RevivePaths,
  mode: PendingRecovery['mode'],
  runtimeId: string,
  targets: Array<Pick<JournalTargetOutcome, 'targetKey' | 'handle' | 'ptyId' | 'worktreeId' | 'command'>>,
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
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    targets: targets.map((t) => ({
      targetKey: t.targetKey,
      ...(t.handle !== undefined ? { handle: t.handle } : {}),
      ...(t.ptyId !== undefined ? { ptyId: t.ptyId } : {}),
      worktreeId: t.worktreeId,
      ...(t.command !== undefined ? { command: t.command } : {}),
      status: 'planned',
      updatedAt: now
    }))
  }
  // Invalidate stale rechecks in the same write that establishes this
  // attempt. Keep duplicate guards even if the host never replies.
  if (snapshotId) {
    const keys = new Set(targets.map(target => target.targetKey))
    for (const launch of Object.values(journal.claims[runtimeId]?.launches ?? {})) {
      if (launch.snapshotId === snapshotId && launch.paneKey && keys.has(launch.paneKey)) launch.superseded = true
    }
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
  detail?: string,
  progress: {
    claim?: string
    launchKey?: string
    worktreeId?: string
    createdHandle?: string
    verification?: JournalTargetOutcome['verification']
  } = {}
): void {
  const journal = loadJournal(paths)
  if (!journal.pending || journal.pending.generation !== generation) throw new Error('Recovery generation changed')
  const target = journal.pending.targets.find((item) => item.targetKey === targetKey)
  if (!target) throw new Error('Recovery target missing')
  target.status = status
  if (detail !== undefined) target.detail = detail
  else delete target.detail
  if (progress.verification) target.verification = progress.verification
  if (progress.createdHandle) {
    target.handle = progress.createdHandle
    delete target.ptyId
  }
  if (progress.worktreeId) target.worktreeId = progress.worktreeId
  target.updatedAt = new Date().toISOString()
  if ((status === 'sent' || status === 'created') && progress.claim) {
    // Commit both identities in the same write as the send outcome, even if a later send fails.
    const panes = claimsFor(journal, journal.pending.runtimeId)
    if (target.handle) panes[target.handle] = progress.claim
    if (target.ptyId) panes[target.ptyId] = progress.claim
    if (progress.launchKey) panes[progress.launchKey] = progress.claim
    pruneJournal(journal, journal.pending.runtimeId)
  }
  if (progress.launchKey && target.handle && progress.verification) {
    rememberLaunch(journal, journal.pending.runtimeId, progress.launchKey, {
      ...(journal.pending.snapshotId !== undefined ? { snapshotId: journal.pending.snapshotId } : {}),
      paneKey: target.targetKey,
      state: progress.verification,
      handle: target.handle,
      ...(target.ptyId !== undefined ? { ptyId: target.ptyId } : {}),
      updatedAt: target.updatedAt
    })
  }
  if (status === 'failed') {
    journal.pending.state = 'partial'
    recordReport(journal, 'partial')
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

function claimsFor(journal: RecoveryJournal, runtimeId: string): Record<string, string> {
  journal.claims[runtimeId] ??= { claimedAt: new Date().toISOString(), panes: {} }
  return journal.claims[runtimeId].panes
}

function rememberLaunch(journal: RecoveryJournal, boot: string, key: string, observation: LaunchObservation) {
  claimsFor(journal, boot)
  const launches = journal.claims[boot].launches ??= {}
  // Only unresolved observations need to outlive a completed recovery.
  if (observation.state === 'verified') delete launches[key]
  else {
    const prior = launches[key]
    if (prior && Date.parse(prior.updatedAt) >= Date.parse(observation.updatedAt)) {
      observation.updatedAt = new Date(Date.parse(prior.updatedAt) + 1).toISOString()
    }
    launches[key] = observation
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
  recordReport(journal, hasFailure ? 'partial' : 'complete')
  if (hasFailure) {
    journal.pending.state = 'partial'
    atomicWriteJson(paths.journalFile, journal, true)
    return
  }
  journal.pending = null
  for (const [key, decision] of Object.entries(claimedPaneKeys)) {
    claimsFor(journal, runtimeId)[key] ??= decision
  }
  pruneJournal(journal, runtimeId)
  atomicWriteJson(paths.journalFile, journal, true)
}

export function markBootPaneClaimed(
  paths: RevivePaths, runtimeId: string, paneKey: string, decision: string, ptyId?: string, launchKey?: string,
  snapshotId?: string, savedKey?: string, stablePane?: string
): void {
  const journal = loadJournal(paths)
  const panes = claimsFor(journal, runtimeId)
  panes[paneKey] = decision
  if (stablePane) panes[stablePane] = decision
  if (ptyId) panes[ptyId] = decision
  if (launchKey) {
    panes[launchKey] = decision
    if (decision === 'queued' || decision === 'unverified') {
      rememberLaunch(journal, runtimeId, launchKey, {
        state: decision,
        ...(snapshotId !== undefined ? { snapshotId } : {}),
        ...(savedKey !== undefined ? { paneKey: savedKey } : {}),
        handle: paneKey,
        ...(ptyId !== undefined ? { ptyId } : {}),
        updatedAt: new Date().toISOString()
      })
    }
  }
  pruneJournal(journal, runtimeId)
  atomicWriteJson(paths.journalFile, journal, true)
}

export function isBootPaneClaimed(paths: RevivePaths, runtimeId: string, paneKey: string): boolean {
  const journal = loadJournal(paths)
  return Boolean(journal.claims[runtimeId]?.panes[paneKey])
}

export function acknowledgedPaneKeys(journal: RecoveryJournal, snapshotId: string): Set<string> {
  return new Set(journal.acknowledgedHistory.flatMap((entry) =>
    entry.snapshotId === snapshotId ? entry.targetKeys ?? [] : []
  ))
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
  recordReport(journal, 'acknowledged')
  const { runtimeId, mode, targets, snapshotId } = journal.pending
  journal.acknowledgedHistory.push({
    generation: journal.pending.generation,
    mode: journal.pending.mode,
    state: journal.pending.state,
    startedAt: journal.pending.startedAt,
    acknowledgedAt: new Date().toISOString(),
    targetCount: targets.length,
    ...(snapshotId ? { snapshotId, targetKeys: targets.map((target) => target.targetKey) } : {})
  })
  if (mode === 'rehydrate' || mode === 'restore' || mode === 'hook-rehydrate') {
    // Acknowledgement releases the journal, never authorizes an automatic retry.
    for (const target of targets) {
      const panes = claimsFor(journal, runtimeId)
      if (target.handle) panes[target.handle] ??= 'acknowledged'
      if (target.ptyId) panes[target.ptyId] ??= 'acknowledged'
    }
  }
  journal.pending = null
  pruneJournal(journal, runtimeId)
  atomicWriteJson(paths.journalFile, journal, true)
  return journal
}

function validSpace(space: NamedSpace | null): space is NamedSpace {
  return Boolean(space && space.schemaVersion === 1 && typeof space.name === 'string' &&
    typeof space.slug === 'string' && Number.isFinite(space.savedAtMs) && validWorkspace(space.workspace))
}

function locateSpace(paths: RevivePaths, name: string) {
  const slug = spaceSlug(name)
  const filePath = join(paths.spacesDir, `${slug}.json`)
  const read = (path: string) => {
    const data = readJsonIfExists<NamedSpace>(path)
    if (!validSpace(data)) {
      throw new Error('Invalid saved space. Check the file before modifying it.')
    }
    return spaceNameKey(data.name) === spaceNameKey(name) ? data : null
  }
  if (existsSync(filePath)) return { filePath, slug, data: read(filePath) }
  // v1 generated ASCII-only slugs. Never use an old file for a different display name.
  let legacy: string | undefined
  try { legacy = sanitizeSlug(name) } catch { /* No previous ASCII representation. */ }
  if (legacy && legacy !== slug) {
    const path = join(paths.spacesDir, `${legacy}.json`)
    if (existsSync(path)) {
      const data = read(path)
      if (data) return { filePath: path, slug: legacy, data }
    }
  }
  return { filePath, slug, data: null }
}

export function saveNamedSpace(paths: RevivePaths, space: NamedSpace): string {
  if (!validSpace(space)) throw new Error('Invalid named space or workspace.')
  const { filePath, slug, data } = locateSpace(paths, space.name)
  if (!data && existsSync(filePath)) throw new Error('A different space uses this filename. Choose a different name.')
  atomicWriteJson(filePath, { ...space, slug }, true)
  return filePath
}

export function loadNamedSpace(paths: RevivePaths, name: string): NamedSpace | null {
  return locateSpace(paths, name).data
}

export function listNamedSpaces(paths: RevivePaths): NamedSpace[] {
  if (!existsSync(paths.spacesDir)) return []
  const files = readdirSync(paths.spacesDir).filter((name) => name.endsWith('.json'))
  const spaces: NamedSpace[] = []
  for (const name of files) {
    try {
      const space = readJsonIfExists<NamedSpace>(join(paths.spacesDir, name))
      if (validSpace(space)) spaces.push(space)
    } catch {
      // Ignore unreadable space file.
    }
  }
  spaces.sort((a, b) => b.savedAtMs - a.savedAtMs || a.name.localeCompare(b.name))
  return spaces
}

export function deleteNamedSpace(paths: RevivePaths, name: string): boolean {
  const { filePath, data } = locateSpace(paths, name)
  if (!data) return false
  unlinkSync(filePath)
  return true
}

export function loadMigrationLedger(paths: RevivePaths): MigrationLedger {
  if (!existsSync(paths.migratedFile)) return { schemaVersion: 1, entries: {} }
  try {
    const ledger = readJsonIfExists<MigrationLedger>(paths.migratedFile)
    if (ledger?.schemaVersion === 1 && ledger.entries && typeof ledger.entries === 'object' && !Array.isArray(ledger.entries) &&
        Object.entries(ledger.entries).every(([key, entry]) =>
          entry?.sourceKey === key && typeof entry.fingerprint === 'string' && typeof entry.sourceWorktreeId === 'string' &&
          typeof entry.targetWorktreeId === 'string' && typeof entry.targetName === 'string' &&
          (entry.launchFingerprints === undefined || (Array.isArray(entry.launchFingerprints) &&
            entry.launchFingerprints.every((item) => item === null || typeof item === 'string'))))) {
      return ledger
    }
  } catch {
    // An unreadable ledger is not evidence that this destination was never copied.
  }
  throw new Error('Migration ledger is invalid or unreadable. Inspect migrated.json before copying.')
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
      if (record && record.handle && (record.wsl === undefined || validWsl(record.wsl))) {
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
