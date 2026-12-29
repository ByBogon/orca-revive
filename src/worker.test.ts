import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deserialize, serialize } from 'node:v8'
import type { JsonValue } from 'orca'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { performSave } from './core/engine'
import { findNonJsonPaths } from './core/json'
import { resolvePaths } from './core/paths'
import { listSnapshots, loadJournal, loadObservedSessions, saveNamedSpace, savePaneHookRecord } from './core/storage'
import { DEFAULT_CONFIG } from './core/toml'
import * as main from './worker'
import { isolateTestHome } from '../tests/isolated-home'

isolateTestHome()

function makeFixture() {
  return {
    __check_fixture__: {
      runtimeId: 'rt-test',
      status: {
        latest: {
          id: 'snap-1',
          createdAt: '2026-12-27T00:00:00.000Z',
          createdAtMs: 1798290000000,
          runtimeId: 'rt-test',
          trigger: 'manual',
          summary: {
            workspaceCount: 1,
            paneCount: 2,
            commandPaneCount: 2,
            agentPaneCount: 1
          }
        },
        snapshots: [
          {
            id: 'snap-1',
            createdAt: '2026-12-27T00:00:00.000Z',
            createdAtMs: 1798290000000,
            trigger: 'manual',
            paneCount: 2,
            commandPaneCount: 2,
            agentPaneCount: 1
          }
        ],
        panes: [
          {
            key: 'repo::/ws::term_1',
            handle: 'term_1',
            worktreeId: 'repo::/ws',
            workspaceName: 'ws',
            cwd: '/ws',
            program: 'claude',
            agent: 'claude',
            sessionId: 'sess-123456',
            command: 'claude --resume sess-123456',
            decision: 'will_resume_agent',
            reason: 'resume claude session sess-123456',
            targetHandle: 'term_1'
          },
          {
            key: 'repo::/ws::term_2',
            handle: 'term_2',
            worktreeId: 'repo::/ws',
            workspaceName: 'ws',
            cwd: '/ws',
            program: 'ssh',
            command: 'ssh staging',
            decision: 'will_relaunch',
            reason: 'relaunch ssh',
            targetHandle: 'term_2'
          }
        ],
        recovery: {
          pending: null,
          acknowledgedCount: 0
        },
        config: {
          path: '~/.config/orca-revive/config.toml',
          exists: true,
          source: 'file',
          auto_save: true,
          auto_restore: false,
          restore_commands: true,
          resume_agents: true,
          match_program_basename: true,
          retention: 10,
          allowed_programs: ['claude', 'ssh'],
          agent_launchers: []
        },
        install: {
          binPath: '/usr/local/bin/orca-revive',
          shells: [
            { shell: 'zsh', rcPath: '~/.zshrc', state: 'installed' },
            { shell: 'bash', rcPath: '~/.bashrc', state: 'missing' },
            { shell: 'fish', rcPath: '~/.config/fish/config.fish', state: 'missing' }
          ]
        },
        spaces: [],
        workspaces: [
          {
            id: 'repo::/ws',
            name: 'ws',
            path: process.env.HOME!, hostId: 'local',
            branch: 'refs/heads/main',
            projectId: 'repo',
            kind: 'worktree',
            terminalCount: 2
          }
        ],
        runtimeId: 'rt-test',
        lockBusy: false
      }
    }
  }
}

