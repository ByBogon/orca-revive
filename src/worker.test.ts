import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from 'orca'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { performSave } from './core/engine'
import { resolvePaths } from './core/paths'
import { loadJournal, loadObservedSessions } from './core/storage'
import { DEFAULT_CONFIG } from './core/toml'
import * as main from './worker'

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
            path: '/ws',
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
            path: '/ws/main',
            branch: 'refs/heads/main',
            projectId: 'repo',
            kind: 'worktree',
            terminalCount: 1
          }
        ],
        terminals: [
          {
            handle: 'term_old_1',
            ptyId: 'repo::/ws/main@@workerpty1',
            worktreeId: 'repo::/ws/main',
            worktreePath: '/ws/main',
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
            path: '/ws/main',
            branch: 'refs/heads/main',
            projectId: 'repo',
            project: 'demo',
            kind: 'worktree',
            hostId: null,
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
              path: '/ws/main',
              branch: 'refs/heads/main',
              projectId: 'repo',
              project: 'demo',
              kind: 'worktree',
              hostId: null,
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
              hostId: null,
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
              path: '/ws/main',
              branch: 'refs/heads/main',
              projectId: 'repo',
              project: 'demo',
              kind: 'worktree',
              hostId: null,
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
