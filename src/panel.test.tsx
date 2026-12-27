import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { ReviveStatusResult } from './protocol'

let view: TestPanel | undefined
afterEach(() => view?.unmount())

function sampleStatus(overrides: Partial<ReviveStatusResult> = {}): ReviveStatusResult {
  return {
    latest: {
      id: 'snap-001',
      createdAt: '2026-12-27T00:00:00.000Z',
      createdAtMs: 1798290000000,
      runtimeId: 'rt-1',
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
        id: 'snap-001',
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
        key: 'ws::term_1',
        handle: 'term_1',
        worktreeId: 'ws',
        workspaceName: 'app',
        cwd: '/app',
        program: 'claude',
        agent: 'claude',
        sessionId: 'sess-123456',
        command: 'claude --resume sess-123456',
        decision: 'will_resume_agent',
        reason: 'resume claude session sess-123456',
        targetHandle: 'term_1'
      },
      {
        key: 'ws::term_2',
        handle: 'term_2',
        worktreeId: 'ws',
        workspaceName: 'app',
        cwd: '/app',
        program: 'ssh',
        command: 'ssh dev',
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
        id: 'ws',
        name: 'app',
        path: '/app',
        branch: 'refs/heads/main',
        projectId: 'repo',
        kind: 'worktree',
        terminalCount: 2
      }
    ],
    runtimeId: 'rt-1',
    lockBusy: false,
    ...overrides
  }
}

test('renders restore tab, confirms relaunch in two steps, and handles spaces/clone tabs', async () => {
  let state = sampleStatus({
    focusedWorkspaceId: 'ws-2',
    workspaces: [
      {
        id: 'ws',
        name: 'app',
        path: '/app',
        branch: 'refs/heads/main',
        projectId: 'repo',
        kind: 'worktree',
        terminalCount: 2
      },
      {
        id: 'ws-2',
        name: 'api',
        path: '/api',
        branch: 'refs/heads/feat',
        projectId: 'repo',
        kind: 'worktree',
        terminalCount: 1
      }
    ]
  })
  let restoreCalls = 0
  let savedSpaceWorktreeId: string | undefined
  const host = mockHost({
    requests: {
      'revive.status': () => state,
      'revive.save': () => {
        state = {
          ...state,
          latest: { ...state.latest!, id: 'snap-002' }
        }
        return { status: state, snapshotId: 'snap-002', message: 'Saved 2 of 2 panes.' }
      },
      'revive.snapshot.delete': ({ snapshotId }) => {
        state = {
          ...state,
          latest: null,
          snapshots: [],
          panes: []
        }
        return { deleted: true, deletedId: snapshotId, status: state }
      },
      'revive.restore': () => {
        restoreCalls += 1
        return {
          status: state,
          result: {
            mode: 'rehydrate',
            generation: 'gen-1',
            snapshotId: 'snap-002',
            executed: 2,
            skipped: 0,
            failed: 0,
            outcomes: []
          }
        }
      },
      'revive.space.save': ({ name, worktreeId }) => {
        savedSpaceWorktreeId = worktreeId
        state = {
          ...state,
          spaces: [
            {
              name,
              slug: name.toLowerCase(),
              savedAt: '2026-12-27T00:00:00.000Z',
              savedAtMs: 1798290000000,
              sourceWorktreeId: 'ws',
              paneCount: 2,
              commandPaneCount: 2,
              agentPaneCount: 1
            }
          ]
        }
        return {
          status: state,
          space: {
            schemaVersion: 1,
            name,
            slug: name.toLowerCase(),
            savedAt: '2026-12-27T00:00:00.000Z',
            savedAtMs: 1798290000000,
            sourceWorktreeId: 'ws',
            workspace: { worktreeId: 'ws', worktreePath: '/app', name, branch: 'main', panes: [] }
          }
        }
      },
      'revive.clone.plan': () => ({
        sourceWorktreeId: 'ws',
        newWorktree: true,
        targetName: 'copy-app',
        dryRun: true,
        rows: [
          {
            id: 'ws',
            sourceWorktreeId: 'ws',
            sourceName: 'app',
            tabCount: 2,
            paneCount: 2,
            agentCount: 1,
            action: 'create',
            notes: ['Source agents stay live.']
          }
        ],
        warnings: [],
        applied: null,
        totalToCreate: 1
      }),
      'revive.install.setup': () => {
        state = {
          ...state,
          install: {
            binPath: '~/.local/bin/orca-revive',
            shells: state.install.shells.map((s) => ({ ...s, state: 'installed' }))
          }
        }
        return {
          binPath: '~/.local/bin/orca-revive',
          binAction: 'linked',
          configCreated: true,
          hooks: [{ shell: 'zsh', rcPath: '~/.zshrc', action: 'install' }],
          status: state
        }
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: /2 of 2 panes with a command/ }))

  // Two-step relaunch confirmation
  await view.press({ text: 'Relaunch idle panes' })
  assert.ok(view.find({ text: /Confirm relaunch/ }))
  assert.equal(restoreCalls, 0)
  await view.press({ text: 'Confirm Relaunch' })
  assert.equal(restoreCalls, 1)

  // Spaces tab defaults to focusedWorkspaceId (ws-2)
  await view.select({ type: 'Tabs' }, 'spaces')
  await view.type({ label: 'Save current workspace as space' }, 'backend', { replace: true })
  await view.press({ text: 'Save space' })
  assert.ok(view.find({ text: 'backend' }))
  assert.equal(savedSpaceWorktreeId, 'ws-2')

  // Clone tab
  await view.select({ type: 'Tabs' }, 'clone')
  await view.press({ text: 'Plan copy' })
  assert.ok(view.find({ text: 'Copy 1' }))

  // Setup tab one-click install button
  await view.select({ type: 'Tabs' }, 'setup')
  assert.ok(view.find({ text: 'Install CLI & hook' }))
  await view.press({ text: 'Install CLI & hook' })
  assert.equal(view.find({ text: 'Install CLI & hook' }), null)

  // Two-step manual snapshot deletion on Restore tab
  await view.select({ type: 'Tabs' }, 'restore')
  assert.ok(view.find({ text: 'Delete snapshot' }))
  await view.press({ text: 'Delete snapshot' })
  assert.ok(view.find({ text: 'Confirm delete snapshot' }))
  await view.press({ text: 'Confirm delete snapshot' })
  assert.ok(view.find({ text: /No snapshot yet/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('shows pending recovery callout and acknowledges without retry', async () => {
  let state = sampleStatus({
    recovery: {
      pending: {
        generation: 'gen-oops-42',
        mode: 'rehydrate',
        state: 'partial',
        startedAt: '2026-12-27T00:00:00.000Z',
        runtimeId: 'rt-1',
        targets: []
      },
      acknowledgedCount: 0
    }
  })
  const host = mockHost({
    requests: {
      'revive.status': () => state,
      'revive.recovery.ack': ({ generation }) => {
        state = {
          ...state,
          recovery: { pending: null, acknowledgedCount: 1 }
        }
        return { status: state, acknowledged: generation }
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: /Interrupted recovery/ }))
  await view.press({ text: 'Acknowledge without retry' })
  assert.equal(view.find({ text: /Interrupted recovery/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