test('worker answers panel requests, tracks agent sessions, and updates status bar', async () => {
  const host = mockHost({ storage: makeFixture() as unknown as Record<string, JsonValue> })
  const worker = await mountWorker(main, { host })

  const status = await worker.request('revive.status')
  assert.equal(status.latest?.id, 'snap-1')
  assert.equal(status.panes.length, 2)

  // Save creates a new snapshot, posts revive.changed, and manual delete removes it
  const saved = await worker.request('revive.save')
  assert.equal(saved.status.snapshots.length, 2)
  assert.ok(worker.posts.some((p) => p.event === 'revive.changed'))
  const deletedSnap = await worker.request('revive.snapshot.delete', { snapshotId: saved.snapshotId })
  assert.equal(deletedSnap.deleted, true)
  assert.equal(deletedSnap.status.snapshots.length, 1)
  assert.equal(deletedSnap.status.latest?.id, 'snap-1')

  // Save space and delete space
  const spaceRes = await worker.request('revive.space.save', { name: 'dev-stack' })
  assert.equal(spaceRes.space.slug, 'dev-stack')
  assert.equal(spaceRes.status.spaces.length, 1)
  const delRes = await worker.request('revive.space.delete', { name: 'dev-stack' })
  assert.equal(delRes.deleted, true)

  // Clone plan & apply
  const plan = await worker.request('revive.clone.plan', {
    sourceWorktreeId: 'repo::/ws',
    newWorktreeName: 'copy-ws'
  })
  assert.equal(plan.rows[0].action, 'create')
  const applied = await worker.request('revive.clone.apply', {
    sourceWorktreeId: 'repo::/ws',
    newWorktreeName: 'copy-ws'
  })
  assert.equal(applied.report.applied, 1)

  // Observe agent status event and persist sessionId
  await worker.emit('agent.status.changed', {
    workspaceId: 'repo::/ws',
    paneKey: 'tab-1:pane-1',
    terminalId: 'term_9',
    state: 'working',
    receivedAt: 1798290005000,
    sessionId: 'sess-live-999'
  })
  const stored = host.data().storage.observed_sessions as Record<string, { sessionId?: string }>
  assert.equal(stored.term_9.sessionId, 'sess-live-999')

  // Terminal focus & one-click CLI setup handlers
  const focusRes = await worker.request('revive.terminal.focus', { terminalId: 'term_1' })
  assert.equal(focusRes.focused, true)
  const installRes = await worker.request('revive.install.setup', { shell: 'bash' })
  assert.equal(installRes.binAction, 'linked')
  assert.equal(installRes.status.install.shells.find((s) => s.shell === 'bash')?.state, 'installed')

  // Palette commands respond cleanly and notify
  const cmdOut = await worker.command('revive.inspectStatus')
  assert.match(String(cmdOut), /2 of 2 panes/)
  const installCmdOut = await worker.command('revive.installCli')
  assert.match(String(installCmdOut), /Installed orca-revive/)
  assert.ok(host.callsOf('notifications.show').length >= 1)

  assert.ok(host.callsOf('statusBar.update').length >= 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker blocks save/restore when recovery is pending until acknowledged', async () => {
  const fixture = makeFixture()
  fixture.__check_fixture__.status.recovery.pending = {
    generation: 'gen-blocked-1',
    mode: 'rehydrate',
    state: 'partial',
    startedAt: '2026-12-27T00:00:00.000Z',
    runtimeId: 'rt-test',
    targets: []
  } as never
  const host = mockHost({ storage: fixture as unknown as Record<string, JsonValue> })
  const worker = await mountWorker(main, { host })

  await assert.rejects(() => worker.request('revive.save'), /Recovery pending/)
  const ack = await worker.request('revive.recovery.ack', { generation: 'gen-blocked-1' })
  assert.equal(ack.status.recovery.pending, null)
  const saved = await worker.request('revive.save')
  assert.ok(saved.snapshotId)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

function createFastMockOrcaBin(dir: string): string {
  const scriptPath = join(dir, 'mock-orca.sh')
  const script = `#!/bin/sh
if [ "$1" = "status" ]; then
  printf '%s\\n' '{"ok":true,"result":{"runtime":{"id":"rt-worker-mock"}}}'
elif [ "$1" = "terminal" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '{"ok":true,"result":{"terminals":[{"handle":"term_rotated_1","ptyId":"repo::/ws/main@@workerpty1","worktreeId":"repo::/ws/main","worktreePath":"/ws/main","branch":"refs/heads/main","tabId":"tab_1","leafId":"leaf_1","title":"Claude"}],"visualLayouts":[{"worktreeId":"repo::/ws/main","worktreePath":"/ws/main","root":{"type":"group","tabs":[{"tabId":"tab_1","title":"Claude","panes":{"type":"terminal","handle":"term_rotated_1","tabId":"tab_1","leafId":"leaf_1"}}]}}]}}'
elif [ "$1" = "agent" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '{"ok":true,"result":{"agents":[]}}'
elif [ "$1" = "worktree" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '{"ok":true,"result":{"worktrees":[{"id":"repo::/ws/main","displayName":"main","path":"/ws/main","branch":"refs/heads/main","repoId":"repo"}]}}'
else
  printf '%s\\n' '{"ok":true,"result":{"terminal":{"handle":"term_split_2"}}}'
fi
`
  writeFileSync(scriptPath, script, 'utf8')
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

async function waitFor(predicate: () => boolean, describe: () => string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms: ${describe()}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('worker auto_restore runs once per daemon boot generation and skips re-activation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-worker-'))
  const prevConfigDir = process.env.ORCA_REVIVE_CONFIG_DIR
  const prevStateDir = process.env.ORCA_REVIVE_STATE_DIR
  const prevOrcaBin = process.env.ORCA_BIN
  const configDir = join(root, 'config')
  const stateDir = join(root, 'state')
  process.env.ORCA_REVIVE_CONFIG_DIR = configDir
  process.env.ORCA_REVIVE_STATE_DIR = stateDir
  process.env.ORCA_BIN = createFastMockOrcaBin(root)

  try {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'config.toml'),
      [
        'auto_restore = true',
        'settle_ms = 0',
        'allowed_programs = ["claude"]',
        ''
      ].join('\n'),
      'utf8'
    )

    const paths = resolvePaths()
    await performSave({
      paths,
      config: { ...DEFAULT_CONFIG, auto_restore: true, settle_ms: 0, allowed_programs: ['claude'] },
      trigger: 'manual',
      nowMs: 1000,
      runtime: {
        runtimeId: 'orca-worker',
        workspaces: [
          {
            id: 'repo::/ws/main',
            name: 'main',
            path: process.env.HOME!,
            branch: 'refs/heads/main',
            projectId: 'repo',
            kind: 'worktree', hostId: 'local',
            terminalCount: 1
          }
        ],
        terminals: [
          {
            handle: 'term_old_1',
            ptyId: 'repo::/ws/main@@workerpty1',
            worktreeId: 'repo::/ws/main',
            worktreePath: process.env.HOME!,
            tabId: 'tab_1',
            title: 'Claude'
          }
        ],
        visualLayouts: [],
        observedAgents: [
          {
            terminalId: 'term_old_1',
            workspaceId: 'repo::/ws/main',
            agent: 'claude',
            sessionId: 'sess-worker-boot-1',
            state: 'done',
            updatedAt: 1000
          }
        ],
        historySessions: []
      }
    })

    const mockResults = {
      'workspace.list': {
        workspaces: [
          {
            id: 'repo::/ws/main',
            name: 'main',
            path: process.env.HOME!,
            branch: 'refs/heads/main',
            projectId: 'repo',
            project: 'demo',
            kind: 'worktree',
            hostId: 'local',
            status: {
              state: 'inactive',
              unread: false,
              terminalCount: 1,
              lastActivityAt: null
            }
          }
        ],
        truncated: false
      },
      'terminal.list': {
        terminals: [{ id: 'term_rotated_1', title: 'Claude' }],
        truncated: false
      },
      'agents.list': { agents: [] },
      'agent.listSessions': { sessions: [], truncated: false },
      'terminal.sendText': { accepted: true }
    }

    const host1 = mockHost({ results: mockResults })
    const worker1 = await mountWorker(main, { host: host1 })
    await waitFor(
      () => worker1.posts.some((p) => p.event === 'revive.changed'),
      () => JSON.stringify({ logs: worker1.logs, refusals: host1.refusals, calls: host1.calls.map((c) => c.method), posts: worker1.posts })
    )

    const firstSends = host1.callsOf('terminal.sendText')
    assert.equal(firstSends.length, 1)
    assert.deepEqual(firstSends[0], {
      terminalId: 'term_rotated_1',
      text: ' claude --resume sess-worker-boot-1',
      enter: true
    })

    const claimEntries = Object.values(loadJournal(paths).claims)
    assert.equal(claimEntries.length, 1)
    assert.equal(claimEntries[0].panes.term_rotated_1, 'will_resume_agent')
    assert.equal(claimEntries[0].panes['repo::/ws/main@@workerpty1'], 'will_resume_agent')

    await worker1.deactivate()

    // Re-activating in the same boot generation must not send again.
    const host2 = mockHost({ results: mockResults })
    const worker2 = await mountWorker(main, { host: host2 })
    await waitFor(
      () => worker2.posts.some((p) => p.event === 'revive.changed'),
      () => JSON.stringify({ logs: worker2.logs, refusals: host2.refusals, calls: host2.calls.map((c) => c.method), posts: worker2.posts })
    )
    assert.equal(host2.callsOf('terminal.sendText').length, 0)
    await worker2.deactivate()
  } finally {
    if (prevConfigDir === undefined) delete process.env.ORCA_REVIVE_CONFIG_DIR
    else process.env.ORCA_REVIVE_CONFIG_DIR = prevConfigDir
    if (prevStateDir === undefined) delete process.env.ORCA_REVIVE_STATE_DIR
    else process.env.ORCA_REVIVE_STATE_DIR = prevStateDir
    if (prevOrcaBin === undefined) delete process.env.ORCA_BIN
    else process.env.ORCA_BIN = prevOrcaBin
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker preserves explicit config.toml values over Orca Settings defaults and refreshes on settings change', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-settings-'))
  const prevConfigDir = process.env.ORCA_REVIVE_CONFIG_DIR
  const prevStateDir = process.env.ORCA_REVIVE_STATE_DIR
  const prevOrcaBin = process.env.ORCA_BIN
  const configDir = join(root, 'config')
  const stateDir = join(root, 'state')
  process.env.ORCA_REVIVE_CONFIG_DIR = configDir
  process.env.ORCA_REVIVE_STATE_DIR = stateDir
  process.env.ORCA_BIN = createFastMockOrcaBin(root)

  try {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'config.toml'),
      [
        'resume_agents = false',
        'match_program_basename = true',
        'retention = 25',
        ''
      ].join('\n'),
      'utf8'
    )

    const host = mockHost({
      settings: {
        resumeAgents: true,
        matchProgramBasename: false,
        retention: 10,
        allowedPrograms: 'ssh, top'
      },
      results: {
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false }
      }
    })
    const worker = await mountWorker(main, { host })
    const status = await worker.request('revive.status')
    assert.equal(status.config.resume_agents, false)
    assert.equal(status.config.match_program_basename, true)
    assert.equal(status.config.retention, 25)
    assert.deepEqual(status.config.allowed_programs, ['ssh', 'top'])
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    // Verify settings.onDidChange immediately emits revive.changed
    const holder: { onSettingsChange: (() => void) | null } = { onSettingsChange: null }
    const posted: string[] = []
    const noop = () => ({ dispose() {} })
    await main.default({
      api: { major: 1, minor: 10 },
      commands: { register: noop },
      events: { on: noop },
      hooks: { on: noop },
      host: {
        has: () => false,
        call: async () => ({ workspaces: [], agents: [], sessions: [], truncated: false })
      },
      panels: {
        handle: noop,
        post: (event: string) => {
          posted.push(event)
        }
      },
      storage: {
        get: async () => makeFixture().__check_fixture__,
        set: async () => {},
        delete: async () => {},
        keys: async () => [],
        onDidChange: noop
      },
      settings: {
        get: async () => ({}),
        set: async () => {},
        onDidChange: (cb: () => void) => {
          holder.onSettingsChange = cb
          return { dispose() {} }
        }
      },
      secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
      grantedCapabilities: [],
      log: () => {}
    } as never)
    assert.ok(holder.onSettingsChange, 'expected worker to subscribe to orca.settings.onDidChange')
    holder.onSettingsChange()
    await waitFor(
      () => posted.includes('revive.changed'),
      () => JSON.stringify({ posted })
    )
    main.deactivate()
  } finally {
    if (prevConfigDir === undefined) delete process.env.ORCA_REVIVE_CONFIG_DIR
    else process.env.ORCA_REVIVE_CONFIG_DIR = prevConfigDir
    if (prevStateDir === undefined) delete process.env.ORCA_REVIVE_STATE_DIR
    else process.env.ORCA_REVIVE_STATE_DIR = prevStateDir
    if (prevOrcaBin === undefined) delete process.env.ORCA_BIN
    else process.env.ORCA_BIN = prevOrcaBin
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker honors configured debounce_ms for auto_save and defaults space.save to focused workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-debounce-'))
  const prevConfigDir = process.env.ORCA_REVIVE_CONFIG_DIR
  const prevStateDir = process.env.ORCA_REVIVE_STATE_DIR
  const prevOrcaBin = process.env.ORCA_BIN
  const configDir = join(root, 'config')
  const stateDir = join(root, 'state')
  process.env.ORCA_REVIVE_CONFIG_DIR = configDir
  process.env.ORCA_REVIVE_STATE_DIR = stateDir
  process.env.ORCA_BIN = createFastMockOrcaBin(root)

  try {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'config.toml'),
      ['auto_save = true', 'debounce_ms = 30', ''].join('\n'),
      'utf8'
    )

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'repo::/ws/main',
              name: 'main',
              path: process.env.HOME!,
              branch: 'refs/heads/main',
              projectId: 'repo',
              project: 'demo',
              kind: 'worktree',
              hostId: 'local',
              status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
            },
            {
              id: 'repo::/ws/second',
              name: 'second',
              path: '/ws/second',
              branch: 'refs/heads/feat',
              projectId: 'repo',
              project: 'demo',
              kind: 'worktree',
              hostId: 'local',
              status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
            }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'repo::/ws/second',
          branch: 'refs/heads/feat',
          displayName: 'second',
          terminals: []
        },
        'terminal.list': { terminals: [], truncated: false },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false }
      }
    })
    const worker = await mountWorker(main, { host })

    // Default space.save uses workspace.readContext (repo::/ws/second).
    const savedSpace = await worker.request('revive.space.save', { name: 'focused-space' })
    assert.equal(savedSpace.space.sourceWorktreeId, 'repo::/ws/second')

    // Emitting workspace.created schedules autosave using debounce_ms = 30 (not hardcoded 5000ms).
    await worker.emit('workspace.created', {
      workspaceId: 'repo::/ws/second',
      kind: 'worktree',
      path: '/ws/second',
      branch: 'refs/heads/feat'
    })
    await waitFor(
      () => worker.posts.some((p) => p.event === 'revive.changed' && Boolean((p.payload as { latest?: unknown })?.latest)),
      () => JSON.stringify({ posts: worker.posts, logs: worker.logs, refusals: worker.refusals }),
      3000
    )
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    if (prevConfigDir === undefined) delete process.env.ORCA_REVIVE_CONFIG_DIR
    else process.env.ORCA_REVIVE_CONFIG_DIR = prevConfigDir
    if (prevStateDir === undefined) delete process.env.ORCA_REVIVE_STATE_DIR
    else process.env.ORCA_REVIVE_STATE_DIR = prevStateDir
    if (prevOrcaBin === undefined) delete process.env.ORCA_BIN
    else process.env.ORCA_BIN = prevOrcaBin
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker mirrors agents.list sessionIds into observed-sessions.json without status events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-mirror-'))
  const prevConfigDir = process.env.ORCA_REVIVE_CONFIG_DIR
  const prevStateDir = process.env.ORCA_REVIVE_STATE_DIR
  const prevOrcaBin = process.env.ORCA_BIN
  const configDir = join(root, 'config')
  const stateDir = join(root, 'state')
  process.env.ORCA_REVIVE_CONFIG_DIR = configDir
  process.env.ORCA_REVIVE_STATE_DIR = stateDir
  process.env.ORCA_BIN = createFastMockOrcaBin(root)

  try {
    mkdirSync(configDir, { recursive: true })
    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'repo::/ws/main',
              name: 'main',
              path: process.env.HOME!,
              branch: 'refs/heads/main',
              projectId: 'repo',
              project: 'demo',
              kind: 'worktree',
              hostId: 'local',
              status: { state: 'inactive', unread: false, terminalCount: 1, lastActivityAt: null }
            }
          ],
          truncated: false
        },
        'terminal.list': {
          terminals: [{ id: 'term_rotated_1', title: 'Codex' }],
          truncated: false
        },
        'agents.list': {
          agents: [
            {
              terminalId: 'term_rotated_1',
              agent: 'codex',
              sessionId: '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7',
              title: 'Live Codex',
              state: 'working',
              stateStartedAt: 1798290005000
            }
          ]
        },
        'agent.listSessions': { sessions: [], truncated: false }
      }
    })
    const worker = await mountWorker(main, { host })
    await worker.request('revive.status')

    const mirrored = loadObservedSessions(resolvePaths())
    assert.equal(mirrored.get('term_rotated_1')?.agent, 'codex')
    assert.equal(mirrored.get('term_rotated_1')?.sessionId, '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7')

    const stored = host.data().storage.observed_sessions as Record<string, { sessionId?: string }>
    assert.equal(stored.term_rotated_1.sessionId, '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    if (prevConfigDir === undefined) delete process.env.ORCA_REVIVE_CONFIG_DIR
    else process.env.ORCA_REVIVE_CONFIG_DIR = prevConfigDir
    if (prevStateDir === undefined) delete process.env.ORCA_REVIVE_STATE_DIR
    else process.env.ORCA_REVIVE_STATE_DIR = prevStateDir
    if (prevOrcaBin === undefined) delete process.env.ORCA_BIN
    else process.env.ORCA_BIN = prevOrcaBin
    rmSync(root, { recursive: true, force: true })
  }
})

