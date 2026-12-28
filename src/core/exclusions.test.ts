import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { capturePolicy } from './exclusions'
import { handleHookEvent, performSave, performSaveSpace, performPlanClone, getReviveStatus } from './engine'
import { resolvePaths } from './paths'
import { loadPaneHookRecords, loadLatestSnapshot } from './storage'
import { previewRestore } from './restore'
import { DEFAULT_CONFIG, parseConfigToml } from './toml'
import type { RuntimeStateSnapshot } from './types'

isolateTestHome()

function folders() {
  const root = process.env.HOME!
  const hidden = join(root, '회사 자료')
  const child = join(hidden, '내부')
  const peer = hidden + '-external'
  const alias = join(root, 'alias')
  mkdirSync(child, { recursive: true })
  mkdirSync(peer)
  symlinkSync(hidden, alias)
  return { root, hidden, child, peer, alias }
}

test('root exclusions compare path components and aliases, with no lookup when disabled', () => {
  const { hidden, child, peer, alias } = folders()
  assert.equal(capturePolicy(hidden, child, [hidden]), 'exclude')
  assert.equal(capturePolicy(peer, peer, [hidden]), 'allow')
  assert.equal(capturePolicy(peer, join(alias, '내부'), [hidden]), 'exclude')
  assert.equal(capturePolicy(peer, child, [alias]), 'exclude')
  assert.equal(capturePolicy(undefined, peer, [hidden]), 'unknown')
  assert.equal(capturePolicy(peer, undefined, [hidden]), 'unknown')
  assert.equal(capturePolicy(undefined, undefined, []), 'allow')
  assert.equal(capturePolicy(peer, join(peer, 'missing'), [hidden]), 'unknown')
  assert.deepEqual(parseConfigToml('exclude_roots = [' + JSON.stringify(hidden) + ']').exclude_roots, [hidden])
  for (const raw of ['[""]', '[3]', '["./x"]', '["~"]', 'true']) {
    assert.throws(() => parseConfigToml('exclude_roots = ' + raw))
  }
})

test('excluded cwd removes private layout, title, hook, launch, history carry and copy source', async () => {
  const { hidden, child, peer } = folders()
  const paths = resolvePaths()
  const marker = 'PRIVATE-MARKER'
  const config = { ...DEFAULT_CONFIG, auto_restore: true, exclude_roots: [hidden], restore_commands: true, allowed_programs: ['npm'] }
  const terminal = { worktreeId: 'work', worktreePath: peer, handle: 'private', title: marker }
  const runtime: RuntimeStateSnapshot = {
    runtimeId: 'boot', workspaces: [{ id: 'work', name: 'main', path: peer, hostId: 'local', branch: 'main',
      kind: 'worktree', projectId: 'p', terminalCount: 2 }],
    terminals: [terminal, { ...terminal, handle: 'public', title: 'public' }],
    liveProcesses: [terminal, { ...terminal, handle: 'public' }].map((t, i) => ({
      handle: t.handle, worktreeId: 'work', tty: 'a', shellPid: i + 1, shellPgid: 2, tpgid: 3,
      isIdle: false, isStartup: false, executable: 'npm', cwd: i ? peer : child,
      command: i ? 'npm run public' : 'npm run ' + marker
    })),
    visualLayouts: [{ worktreeId: 'work', worktreePath: peer, root: { type: 'group', tabs: [
      { tabId: 'p', title: marker, panes: { type: 'terminal', handle: 'private' } }
    ] } }],
    observedAgents: [], historySessions: []
  }
  const prior = await performSave({ paths, runtime, config: { ...config, exclude_roots: [] }, trigger: 'manual' })
  assert.ok(prior.ok)
  const before = readFileSync(prior.filePath, 'utf8')
  assert.ok(before.includes(marker))
  const hook = { paths, phase: 'start' as const, ...terminal, command: 'npm run ' + marker, cwd: child }
  handleHookEvent({ ...hook, excludeRoots: [hidden] })
  assert.equal(loadPaneHookRecords(paths).size, 0)
  const next = await performSave({ paths, runtime, config, trigger: 'timer', force: true })
  assert.ok(next.ok)
  assert.equal(readFileSync(next.filePath, 'utf8').includes(marker), false)
  assert.equal(loadLatestSnapshot(paths)?.summary.paneCount, 1)
  assert.equal(readFileSync(prior.filePath, 'utf8'), before)
  assert.equal((await getReviveStatus({ paths, runtime, config })).protection, undefined)
  const space = await performSaveSpace({ paths, runtime, config, name: 'clean' })
  assert.equal(JSON.stringify(space).includes(marker), false)
  const clone = performPlanClone({ paths, runtime, config, newWorktreeName: 'another' })
  assert.equal(JSON.stringify(clone).includes(marker), false)
  const row = previewRestore({ runtime: { ...runtime, liveProcesses: [] }, config, snapshot: prior.snapshot,
    onlyUnclaimedForBoot: true }).rows.find(r => r.handle === 'private')
  assert.equal(row?.command, undefined)
  assert.equal(row, undefined)
  assert.equal(existsSync(paths.observedSessionsFile), false)
  mkdirSync(paths.configDir, { recursive: true })
  writeFileSync(paths.configFile, 'exclude_roots = ["../invalid"]')
  assert.ok((await getReviveStatus({ paths, runtime })).config.error)
})

