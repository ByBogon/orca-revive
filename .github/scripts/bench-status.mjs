// Measure local status reads only. Every byte of state is synthetic.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

if (!process.features?.typescript && !process.execArgv.includes('--experimental-strip-types')) {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit' })
  process.exit(child.status ?? 1)
}
registerHooks({
  resolve(name, context, next) {
    if (name.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const url = new URL(name + '.ts', context.parentURL)
      if (fs.existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true }
    }
    return next(name, context)
  }
})

const home = fs.mkdtempSync(join(tmpdir(), 'revive-bench-'))
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, ZDOTDIR: home, PATH: home, XDG_CONFIG_HOME: join(home, 'config'),
  XDG_STATE_HOME: join(home, 'state'), ORCA_REVIVE_CONFIG_DIR: join(home, 'config'),
  ORCA_REVIVE_STATE_DIR: join(home, 'state'), ORCA_USER_DATA_PATH: join(home, 'orca')
})
try {
  const { resolvePaths } = await import('../../src/core/paths.ts')
  const paths = resolvePaths()
  fs.mkdirSync(paths.snapshotsDir, { recursive: true })
  const workspaces = Array.from({ length: 20 }, (_, i) => {
    const worktreeId = 'ws-' + i
    const worktreePath = join(home, worktreeId)
    fs.mkdirSync(worktreePath)
    return {
      name: worktreeId, worktreeId, worktreePath, branch: 'main', kind: 'worktree', hostId: 'local',
      panes: Array.from({ length: 10 }, (_, paneIndex) => ({
        handle: 'term_' + i + '_' + paneIndex, paneIndex, worktreeId, worktreePath, cwd: worktreePath, isIdleShell: false,
        command: 'npm run task' + paneIndex, argv: ['npm', 'run', 'task' + paneIndex], executable: 'npm', capturedAt: new Date(0).toISOString()
      }))
    }
  })
  for (let n = 1; n <= 100; n++) {
    const id = 'bench-' + n
    fs.writeFileSync(join(paths.snapshotsDir, id + '.json'), JSON.stringify({
      schemaVersion: 1, id, trigger: 'manual', createdAtMs: n, createdAt: new Date(n).toISOString(), runtimeId: 'bench',
      workspaces, summary: { workspaceCount: 20, paneCount: 200, commandPaneCount: 200, agentPaneCount: 0 }
    }))
  }
  fs.writeFileSync(paths.latestFile, JSON.stringify({ id: 'bench-100' }))
  // Exercise the normal save-time index as well as pre-index legacy histories.
  if (process.argv.includes('--indexed')) {
    const { retainedSnapshot, saveSnapshot } = await import('../../src/core/storage.ts')
    saveSnapshot(paths, retainedSnapshot(paths, 'bench-100'), 100)
  }
  const read = fs.readFileSync
  let reads = 0
  fs.readFileSync = function (file, ...args) {
    if (String(file).startsWith(paths.snapshotsDir + sep)) reads++
    return read.call(this, file, ...args)
  }
  syncBuiltinESMExports()
  const { getReviveStatus } = await import('../../src/core/engine.ts')
  const samples = []
  for (let i = 0; i <= 30; i++) {
    reads = 0
    const start = performance.now()
    const status = await getReviveStatus({ paths, runtime: null, binPath: null, pageSize: 20 })
    const bytes = Buffer.byteLength(JSON.stringify(status))
    samples.push({ ms: +(performance.now() - start).toFixed(2), reads, bytes, items: status.snapshots.length })
    assert.equal(status.latest?.id, 'bench-100')
    assert.equal(status.panes.length, 200)
  }
  const first = samples.shift()
  const sorted = samples.map(s => s.ms).sort((a, b) => a - b)
  const maxReads = Math.max(...samples.map(s => s.reads))
  console.log(JSON.stringify({ first, runs: samples.length, p95Ms: sorted[28], maxReads, bytes: samples[0].bytes }))
  if (!process.argv.includes('--baseline')) {
    assert.equal(first.items, 20)
    if (process.argv.includes('--indexed')) assert.ok(first.reads <= 2, 'cold indexed request should skip unselected files')
    assert.ok(maxReads <= 2, 'warm requests should read only the displayed snapshot')
  }
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