test('rejected terminal input leaves a partial recovery and no successful boot claim', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-rejected-send-'))
  const configDir = join(root, 'config')
  const overrides = {
    HOME: root,
    ZDOTDIR: root,
    XDG_CONFIG_HOME: join(root, '.config'),
    ORCA_USER_DATA_PATH: join(root, 'orca'),
    ORCA_REVIVE_CONFIG_DIR: configDir,
    ORCA_REVIVE_STATE_DIR: join(root, 'state'),
    ORCA_BIN: createFastMockOrcaBin(root),
    PATH: root
  }
  const previous = { ...process.env }
  try {
    Object.assign(process.env, overrides)
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, 'config.toml'), 'allowed_programs = ["claude"]\n', 'utf8')
    const paths = resolvePaths()
    const id = 'repo::/ws/main'
    const terminalId = 'term_rotated_1'
    const workspace = {
      id, name: 'main', path: process.env.HOME!, branch: 'refs/heads/main',
      projectId: 'repo', project: 'demo', kind: 'worktree' as const, hostId: 'local'
    }
    await performSave({
      paths,
      config: { ...DEFAULT_CONFIG, allowed_programs: ['claude'] },
      trigger: 'manual',
      runtime: {
        runtimeId: 'rt-1',
        workspaces: [{ ...workspace, terminalCount: 1 }],
        terminals: [{ handle: terminalId, worktreeId: id, worktreePath: workspace.path }],
        visualLayouts: [],
        historySessions: [],
        observedAgents: [
          { terminalId, workspaceId: id, agent: 'claude', state: 'done', sessionId: 'sess-test-1234', updatedAt: 1 }
        ]
      }
    })
    savePaneHookRecord(paths, {
      handle: terminalId, state: 'idle', cwd: workspace.path, updatedAt: new Date().toISOString()
    })
    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [{
            ...workspace,
            status: { state: 'inactive', unread: false, terminalCount: 1, lastActivityAt: null }
          }],
          truncated: false
        },
        'terminal.list': { terminals: [{ id: terminalId, title: 'Test' }], truncated: false },
        'agents.list': { agents: [] },
        'agent.listSessions': { sessions: [], truncated: false },
        'terminal.sendText': { accepted: false }
      }
    })
    const worker = await mountWorker(main, { host })
    try {
      const { result } = await worker.request('revive.restore', { mode: 'rehydrate' })
      const journal = loadJournal(paths)
      assert.equal(host.callsOf('terminal.sendText').length, 1)
      assert.equal(result.executed, 0)
      assert.equal(result.failed, 1)
      assert.equal(journal.pending?.state, 'partial')
      assert.equal(Object.values(journal.claims).some((c) => Boolean(c.panes[terminalId])), false)
    } finally {
      await worker.deactivate()
    }
  } finally {
    for (const key of Object.keys(overrides)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker preview and restore restrict execution to the supplied pane keys', async () => {
  const host = mockHost({ storage: makeFixture() as unknown as Record<string, JsonValue> })
  const worker = await mountWorker(main, { host })
  try {
    const paneKeys = ['repo::/ws::term_2']
    const preview = await worker.request('revive.preview', { mode: 'rehydrate', paneKeys })
    assert.equal(preview.counts.total, 1)
    assert.equal(preview.counts.willResumeAgent, 0)
    const { result } = await worker.request('revive.restore', { mode: 'rehydrate', paneKeys })
    assert.deepEqual(result.outcomes.map((o) => o.targetKey), paneKeys)
    const empty = await worker.request('revive.restore', { mode: 'rehydrate', paneKeys: [] })
    assert.equal(empty.result.executed, 0)
  } finally {
    await worker.deactivate()
  }
})

function ordinaryTerminalFixture(config: string, results: Record<string, unknown> = {}) {
  const paths = resolvePaths()
  mkdirSync(paths.configDir, { recursive: true })
  writeFileSync(paths.configFile, config, 'utf8')
  process.env.ORCA_BIN = createFastMockOrcaBin(process.env.HOME!)
  const workspaceId = 'repo::/ws/main'
  const context = {
    workspaceId, branch: 'main', displayName: 'main', terminals: [{ id: 'term_rotated_1', title: 'Shell' }]
  }
  const data = { truncated: false, unavailable: false }
  const host = mockHost({
    results: {
      'workspace.list': () => ({
        truncated: false,
        workspaces: [{
          id: workspaceId, name: 'main', path: process.env.HOME!, branch: 'main', projectId: 'repo',
          project: 'demo', kind: 'worktree', hostId: 'local',
          status: { state: 'inactive', unread: false, terminalCount: context.terminals.length, lastActivityAt: null }
        }]
      }),
      'terminal.list': () => {
        if (data.unavailable) throw new Error('terminal list temporarily unavailable')
        return { terminals: context.terminals, truncated: data.truncated }
      },
      'agents.list': { agents: [] },
      'agent.listSessions': { sessions: [], truncated: false },
      ...results
    }
  })
  return { host, data, context, paths }
}

test('workspace changes save ordinary terminal additions and removals but ignore focus and title events', async () => {
  const { host, context, paths } = ordinaryTerminalFixture('auto_save = true\ndebounce_ms = 10\n')
  const worker = await mountWorker(main, { host })
  const snapshots = () => listSnapshots(paths)
  try {
    await worker.emit('workspace.changed', { context })
    context.terminals[0].title = 'renamed'
    await worker.emit('workspace.changed', { context })
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(snapshots().length, 0)
    context.terminals.push({ id: 'term_added', title: 'Local' })
    await worker.emit('workspace.changed', { context })
    await waitFor(() => snapshots().length === 1, () => JSON.stringify(worker.logs), 2000)
    assert.equal(snapshots()[0].snapshot.summary.paneCount, 2)
    context.terminals.pop()
    await worker.emit('workspace.changed', { context })
    await waitFor(() => snapshots().length === 2, () => JSON.stringify(worker.logs), 2000)
    assert.equal(snapshots()[0].snapshot.summary.paneCount, 1)
  } finally {
    await worker.deactivate()
  }
})

test('interval captures a hook change without agent events, deduplicates and stops after deactivation', async () => {
  const { host, context, paths } = ordinaryTerminalFixture('auto_save = true\ninterval_seconds = 1\n')
  const worker = await mountWorker(main, { host })
  try {
    const snapshots = () => listSnapshots(paths)
    await waitFor(() => snapshots().length > 0, () => JSON.stringify(worker.logs), 4000)
    assert.equal(snapshots()[0].snapshot.trigger, 'timer')
    const count = host.callsOf('terminal.list').length
    await waitFor(() => host.callsOf('terminal.list').length > count, () => JSON.stringify(worker.logs), 3500)
    assert.equal(snapshots().length, 1)
    savePaneHookRecord(paths, {
      handle: context.terminals[0].id, state: 'running', cwd: process.env.HOME!,
      executable: 'npm', argv: ['npm', 'test'], command: 'npm test', updatedAt: new Date().toISOString()
    })
    await waitFor(() => snapshots().length === 2, () => JSON.stringify(worker.logs), 3500)
    assert.equal(snapshots()[0].snapshot.workspaces[0].panes[0].command, 'npm test')
  } finally {
    await worker.deactivate()
  }
  const calls = host.callsOf('terminal.list').length
  await new Promise((resolve) => setTimeout(resolve, 1150))
  assert.equal(host.callsOf('terminal.list').length, calls)
})

test('auto-save skips incomplete terminal listings and recovers on a later event', async () => {
  const { host, context, paths, data } = ordinaryTerminalFixture('auto_save = true\ndebounce_ms = 0\n')
  const worker = await mountWorker(main, { host })
  try {
    for (const state of ['truncated', 'unavailable'] as const) {
      data[state] = true
      const before = host.callsOf('terminal.list').length
      await worker.emit('workspace.created', { workspaceId: context.workspaceId, kind: 'worktree', path: process.env.HOME!, branch: 'main' })
      await waitFor(() => host.callsOf('terminal.list').length > before, () => JSON.stringify(worker.logs), 1800)
      await new Promise((resolve) => setTimeout(resolve, 70))
      assert.equal(listSnapshots(paths).length, 0)
      data[state] = false
    }
    await worker.emit('workspace.created', { workspaceId: context.workspaceId, kind: 'worktree', path: process.env.HOME!, branch: 'main' })
    await waitFor(() => listSnapshots(paths).length === 1, () => JSON.stringify(worker.logs), 2000)
  } finally {
    await worker.deactivate()
  }
})