test('a filtered or missing process cannot fall back to a stale permitted hook or workspace', async () => {
  const { peer, hidden } = folders()
  const paths = resolvePaths()
  const terminal = { worktreeId: 'work', worktreePath: peer, handle: 'pane', ptyId: 'pty', title: 'private title' }
  const config = { ...DEFAULT_CONFIG, auto_restore: true, exclude_roots: [hidden], restore_commands: true, allowed_programs: ['npm'] }
  const runtime: RuntimeStateSnapshot = {
    runtimeId: 'boot', workspaces: [{ id: 'work', name: 'main', path: peer, hostId: 'local', branch: 'main',
      kind: 'worktree', projectId: 'p', terminalCount: 1 }],
    terminals: [terminal], visualLayouts: [], observedAgents: [], historySessions: [],
    liveProcesses: [{ ...terminal, tty: 'a', shellPid: 1, shellPgid: 2, tpgid: 3,
      isIdle: false, isStartup: false, executable: 'npm', cwd: peer, command: 'npm run allowed' }]
  }
  const first = await performSave({ paths, runtime, config, trigger: 'manual' })
  assert.ok(first.ok)
  assert.equal(first.snapshot.summary.commandPaneCount, 1)
  // The process reader omits a foreground process that moved under a private subdirectory.
  runtime.liveProcesses = []
  runtime.observedAgents = [{ workspaceId: 'work', terminalId: 'pane', sessionId: 'private-session',
    agent: 'claude', updatedAt: Date.now() }]
  handleHookEvent({ paths, ...terminal, phase: 'end', runtimeId: 'boot', cwd: peer })
  const hooks = loadPaneHookRecords(paths)
  assert.ok(hooks.size > 0)
  const next = await performSave({ paths, runtime, config, trigger: 'timer', force: true })
  assert.ok(next.ok)
  assert.equal(next.snapshot.summary.paneCount, 0)
  assert.equal(readFileSync(next.filePath, 'utf8').includes('private'), false)
  assert.equal(existsSync(paths.observedSessionsFile), false)
  for (const hookRecords of [undefined, hooks]) {
    const preview = previewRestore({ snapshot: first.snapshot, runtime, config, hookRecords, paneKeys: ['work::pane'] })
    assert.equal(preview.rows.length, 0)
  }
})

test('an existing directory alias using case or Unicode normalization follows filesystem identity', () => {
  const { root } = folders()
  const real = join(root, 'WORK-자료')
  mkdirSync(join(real, 'child'), { recursive: true })
  for (const alias of [join(root, 'work-자료'), real.normalize('NFD')]) {
    if (existsSync(alias)) {
      assert.equal(capturePolicy(root, join(alias, 'child'), [real]), 'exclude')
      assert.equal(capturePolicy(root, join(real, 'child'), [alias]), 'exclude')
    } else {
      mkdirSync(alias)
      assert.equal(capturePolicy(root, alias, [real]), 'allow')
    }
  }
})
