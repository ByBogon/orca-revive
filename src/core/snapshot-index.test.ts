import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { getReviveStatus } from './engine'
import { resolvePaths } from './paths'
import { listSnapshotPage, listSnapshots, retainedSnapshot, saveSnapshot, setSnapshotPinned } from './storage'

isolateTestHome()

test('paged history reflects external saves, replacement, pinning, damage and deletion without trusting cached commands', async () => {
  const paths = resolvePaths()
  mkdirSync(paths.snapshotsDir, { recursive: true })
  const file = (id: string) => join(paths.snapshotsDir, id + '.json')
  const put = (id: string, createdAtMs: number) => writeFileSync(file(id), JSON.stringify({
    id, schemaVersion: 1, createdAtMs, createdAt: new Date(createdAtMs).toISOString(), trigger: 'manual',
    runtimeId: 'secret-runtime', workspaces: [],
    summary: { workspaceCount: 0, paneCount: 0, commandPaneCount: 0, agentPaneCount: 0 }
  }))
  for (let i = 1; i <= 43; i++) put('s' + i, i)
  writeFileSync(paths.latestFile, JSON.stringify({ id: 's2' }))
  const page = (cursor: string | null = null) => listSnapshotPage(paths, cursor, 20)
  const first = page()
  assert.equal(first.items.length, 20)
  assert.equal(first.items[0].id, 's2')
  assert.equal(JSON.stringify(first).includes('secret-runtime'), false)
  const second = page(first.nextCursor)
  const third = page(second.nextCursor)
  assert.equal(third.items.length, 3)
  assert.equal(third.nextCursor, null)
  assert.deepEqual([...first.items, ...second.items, ...third.items].map(s => s.id), listSnapshots(paths).map(s => s.snapshot.id))
  first.items[0].pinned = true
  assert.equal(page().items[0].pinned, false)
  setSnapshotPinned(paths, 's2', true)
  assert.equal(page().items[0].pinned, true)
  const manual = await getReviveStatus({ paths, runtime: null, snapshotSelector: 's1', pageSize: 20 })
  assert.equal(manual.latest?.id, 's1')
  assert.equal(manual.snapshots.length, 20)
  put('s44', 44)
  writeFileSync(paths.latestFile, JSON.stringify({ id: 's44' }))
  assert.equal(page().items[0].id, 's44')
  unlinkSync(file('s43'))
  assert.equal(page().items[1].id, 's42')
  put('s42', 1)
  assert.equal(page().items[1].id, 's41')
  writeFileSync(file('s44'), '{')
  assert.throws(() => retainedSnapshot(paths, 's44'))
  const fallback = await getReviveStatus({ paths, runtime: null, pageSize: 20 })
  assert.ok(fallback.snapshotWarning)
  assert.equal(fallback.latest?.id, 's41')
  assert.equal(readFileSync(file('s44'), 'utf8'), '{')
  assert.throws(() => page('../bad'))
  assert.throws(() => listSnapshotPage(paths, null, 0))
})

test('the optional save-time index contains no identifiers or paths and can be discarded on corruption', () => {
  const paths = resolvePaths()
  const marker = 'private-identity'
  const snapshot = { schemaVersion: 1 as const, id: marker, createdAtMs: 1, createdAt: new Date(1).toISOString(),
    runtimeId: marker, trigger: 'manual' as const, workspaces: [],
    summary: { workspaceCount: 0, paneCount: 0, commandPaneCount: 0, agentPaneCount: 0 } }
  saveSnapshot(paths, snapshot, 10)
  const indexPath = join(paths.stateDir, 'snapshot-index.json')
  const raw = readFileSync(indexPath, 'utf8')
  assert.equal(raw.includes(marker) || raw.includes(paths.stateDir), false)
  writeFileSync(indexPath, raw.replace('"paneCount":0', '"paneCount":99'))
  const page = listSnapshotPage(paths, null, 20)
  assert.equal(page.items[0].paneCount, 0)
  assert.equal(page.items[0].id, marker)
  assert.equal(retainedSnapshot(paths, marker)?.runtimeId, marker)
})