test('turning command replay off invalidates a confirmed preview without sending or reserving it', async () => {
  const { host, context, paths } = ordinaryTerminalFixture('allowed_programs = ["*"]\n')
  const hook = { handle: context.terminals[0].id, cwd: process.env.HOME!, updatedAt: new Date().toISOString() }
  savePaneHookRecord(paths, { ...hook, state: 'running', executable: 'npm', command: 'npm run dev' })
  const worker = await mountWorker(main, { host })
  try {
    const { snapshotId } = await worker.request('revive.save')
    savePaneHookRecord(paths, { ...hook, state: 'idle' })
    const preview = () => worker.request('revive.preview', { snapshotId })
    assert.equal((await preview()).counts.willRelaunch, 0)
    writeFileSync(paths.configFile, 'allowed_programs = ["npm"]\nrestore_commands = true\n')
    const ready = await preview()
    assert.equal(ready.counts.willRelaunch, 1)
    writeFileSync(paths.configFile, 'allowed_programs = ["npm"]\nrestore_commands = false\n')
    await assert.rejects(() => worker.request('revive.restore', {
      mode: 'rehydrate', snapshotId, paneKeys: [ready.rows[0].key], expectedTargets: ready.rows
    }), /changed/)
    assert.equal(host.callsOf('terminal.sendText').length, 0)
    assert.equal(loadJournal(paths).pending, null)
  } finally { await worker.deactivate() }
})

test('worker uses live CLI connection flags and the same hooks for history, preview and execution', async () => {
  const { host, context, paths } = ordinaryTerminalFixture('restore_commands = true\nallowed_programs = ["npm"]\n')
  const id = context.terminals[0].id
  const hook = { handle: id, cwd: process.env.HOME!, updatedAt: new Date().toISOString() }
  savePaneHookRecord(paths, { ...hook, state: 'running', executable: 'npm', command: 'npm run dev' })
  const worker = await mountWorker(main, { host })
  try {
    const { snapshotId } = await worker.request('revive.save')
    const selected = await worker.request('revive.status', { snapshotId })
    assert.equal(selected.panes[0].decision, 'pane_busy')
    assert.equal((await worker.request('revive.preview', { snapshotId })).counts.paneBusy, 1)
    savePaneHookRecord(paths, { ...hook, state: 'idle' })
    const ready = await worker.request('revive.preview', { snapshotId })
    assert.equal(ready.counts.willRelaunch, 1)
    const mock = process.env.ORCA_BIN!
    const script = readFileSync(mock, 'utf8')
    for (const [field, reason] of [
      ['"connected":false', /disconnected/], ['"writable":false', /read-only/], ['"orphaned":true', /orphaned/]
    ] as const) {
      writeFileSync(mock, script.replace('"handle":"term_rotated_1"', '"handle":"term_rotated_1",' + field))
      const preview = await worker.request('revive.preview', { snapshotId, mode: 'restore' })
      assert.match(preview.rows[0].reason, reason)
      await assert.rejects(() => worker.request('revive.restore', {
        mode: 'rehydrate', snapshotId, paneKeys: [ready.rows[0].key], expectedTargets: ready.rows
      }), /changed/)
    }
    assert.equal(host.callsOf('terminal.sendText').length, 0)
    assert.equal(loadJournal(paths).pending, null)
  } finally {
    await worker.deactivate()
  }
})

test('auto-save stays disabled by default and responds to interval changes on refresh', async () => {
  const { host, context, paths } = ordinaryTerminalFixture('interval_seconds = 1\ndebounce_ms = 0\n')
  const worker = await mountWorker(main, { host })
  try {
    context.terminals.push({ id: 'term_added', title: 'New' })
    await worker.emit('workspace.changed', { context })
    await new Promise((resolve) => setTimeout(resolve, 1150))
    assert.equal(listSnapshots(paths).length, 0)
    writeFileSync(paths.configFile, 'auto_save = true\ninterval_seconds = 1\n')
    const status = await worker.request('revive.status')
    assert.equal(status.config.interval_seconds, 1)
    await waitFor(() => listSnapshots(paths).length === 1, () => JSON.stringify(worker.logs), 3500)
    writeFileSync(paths.configFile, 'auto_save = false\ninterval_seconds = 1\n')
    await worker.request('revive.status')
    const count = host.callsOf('terminal.list').length
    await new Promise((resolve) => setTimeout(resolve, 1150))
    assert.equal(host.callsOf('terminal.list').length, count)
  } finally {
    await worker.deactivate()
  }
})

test('an uncertain split result never silently retries as terminal.create', async () => {
  const { host, paths, context } = ordinaryTerminalFixture('', {
    'terminal.create': () => {
      context.terminals.push({ id: 'new-root', title: 'Copy' })
      return { terminalId: 'new-root' }
    }
  })
  const mock = process.env.ORCA_BIN!
  writeFileSync(mock, readFileSync(mock, 'utf8').replace(
    '{"ok":true,"result":{"terminal":{"handle":"term_split_2"}}}',
    '{"ok":false,"error":{"message":"uncertain split"}}'
  ))
  saveNamedSpace(paths, {
    schemaVersion: 1, slug: 'split', name: 'split', sourceWorktreeId: 'ws-original', savedAt: '2026-12-27', savedAtMs: 1000,
    workspace: {
      worktreeId: 'ws-original', worktreePath: '/original', branch: 'main', name: 'original',
      panes: ['original-1', 'original-2'].map((handle, paneIndex) => ({
        handle, paneIndex, worktreeId: 'ws-original', worktreePath: '/original', cwd: '/original',
        isIdleShell: true, tabId: 'original-tab', capturedAt: '2026-12-27'
      }))
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    await assert.rejects(() => worker.request('revive.space.open', { name: 'split', targetWorktreeId: context.workspaceId }), /uncertain split/)
    assert.equal(host.callsOf('terminal.create').length, 1)
    assert.equal(loadJournal(paths).pending?.state, 'partial')
  } finally {
    await worker.deactivate()
  }
})

test('historical fixture decisions follow the selected snapshot through missing-tab restore', async () => {
  const fixture = makeFixture().__check_fixture__
  const summary = { workspaceCount: 1, paneCount: 1, commandPaneCount: 1, agentPaneCount: 0 }
  const old = {
    ...fixture.status.latest, schemaVersion: 1, id: 'snap-old', summary,
    workspaces: [{
      worktreeId: 'repo::/ws', worktreePath: process.env.HOME!, name: 'ws', branch: 'refs/heads/main', hostId: 'local',
      panes: [{
        handle: 'term_old', worktreeId: 'repo::/ws', worktreePath: process.env.HOME!, paneIndex: 0,
        cwd: process.env.HOME!, isIdleShell: false, executable: 'ssh', command: 'ssh earlier', capturedAt: '2026-12-27'
      }]
    }]
  }
  fixture.status.snapshots.push({ ...fixture.status.snapshots[0], id: 'snap-old', paneCount: 1 })
  const storage = { __check_fixture__: { ...fixture, snapshots: [old] } }
  const host = mockHost({ storage: storage as unknown as Record<string, JsonValue> })
  const worker = await mountWorker(main, { host })
  try {
    const status = await worker.request('revive.status', { snapshotId: 'snap-old' })
    assert.equal(status.latest?.id, 'snap-old')
    assert.deepEqual(status.panes.map((row) => row.command), ['ssh earlier'])
    assert.equal(status.panes[0].decision, 'pane_missing')
    const input = { snapshotId: 'snap-old', mode: 'restore' as const, paneKeys: ['repo::/ws::term_old'] }
    const preview = await worker.request('revive.preview', input)
    assert.equal(preview.counts.willRelaunch, 1)
    const restored = await worker.request('revive.restore', { ...input, expectedTargets: status.panes })
    assert.equal(restored.result.outcomes[0].command, 'ssh earlier')
    assert.equal(restored.result.outcomes[0].status, 'created')
  } finally {
    await worker.deactivate()
  }
})

test('explicit auto_restore=false and allowed_programs=[] survive conflicting Orca settings', async () => {
  const paths = resolvePaths()
  mkdirSync(paths.configDir, { recursive: true })
  writeFileSync(paths.configFile, 'auto_restore = false\nallowed_programs = []\nsettle_ms = 0\n')
  const ws = { id: 'w', name: 'example', path: '/projects/example', branch: 'main',
    projectId: 'repo', project: 'demo', kind: 'worktree' as const, hostId: 'local', terminalCount: 1 }
  const hook = { handle: 'term_demo', worktreeId: ws.id, cwd: ws.path, updatedAt: new Date().toISOString() }
  savePaneHookRecord(paths, { ...hook, state: 'running', executable: 'top', command: 'top' })
  const saved = await performSave({
    paths, config: DEFAULT_CONFIG, trigger: 'manual',
    runtime: {
      runtimeId: 'earlier', workspaces: [ws], visualLayouts: [], observedAgents: [], historySessions: [],
      terminals: [{ handle: hook.handle, worktreeId: ws.id, worktreePath: ws.path }]
    }
  })
  assert.ok(saved.ok && saved.snapshot.summary.commandPaneCount === 1)
  savePaneHookRecord(paths, { ...hook, state: 'idle' })
  const host = mockHost({
    settings: { autoRestore: true, allowedPrograms: 'top' },
    results: {
      'workspace.list': { workspaces: [ws], truncated: false },
      'terminal.list': { terminals: [{ id: hook.handle, title: 'Example' }], truncated: false },
      'agents.list': { agents: [] },
      'agent.listSessions': { sessions: [], truncated: false },
      'terminal.sendText': { accepted: true }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const status = await worker.request('revive.status')
    if (status.config.auto_restore) {
      await waitFor(() => worker.posts.some((p) => p.event === 'revive.changed'),
        () => JSON.stringify(worker.logs), 3000)
    }
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual({
      autoRestore: status.config.auto_restore,
      allowed: status.config.allowed_programs,
      sends: host.callsOf('terminal.sendText').length
    }, { autoRestore: false, allowed: [], sends: 0 })
  } finally {
    await worker.deactivate()
  }
})

test('only absent configuration keys inherit settings and an invalid file disables automation', async () => {
  const paths = resolvePaths()
  mkdirSync(paths.configDir, { recursive: true })
  writeFileSync(paths.configFile, [
    'auto_save = false', 'retention = 10', 'resume_agents = true', 'match_program_basename = false'
  ].join('\n'))
  const host = mockHost({
    settings: { autoSave: true, retention: 7, allowedPrograms: 'top', autoRestore: true, restoreCommands: true,
      resumeAgents: false, matchProgramBasename: true, agentRestoreMode: 'manual' },
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] }, 'agent.listSessions': { sessions: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const { config } = await worker.request('revive.status')
    assert.equal(config.auto_save, false)
    assert.equal(config.resume_agents, true)
    assert.equal(config.agent_restore_mode, 'manual')
    assert.equal(config.retention, 10)
    assert.equal(config.match_program_basename, false)
    assert.equal(config.auto_restore, true)
    assert.equal(config.restore_commands, true)
    assert.ok(config.settingsKeys?.includes('restore_commands'))
    assert.deepEqual(config.allowed_programs, ['top'])
    writeFileSync(paths.configFile, 'restore_commands = false\n')
    assert.equal((await worker.request('revive.status')).config.restore_commands, false)
    writeFileSync(paths.configFile, 'resume_agents = true\nagent_restore_mode = "fallback"\n')
    assert.equal((await worker.request('revive.status')).config.agent_restore_mode, 'fallback')
    writeFileSync(paths.configFile, 'resume_agents = false\nagent_restore_mode = "manual"\n')
    assert.equal((await worker.request('revive.status')).config.agent_restore_mode, 'orca')
    writeFileSync(paths.configFile, 'auto_save = typo\n')
    const invalid = await worker.request('revive.status')
    assert.equal(invalid.config.auto_save, false)
    assert.equal(invalid.config.auto_restore, false)
    assert.equal(invalid.config.restore_commands, false)
    assert.deepEqual(invalid.config.allowed_programs, [])
    await assert.rejects(() => worker.request('revive.save'), /config|boolean/i)
  } finally {
    await worker.deactivate()
  }
})

test('fixture pinning protects the selected history item independently from latest', async () => {
  const host = mockHost({ storage: makeFixture() as unknown as Record<string, JsonValue> })
  const worker = await mountWorker(main, { host })
  try {
    const fresh = await worker.request('revive.save')
    const saved = await worker.request('revive.snapshot.pin', { snapshotId: 'snap-1', pinned: true })
    assert.equal(saved.status.snapshots.find((s) => s.id === 'snap-1')?.pinned, true)
    assert.equal((await worker.request('revive.status')).latest?.id, fresh.snapshotId)
    await assert.rejects(() => worker.request('revive.snapshot.delete', { snapshotId: 'snap-1' }), /unpin/i)
    await worker.request('revive.snapshot.pin', { snapshotId: 'snap-1', pinned: false })
    assert.equal((await worker.request('revive.snapshot.delete', { snapshotId: 'snap-1' })).deleted, true)
  } finally {
    await worker.deactivate()
  }
})

test('worker reads real saved history to pin, compare and recover a damaged latest pointer without automatic sends', async () => {
  const { host, context, paths } = ordinaryTerminalFixture('auto_restore = true\nsettle_ms = 5\n')
  const worker = await mountWorker(main, { host })
  try {
    const first = await worker.request('revive.save')
    const snapshotId = first.snapshotId
    await worker.request('revive.snapshot.pin', { snapshotId, pinned: true })
    context.terminals.push({ id: 'term_add', title: 'New' })
    const second = await worker.request('revive.save')
    const comparison = await worker.request('revive.snapshot.diff', { fromId: snapshotId, toId: second.snapshotId })
    assert.equal(comparison.counts.added, 1)
    assert.equal(comparison.panes[0].handle, 'term_add')
    const old = await worker.request('revive.status', { snapshotId })
    assert.equal(old.latest?.pinned, true)
    assert.equal(old.snapshots[0].id, second.snapshotId)
    writeFileSync(paths.latestFile, '{')
    const status = await worker.request('revive.status')
    assert.ok(status.snapshotWarning)
    assert.equal(status.latest?.id, second.snapshotId)
    await assert.rejects(() => worker.request('revive.snapshot.delete', { snapshotId }), /unpin/i)
    assert.equal(readFileSync(paths.latestFile, 'utf8'), '{')
  } finally {
    await worker.deactivate()
  }
})

test('a malformed journal is visible in Setup and blocks mutations rather than losing recovery evidence', async () => {
  const { host, paths } = ordinaryTerminalFixture('auto_save = true\nauto_restore = true\n')
  mkdirSync(paths.stateDir, { recursive: true })
  const malformed = JSON.stringify({ schemaVersion: 2, pending: { command: 'private-test-fragment' } })
  writeFileSync(paths.journalFile, malformed)
  const worker = await mountWorker(main, { host })
  try {
    const status = await worker.request('revive.status')
    assert.match(status.recovery.error ?? '', /journal/i)
    const diagnostics = await worker.request('revive.doctor')
    assert.ok(diagnostics.checks.some((c) => c.level === 'error' && c.id === 'journal'))
    assert.equal(JSON.stringify(diagnostics).includes('private-test-fragment'), false)
    await assert.rejects(() => worker.request('revive.save'), /journal/i)
    assert.equal(readFileSync(paths.journalFile, 'utf8'), malformed)
  } finally {
    await worker.deactivate()
  }
})

test('a live Orca session without a terminal prevents a second resume without being saved as a pane', async () => {
  let detached = false
  const { host, paths } = ordinaryTerminalFixture('allowed_programs = ["codex"]\n', {
    'agents.list': () => ({ agents: [{
      agent: 'codex', terminalId: detached ? null : 'term_rotated_1', sessionId: 'sess-native-123456',
      title: 'Test', state: 'working', stateStartedAt: Date.now()
    }] })
  })
  const worker = await mountWorker(main, { host })
  try {
    const saved = await worker.request('revive.save')
    assert.equal(listSnapshots(paths)[0].snapshot.summary.agentPaneCount, 1)
    detached = true
    const status = await worker.request('revive.status', { snapshotId: saved.snapshotId })
    assert.equal(status.panes[0].recoveryState, 'running')
    assert.equal(status.panes[0].focusHandle, undefined)
    const result = await worker.request('revive.restore', { mode: 'restore' })
    assert.equal(result.result.skipped, 1)
    assert.equal(host.callsOf('terminal.sendText').length, 0)
    assert.equal(host.callsOf('agent.resume').length, 0)
  } finally {
    await worker.deactivate()
  }
})

test('worker recheck has no terminal or journal mutation capability', async () => {
  const { host, context, paths } = ordinaryTerminalFixture('restore_commands = true\nallowed_programs = ["npm"]\ntimeout_ms = 100\n', { 'terminal.sendText': { accepted: true } })
  const hook = { handle: context.terminals[0].id, cwd: process.env.HOME!, updatedAt: new Date().toISOString() }
  savePaneHookRecord(paths, { ...hook, state: 'running', executable: 'npm', command: 'npm run dev' })
  const worker = await mountWorker(main, { host })
  try {
    const { snapshotId } = await worker.request('revive.save')
    savePaneHookRecord(paths, { ...hook, state: 'idle' })
    const ready = await worker.request('revive.preview', { snapshotId })
    const sent = await worker.request('revive.restore', {
      mode: 'rehydrate', snapshotId, paneKeys: [ready.rows[0].key], expectedTargets: ready.rows
    })
    const row = sent.status.panes[0]
    assert.ok(row.observedAt)
    const before = readFileSync(paths.journalFile, 'utf8')
    const sends = host.callsOf('terminal.sendText').length
    const result = await worker.request('revive.recovery.recheck', { snapshotId, paneKey: row.key, observedAt: row.observedAt })
    assert.equal(result.state, 'unverified')
    assert.equal(readFileSync(paths.journalFile, 'utf8'), before)
    assert.equal(host.callsOf('terminal.sendText').length, sends)
    assert.equal(host.callsOf('terminal.create').length, 0)
  } finally { await worker.deactivate() }
})

test('excluded workspace metadata cannot be persisted by activation, events, cache refresh or capture', async () => {
  const marker = 'EXCLUDED-SESSION-MARKER'
  const { host, context, paths } = ordinaryTerminalFixture('exclude_roots = [' + JSON.stringify(process.env.HOME) + ']\n', {
    'agents.list': { agents: [{ terminalId: 'term_rotated_1', agent: 'claude', state: 'working',
      title: marker, sessionId: marker, stateStartedAt: Date.now() }] }
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.emit('agent.status.changed', {
      workspaceId: context.workspaceId, terminalId: context.terminals[0].id, paneKey: 'a:b', state: 'working',
      receivedAt: Date.now(), sessionId: marker, title: marker
    })
    const response = await worker.request('revive.save')
    assert.equal(response.status.latest?.summary.commandPaneCount, 0)
    assert.equal(response.status.config.excludedPaneCount, 1)
    assert.equal(JSON.stringify(host.data().storage).includes(marker), false)
    assert.equal(JSON.stringify([...loadObservedSessions(paths).values()]).includes(marker), false)
    assert.equal(JSON.stringify(listSnapshots(paths)).includes(marker), false)
    await assert.rejects(() => worker.request('revive.space.save', { name: 'private', worktreeId: context.workspaceId }))
  } finally { await worker.deactivate() }
})

test('worker diagnostic summary uses the installed manifest and omits free text', async () => {
  const { host } = ordinaryTerminalFixture('')
  const worker = await mountWorker(main, { host })
  try {
    const report = await worker.request('revive.doctor.share')
    assert.equal(report.version, JSON.parse(readFileSync('orca-plugin.json', 'utf8')).version)
    assert.equal(JSON.stringify(report).includes(process.env.HOME!), false)
    assert.ok(report.checks.every(c => Object.keys(c).length === 2))
  } finally { await worker.deactivate() }
})

test('worker stage planning is read-only, validates a fresh target and does not double-book a pane', async () => {
  const { host, context, paths } = ordinaryTerminalFixture('restore_commands = true\nallowed_programs = ["npm"]\n')
  const hook = { handle: context.terminals[0].id, cwd: process.env.HOME!, updatedAt: new Date().toISOString() }
  savePaneHookRecord(paths, { ...hook, state: 'running', executable: 'npm', command: 'npm run dev' })
  const worker = await mountWorker(main, { host })
  try {
    const { snapshotId } = await worker.request('revive.save')
    savePaneHookRecord(paths, { ...hook, state: 'idle' })
    const row = (await worker.request('revive.preview', { snapshotId })).rows[0]
    const stage = { id: 'first', paneKeys: [row.key], mode: 'rehydrate' as const }
    const plan = await worker.request('revive.stages.plan', { snapshotId, stages: [stage] })
    assert.equal(plan.rows[0].targetHandle, hook.handle)
    await assert.rejects(() => worker.request('revive.stages.plan', { snapshotId, stages: [stage, { ...stage, id: 'second' }] }), /once/)
    context.terminals.splice(0)
    await assert.rejects(() => worker.request('revive.stages.plan', { snapshotId, stages: [stage] }), /changed/)
    assert.equal(host.callsOf('terminal.sendText').length + host.callsOf('terminal.create').length, 0)
    assert.equal(loadJournal(paths).pending, null)
  } finally { await worker.deactivate() }
})

test('worker pages retained metadata and loads the selected detail beyond the first twenty', async () => {
  const { host, paths } = ordinaryTerminalFixture('retention = 30\n')
  const worker = await mountWorker(main, { host })
  try {
    const { snapshotId } = await worker.request('revive.save')
    const snapshot = JSON.parse(readFileSync(join(paths.snapshotsDir, snapshotId + '.json'), 'utf8'))
    for (let i = 0; i < 22; i++) {
      const id = 'older-' + i
      writeFileSync(join(paths.snapshotsDir, id + '.json'), JSON.stringify({ ...snapshot, id,
        createdAtMs: i, createdAt: new Date(i).toISOString() }))
    }
    const page = await worker.request('revive.status')
    assert.equal(page.snapshots.length, 20)
    assert.equal(page.nextCursor, page.snapshots[19].id)
    const older = await worker.request('revive.snapshots.page', { cursor: page.nextCursor! })
    assert.deepEqual(older.items.map(item => item.id), ['older-2', 'older-1', 'older-0'])
    assert.equal(older.nextCursor, null)
    const selected = await worker.request('revive.status', { snapshotId: 'older-0' })
    assert.equal(selected.latest?.id, 'older-0')
    assert.equal(selected.readiness?.scope, 'selected')
    assert.equal(selected.snapshots[0].id, snapshotId)
    await assert.rejects(() => worker.request('revive.snapshots.page', { cursor: 'deleted' }), /history changed/i)
  } finally { await worker.deactivate() }
})

test('status and recovery previews cannot persist new host session observations', async () => {
  let active = false
  let observations = 0
  const { host, paths } = ordinaryTerminalFixture('', {
    'agents.list': () => {
      if (active) observations++
      return { agents: active ? [{ terminalId: 'term_rotated_1', title: 'Preview only',
        agent: 'codex', sessionId: '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7', state: 'working', stateStartedAt: Date.now() }] : [] }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const { snapshotId } = await worker.request('revive.save')
    const initial = JSON.stringify(host.data().storage.observed_sessions)
    const before = Array.from(loadObservedSessions(paths))
    active = true
    await worker.request('revive.preview', { snapshotId })
    await worker.request('revive.status')
    assert.ok(observations >= 2)
    assert.deepEqual(Array.from(loadObservedSessions(paths)), before)
    assert.equal(JSON.stringify(host.data().storage.observed_sessions), initial)
  } finally { await worker.deactivate() }
})

test('the CLI and the worker explain the same retained pane with identical local settings', async () => {
  const { host, context, paths } = ordinaryTerminalFixture('restore_commands = true\nallowed_programs = ["npm"]\nauto_restore = false\n')
  const bin = process.env.ORCA_BIN!
  writeFileSync(bin, readFileSync(bin, 'utf8')
    .replaceAll('"/ws/main"', JSON.stringify(process.env.HOME))
    .replaceAll('"refs/heads/main"', '"main"')
    .replace('"displayName":"main"', '"displayName":"main","hostId":"local"'))
  const hook = { handle: context.terminals[0].id, cwd: process.env.HOME!, updatedAt: new Date().toISOString() }
  savePaneHookRecord(paths, { ...hook, state: 'running', executable: 'npm', command: 'npm run dev' })
  const worker = await mountWorker(main, { host })
  try {
    const { snapshotId } = await worker.request('revive.save')
    savePaneHookRecord(paths, { ...hook, state: 'idle' })
    const ui = await worker.request('revive.status', { snapshotId })
    const cli = JSON.parse(execFileSync(process.execPath, [join(process.cwd(), 'bin', 'orca-revive.mjs'),
      '--orca-bin', bin, 'status', '--snapshot', snapshotId, '--json'], { encoding: 'utf8' })).result
    assert.equal(ui.readiness?.rows[0].reasonCode, 'auto_off')
    assert.deepEqual(cli.readiness, ui.readiness)
    assert.equal(cli.panes[0].locationState, 'same')
    assert.equal(cli.panes[0].decision, ui.panes[0].decision)
    assert.equal(cli.panes[0].reason, ui.panes[0].reason)
  } finally { await worker.deactivate() }
})

test('a stalled worker capture cannot overtake an explicit empty save with retention one', async () => {
  let phase = 'initial'
  let stalled = false
  let release!: () => void
  const gate = new Promise<void>(done => { release = done })
  const watchdog = setTimeout(() => release(), 10000)
  const { host, paths, context } = ordinaryTerminalFixture('auto_save = true\ndebounce_ms = 0\nretention = 1\n', {
    'terminal.list': async () => {
      const current = phase
      if (current === 'sampling') {
        stalled = true
        await gate
      }
      // This second sample is only a barrier. Do not let it write another snapshot.
      return { terminals: [{ id: 'term_rotated_1', title: 'Shell' }], truncated: current === 'probe' }
    }
  })
  const worker = await mountWorker(main, { host })
  const change = () => worker.emit('workspace.created', { workspaceId: context.workspaceId, kind: 'worktree', path: process.env.HOME!, branch: 'main' })
  try {
    phase = 'sampling'
    await change()
    await waitFor(() => stalled, () => JSON.stringify(worker.logs), 4000)
    phase = 'probe'
    const manual = await performSave({ paths, config: { ...DEFAULT_CONFIG, retention: 1 }, trigger: 'manual',
      runtime: { runtimeId: 'cli', workspaces: [], terminals: [], visualLayouts: [], observedAgents: [], historySessions: [] } })
    assert.ok(manual.ok)
    assert.equal(manual.snapshot.summary.paneCount, 0)
    const count = host.callsOf('terminal.list').length
    release()
    // A second event can be sampled only after the suspended save has completed.
    await change()
    await waitFor(() => host.callsOf('terminal.list').length > count, () => JSON.stringify(worker.logs), 4000)
    assert.equal(listSnapshots(paths)[0].snapshot.id, manual.snapshot.id)
    assert.equal(worker.posts.filter(p => p.event === 'revive.changed').length, 0)
    await waitFor(() => worker.logs.some(line => String(line).includes('Incomplete terminal list')), () => JSON.stringify(worker.logs), 4000)
  } finally { clearTimeout(watchdog); release(); await worker.deactivate() }
})

function assertStrictV8Json(label: string, value: unknown): void {
  const cloned = deserialize(serialize(value))
  const paths = findNonJsonPaths(cloned)
  assert.deepEqual(paths, [], `${label} contained non-JSON fields: ${paths.join(', ')}`)
}

test('non-fixture worker responses, posts, and storage stay strictly JSON without optional terminal metadata', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-json-'))
  const configDir = join(root, 'config')
  const stateDir = join(root, 'state')
  const wsPath = join(root, 'repo-main')
  const mockOrca = join(root, 'mock-orca-bare.sh')
  const prevConfigDir = process.env.ORCA_REVIVE_CONFIG_DIR
  const prevStateDir = process.env.ORCA_REVIVE_STATE_DIR
  const prevOrcaBin = process.env.ORCA_BIN
  mkdirSync(configDir, { recursive: true })
  mkdirSync(wsPath, { recursive: true })
  writeFileSync(
    join(configDir, 'config.toml'),
    [
      'restore_commands = true',
      'allowed_programs = ["npm"]',
      'timeout_ms = 50',
      ''
    ].join('\n'),
    'utf8'
  )

  const writeMockOrca = (terminalsJson: string) => {
    writeFileSync(
      mockOrca,
      `#!/bin/sh
if [ "$1" = "status" ]; then
  printf '%s\\n' '{"ok":true,"result":{"runtime":{"id":"rt-json-test"}}}'
elif [ "$1" = "terminal" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '{"ok":true,"result":{"terminals":${terminalsJson}}}'
elif [ "$1" = "agent" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '{"ok":true,"result":{"agents":[]}}'
elif [ "$1" = "worktree" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '{"ok":true,"result":{"worktrees":[{"id":"repo::main","displayName":"main","path":"${wsPath}","branch":"refs/heads/main","repoId":"repo"}]}}'
else
  printf '%s\\n' '{"ok":true,"result":{"terminal":{"handle":"term_split_bare"}}}'
fi
`,
      'utf8'
    )
    chmodSync(mockOrca, 0o755)
  }

  let terminals: Array<{ id: string; title?: string }> = [{ id: 'term_bare_1' }]
  writeMockOrca('[{"handle":"term_bare_1","worktreeId":"repo::main","worktreePath":"' + wsPath + '","branch":"refs/heads/main"}]')

  process.env.ORCA_REVIVE_CONFIG_DIR = configDir
  process.env.ORCA_REVIVE_STATE_DIR = stateDir
  process.env.ORCA_BIN = mockOrca

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'repo::main',
            name: 'main',
            path: wsPath,
            branch: 'refs/heads/main',
            projectId: 'repo',
            project: 'demo',
            kind: 'worktree',
            hostId: 'local',
            status: { state: 'inactive', unread: false, terminalCount: 1, lastActivityAt: null }
          }
        ],
        truncated: false
      },
      'terminal.list': () => ({ terminals, truncated: false }),
      'agents.list': {
        agents: [
          {
            terminalId: 'term_bare_1',
            state: 'done',
            stateStartedAt: 1798290001000
          }
        ]
      },
      'agent.listSessions': { sessions: [], truncated: false },
      'terminal.sendText': { accepted: true },
      'terminal.create': () => {
        terminals = [{ id: 'term_created_2' }]
        writeMockOrca('[{"handle":"term_created_2","worktreeId":"repo::main","worktreePath":"' + wsPath + '","branch":"refs/heads/main"}]')
        return { terminalId: 'term_created_2' }
      }
    }
  })

  const worker = await mountWorker(main, { host })
  try {
    const paths = resolvePaths()
    savePaneHookRecord(paths, {
      handle: 'term_bare_1',
      worktreeId: 'repo::main',
      cwd: wsPath,
      state: 'running',
      executable: 'npm',
      argv: ['npm', 'test'],
      command: 'npm test',
      updatedAt: new Date().toISOString()
    })

    const saved1 = await worker.request('revive.save')
    assertStrictV8Json('revive.save', saved1)
    assert.equal('tabTitle' in saved1.status.panes[0], false)

    savePaneHookRecord(paths, {
      handle: 'term_bare_1',
      worktreeId: 'repo::main',
      cwd: wsPath,
      state: 'idle',
      updatedAt: new Date(Date.now() + 1000).toISOString()
    })

    const status = await worker.request('revive.status')
    assertStrictV8Json('revive.status', status)
    assert.equal('tabTitle' in status.panes[0], false)

    const preview = await worker.request('revive.preview', { snapshotId: saved1.snapshotId })
    assertStrictV8Json('revive.preview', preview)
    assert.equal('tabTitle' in preview.rows[0], false)

    const row = preview.rows[0]
    const stagePlan = await worker.request('revive.stages.plan', {
      snapshotId: saved1.snapshotId,
      stages: [{ id: 's1', paneKeys: [row.key], mode: 'rehydrate' }]
    })
    assertStrictV8Json('revive.stages.plan', stagePlan)

    const rehydrated = await worker.request('revive.restore', {
      mode: 'rehydrate',
      snapshotId: saved1.snapshotId,
      paneKeys: [row.key],
      expectedTargets: [row]
    })
    assertStrictV8Json('revive.restore (rehydrate)', rehydrated)
    const observedAt = rehydrated.status.panes[0].observedAt
    assert.ok(observedAt)

    const rechecked = await worker.request('revive.recovery.recheck', {
      snapshotId: saved1.snapshotId,
      paneKey: row.key,
      observedAt
    })
    assertStrictV8Json('revive.recovery.recheck', rechecked)

    // Remove the live terminal so missing-tab restore executes terminal.create.
    terminals = []
    writeMockOrca('[]')
    const missingPreview = await worker.request('revive.preview', {
      snapshotId: saved1.snapshotId,
      mode: 'restore',
      paneKeys: [row.key]
    })
    assertStrictV8Json('revive.preview (restore)', missingPreview)
    const restoredMissing = await worker.request('revive.restore', {
      mode: 'restore',
      snapshotId: saved1.snapshotId,
      paneKeys: [row.key],
      expectedTargets: missingPreview.rows
    })
    assertStrictV8Json('revive.restore (restore)', restoredMissing)

    const pinned = await worker.request('revive.snapshot.pin', { snapshotId: saved1.snapshotId, pinned: true })
    assertStrictV8Json('revive.snapshot.pin', pinned)

    const saved2 = await worker.request('revive.save')
    assertStrictV8Json('revive.save (second)', saved2)

    const diff = await worker.request('revive.snapshot.diff', { fromId: saved1.snapshotId, toId: saved2.snapshotId })
    assertStrictV8Json('revive.snapshot.diff', diff)

    const spaceSaved = await worker.request('revive.space.save', { name: 'bare-space', worktreeId: 'repo::main' })
    assertStrictV8Json('revive.space.save', spaceSaved)

    const spacePreview = await worker.request('revive.space.preview', { name: 'bare-space' })
    assertStrictV8Json('revive.space.preview', spacePreview)

    const spaceOpened = await worker.request('revive.space.open', {
      name: 'bare-space',
      targetWorktreeId: 'repo::main',
      dryRun: true
    })
    assertStrictV8Json('revive.space.open', spaceOpened)

    const spaceDeleted = await worker.request('revive.space.delete', { name: 'bare-space' })
    assertStrictV8Json('revive.space.delete', spaceDeleted)

    const clonePlan = await worker.request('revive.clone.plan', {
      sourceWorktreeId: 'repo::main',
      newWorktreeName: 'bare-copy'
    })
    assertStrictV8Json('revive.clone.plan', clonePlan)

    const doctor = await worker.request('revive.doctor')
    assertStrictV8Json('revive.doctor', doctor)

    const doctorShare = await worker.request('revive.doctor.share')
    assertStrictV8Json('revive.doctor.share', doctorShare)

    const wsl = await worker.request('revive.wsl.inspect', {})
    assertStrictV8Json('revive.wsl.inspect', wsl)

    const deleted = await worker.request('revive.snapshot.delete', { snapshotId: saved2.snapshotId })
    assertStrictV8Json('revive.snapshot.delete', deleted)

    await worker.emit('agent.status.changed', {
      workspaceId: 'repo::main',
      paneKey: 'tab-1:pane-1',
      terminalId: 'term_created_2',
      state: 'working',
      receivedAt: 1798290009000
    })

    for (const post of worker.posts) {
      assertStrictV8Json(`post:${post.event}`, post.payload)
    }
    assertStrictV8Json('storage.observed_sessions', host.data().storage.observed_sessions)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    if (prevConfigDir === undefined) delete process.env.ORCA_REVIVE_CONFIG_DIR
    else process.env.ORCA_REVIVE_CONFIG_DIR = prevConfigDir
    if (prevStateDir === undefined) delete process.env.ORCA_REVIVE_STATE_DIR
    else process.env.ORCA_REVIVE_STATE_DIR = prevStateDir
    if (prevOrcaBin === undefined) delete process.env.ORCA_BIN
    else process.env.ORCA_BIN = prevOrcaBin
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker finishes activation promptly when host startup calls stall', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-timeout-'))
  const configDir = join(root, 'config')
  const stateDir = join(root, 'state')
  const prevConfigDir = process.env.ORCA_REVIVE_CONFIG_DIR
  const prevStateDir = process.env.ORCA_REVIVE_STATE_DIR
  const prevOrcaBin = process.env.ORCA_BIN
  const savedTimeouts = { ...main.startupTimeouts }
  mkdirSync(configDir, { recursive: true })
  process.env.ORCA_REVIVE_CONFIG_DIR = configDir
  process.env.ORCA_REVIVE_STATE_DIR = stateDir
  process.env.ORCA_BIN = createFastMockOrcaBin(root)
  main.startupTimeouts.runtimeMs = 40
  main.startupTimeouts.statusMs = 40
  main.startupTimeouts.focusMs = 40

  let stalled = true
  let releaseGate!: () => void
  const gate = new Promise<void>((resolve) => { releaseGate = resolve })
  const watchdog = setTimeout(() => releaseGate(), 5000)

  const host = mockHost({
    results: {
      'workspace.list': async () => {
        if (stalled) await gate
        return { workspaces: [], truncated: false }
      },
      'workspace.readContext': async () => {
        if (stalled) await gate
        return null
      },
      'agents.list': { agents: [] },
      'agent.listSessions': { sessions: [], truncated: false }
    }
  })

  const start = Date.now()
  const worker = await mountWorker(main, { host })
  const elapsedMs = Date.now() - start
  try {
    assert.ok(elapsedMs < 1500, `expected bounded startup, took ${elapsedMs}ms`)
    stalled = false
    releaseGate()
    const status = await worker.request('revive.status')
    assertStrictV8Json('revive.status (post-stall)', status)
    const cmdOut = await worker.command('revive.inspectStatus')
    assert.match(String(cmdOut), /No snapshot saved yet/)
  } finally {
    clearTimeout(watchdog)
    stalled = false
    releaseGate()
    Object.assign(main.startupTimeouts, savedTimeouts)
    await worker.deactivate()
    if (prevConfigDir === undefined) delete process.env.ORCA_REVIVE_CONFIG_DIR
    else process.env.ORCA_REVIVE_CONFIG_DIR = prevConfigDir
    if (prevStateDir === undefined) delete process.env.ORCA_REVIVE_STATE_DIR
    else process.env.ORCA_REVIVE_STATE_DIR = prevStateDir
    if (prevOrcaBin === undefined) delete process.env.ORCA_BIN
    else process.env.ORCA_BIN = prevOrcaBin
    rmSync(root, { recursive: true, force: true })
  }
})

test('worker and CLI bridge identity: host workspace IDs and raw CLI worktree IDs across save, status, hook-rehydrate, and legacy restore', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-identity-'))
  const configDir = join(root, 'config')
  const stateDir = join(root, 'state')
  const userDataDir = join(root, 'orca-data')
  const wsPath = join(root, 'ws-main')
  const rawWsId = `repo-uuid::${wsPath}`
  const hostWsId = 'identity:wt2:local:ws-uuid-1'
  const mockOrca = join(root, 'mock-orca-identity.sh')
  const cliEntry = join(process.cwd(), 'bin', 'orca-revive.mjs')
  const prevConfigDir = process.env.ORCA_REVIVE_CONFIG_DIR
  const prevStateDir = process.env.ORCA_REVIVE_STATE_DIR
  const prevUserData = process.env.ORCA_USER_DATA_PATH
  const prevOrcaBin = process.env.ORCA_BIN

  mkdirSync(configDir, { recursive: true })
  mkdirSync(join(userDataDir, 'daemon'), { recursive: true })
  mkdirSync(wsPath, { recursive: true })
  writeFileSync(
    join(userDataDir, 'daemon', 'pty-host-v2.pid'),
    JSON.stringify({ pid: process.pid, startedAtMs: 1798500000000 }),
    'utf8'
  )
  writeFileSync(
    join(configDir, 'config.toml'),
    [
      'auto_restore = true',
      'restore_commands = true',
      'allowed_programs = ["npm"]',
      'timeout_ms = 50',
      ''
    ].join('\n'),
    'utf8'
  )

  const cliPayload = {
    worktrees: [
      {
        id: rawWsId,
        identity: { key: 'wt2:local:ws-uuid-1' },
        repoId: 'repo-uuid',
        hostId: 'local',
        path: wsPath,
        branch: 'refs/heads/main',
        displayName: 'main'
      }
    ],
    terminals: [
      {
        handle: 'term_id_1',
        ptyId: 'pty_id_1',
        worktreeId: rawWsId,
        worktreePath: wsPath,
        branch: 'refs/heads/main',
        tabId: 'tab_1',
        leafId: 'leaf_1',
        connected: true,
        writable: true,
        executionHostId: 'local'
      }
    ],
    visualLayouts: [
      {
        worktreeId: rawWsId,
        worktreePath: wsPath,
        root: {
          type: 'group',
          tabs: [
            {
              tabId: 'tab_1',
              title: 'Dev Server',
              panes: { type: 'terminal', handle: 'term_id_1', tabId: 'tab_1', leafId: 'leaf_1' }
            }
          ]
        }
      }
    ]
  }
  writeFileSync(
    mockOrca,
    `#!/bin/sh
if [ "$1" = "status" ]; then
  printf '%s\\n' '{"ok":true,"result":{"runtime":{"id":"rt-identity"}}}'
elif [ "$1" = "terminal" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '${JSON.stringify({ ok: true, result: { terminals: cliPayload.terminals, visualLayouts: cliPayload.visualLayouts } })}'
elif [ "$1" = "agent" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '{"ok":true,"result":{"agents":[]}}'
elif [ "$1" = "worktree" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '${JSON.stringify({ ok: true, result: { worktrees: cliPayload.worktrees } })}'
else
  printf '%s\\n' '{"ok":true,"result":{"terminal":{"handle":"term_split_id"}}}'
fi
`,
    'utf8'
  )
  chmodSync(mockOrca, 0o755)

  process.env.ORCA_REVIVE_CONFIG_DIR = configDir
  process.env.ORCA_REVIVE_STATE_DIR = stateDir
  process.env.ORCA_USER_DATA_PATH = userDataDir
  process.env.ORCA_BIN = mockOrca

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: hostWsId,
            name: 'main',
            path: wsPath,
            branch: 'main',
            projectId: 'repo-uuid',
            project: 'demo',
            kind: 'worktree',
            hostId: 'local',
            status: { state: 'inactive', unread: false, terminalCount: 1, lastActivityAt: null }
          }
        ],
        truncated: false
      },
      'terminal.list': {
        terminals: [{ id: 'term_id_1' }],
        truncated: false
      },
      'agents.list': { agents: [] },
      'agent.listSessions': { sessions: [], truncated: false },
      'terminal.sendText': { accepted: true }
    }
  })

  const cliEnv = {
    ...process.env,
    ORCA_WORKTREE_ID: rawWsId,
    ORCA_TERMINAL_HANDLE: 'term_id_1',
    ORCA_PTY_ID: 'pty_id_1',
    ORCA_PANE_KEY: 'tab_1:leaf_1'
  }
  const worker = await mountWorker(main, { host })
  try {
    // 1. Hook start with raw ORCA_WORKTREE_ID is picked up by worker under identity: host ID.
    execFileSync(
      process.execPath,
      [
        cliEntry,
        '--config-dir', configDir,
        '--state-dir', stateDir,
        '--orca-bin', mockOrca,
        'hook-event',
        '--phase', 'start',
        '--command', 'npm run dev',
        '--cwd', wsPath,
        '--handle', 'term_id_1',
        '--pty-id', 'pty_id_1',
        '--pane-key', 'tab_1:leaf_1'
      ],
      { env: cliEnv, encoding: 'utf8' }
    )

    const saved = await worker.request('revive.save')
    assertStrictV8Json('revive.save (identity)', saved)
    const paths = resolvePaths()
    const savedDoc = JSON.parse(readFileSync(join(paths.snapshotsDir, `${saved.snapshotId}.json`), 'utf8'))
    assert.equal(savedDoc.workspaces.length, 1)
    assert.equal(savedDoc.workspaces[0].worktreeId, hostWsId)
    assert.equal(savedDoc.workspaces[0].rawWorktreeId, rawWsId)
    assert.ok(savedDoc.workspaces[0].layout)
    assert.equal(savedDoc.workspaces[0].panes[0].command, 'npm run dev')
    assert.equal(savedDoc.workspaces[0].panes[0].ptyId, 'pty_id_1')
    assert.equal(savedDoc.workspaces[0].panes[0].tabId, 'tab_1')
    assert.equal(savedDoc.workspaces[0].panes[0].leafId, 'leaf_1')
    assert.equal(savedDoc.workspaces[0].panes[0].tabTitle, 'Dev Server')

    // 2. Flip hook to idle and verify worker & CLI status match identically.
    execFileSync(
      process.execPath,
      [
        cliEntry,
        '--config-dir', configDir,
        '--state-dir', stateDir,
        '--orca-bin', mockOrca,
        'hook-event',
        '--phase', 'end',
        '--exit-code', '0',
        '--cwd', wsPath,
        '--handle', 'term_id_1',
        '--pty-id', 'pty_id_1',
        '--pane-key', 'tab_1:leaf_1'
      ],
      { env: cliEnv, encoding: 'utf8' }
    )

    const workerStatus = await worker.request('revive.status')
    assertStrictV8Json('revive.status (identity)', workerStatus)
    const cliStatus = JSON.parse(
      execFileSync(
        process.execPath,
        [cliEntry, '--config-dir', configDir, '--state-dir', stateDir, '--orca-bin', mockOrca, 'status', '--json'],
        { encoding: 'utf8' }
      )
    ).result
    for (const s of [workerStatus, cliStatus]) {
      assert.equal(s.panes[0].worktreeId, hostWsId)
      assert.equal(s.panes[0].locationState, 'same')
      assert.equal(s.panes[0].tabTitle, 'Dev Server')
      assert.equal(s.panes[0].targetPtyId, 'pty_id_1')
      assert.equal(s.panes[0].decision, 'will_relaunch')
    }

    // 3. hook-rehydrate with raw ORCA_WORKTREE_ID matches the identity:-keyed snapshot.
    const relaunch = execFileSync(
      process.execPath,
      [
        cliEntry,
        '--config-dir', configDir,
        '--state-dir', stateDir,
        '--orca-bin', mockOrca,
        'hook-rehydrate',
        '--shell', 'zsh',
        '--cwd', wsPath,
        '--handle', 'term_id_1',
        '--pty-id', 'pty_id_1',
        '--pane-key', 'tab_1:leaf_1'
      ],
      { env: cliEnv, encoding: 'utf8' }
    ).trim()
    assert.match(relaunch, /npm run dev/)

    // 4. A legacy snapshot saved with raw <repoId>::<path> matches and restores via worker.
    const legacyId = 'snap-legacy-raw'
    const legacySnap = {
      ...savedDoc,
      id: legacyId,
      workspaces: [
        {
          worktreeId: rawWsId,
          worktreePath: wsPath,
          name: 'main',
          projectId: 'repo-uuid',
          project: 'demo',
          branch: 'refs/heads/main',
          hostId: 'local',
          kind: 'worktree',
          layout: null,
          panes: [
            {
              ...savedDoc.workspaces[0].panes[0],
              worktreeId: rawWsId,
              command: 'npm run start',
              argv: ['npm', 'run', 'start']
            }
          ]
        }
      ]
    }
    delete legacySnap.workspaces[0].rawWorktreeId
    writeFileSync(join(paths.snapshotsDir, `${legacyId}.json`), JSON.stringify(legacySnap), 'utf8')
    const legacyStatus = await worker.request('revive.status', { snapshotId: legacyId })
    assertStrictV8Json('revive.status (legacy raw)', legacyStatus)
    assert.equal(legacyStatus.panes[0].locationState, 'same')
    assert.equal(legacyStatus.panes[0].decision, 'will_relaunch')
    const restored = await worker.request('revive.restore', {
      mode: 'rehydrate',
      snapshotId: legacyId,
      paneKeys: [legacyStatus.panes[0].key],
      expectedTargets: legacyStatus.panes
    })
    assertStrictV8Json('revive.restore (legacy raw)', restored)
    const sends = host.callsOf('terminal.sendText') as Array<{ terminalId: string; text: string }>
    assert.equal(sends.length, 1)
    assert.equal(sends[0].terminalId, 'term_id_1')
    assert.match(sends[0].text, /npm run start/)
  } finally {
    await worker.deactivate()
    if (prevConfigDir === undefined) delete process.env.ORCA_REVIVE_CONFIG_DIR
    else process.env.ORCA_REVIVE_CONFIG_DIR = prevConfigDir
    if (prevStateDir === undefined) delete process.env.ORCA_REVIVE_STATE_DIR
    else process.env.ORCA_REVIVE_STATE_DIR = prevStateDir
    if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = prevUserData
    if (prevOrcaBin === undefined) delete process.env.ORCA_BIN
    else process.env.ORCA_BIN = prevOrcaBin
    rmSync(root, { recursive: true, force: true })
  }
})
