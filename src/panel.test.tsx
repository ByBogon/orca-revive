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
            executed: 2, verified: 2, unverified: 0,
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

test('relaunch uses the snapshot shown in the decision table after autosave', async () => {
  const initial = sampleStatus()
  const nextTime = { createdAt: '2026-12-27T00:01:00.000Z', createdAtMs: initial.latest!.createdAtMs + 60_000 }
  const updated = sampleStatus({
    latest: {
      ...initial.latest!,
      ...nextTime,
      id: 'snap-002',
      trigger: 'autosave',
      summary: { workspaceCount: 1, paneCount: 1, commandPaneCount: 1, agentPaneCount: 0 }
    },
    snapshots: [
      { ...initial.snapshots[0], ...nextTime, id: 'snap-002', trigger: 'autosave',
        paneCount: 1, commandPaneCount: 1, agentPaneCount: 0 },
      ...initial.snapshots
    ],
    panes: [{ ...initial.panes[1], key: 'ws::term_3', handle: 'term_3', targetHandle: 'term_3' }]
  })
  let submitted: string | undefined
  let current = initial
  const host = mockHost({
    requests: {
      'revive.status': (input) => input?.snapshotId === 'snap-001' ? initial : current,
      'revive.restore': ({ snapshotId, mode }) => {
        submitted = snapshotId ?? current.latest!.id
        return {
          status: current,
          result: {
            mode, generation: 'gen-test', snapshotId: submitted,
            executed: 1, verified: 1, unverified: 0, skipped: 0, failed: 0, outcomes: []
          }
        }
      }
    }
  })

  view = await mount(panel, { host })
  current = updated
  await view.post('revive.changed', updated)
  const rows = view.rowsOf({ label: 'Recovery decisions' })
  const shownId = rows.includes('ws::term_3') ? 'snap-002' : 'snap-001'
  await view.press({ text: 'Relaunch idle panes' })
  await view.press({ text: 'Confirm Relaunch' })
  assert.equal(submitted, shownId)
})

test('panel submits only checked eligible panes, with exact commands and a fresh confirmation after changes', async () => {
  const status = sampleStatus()
  status.panes.push({
    ...status.panes[0], key: 'ws::blocked', handle: 'blocked', command: 'private blocked text',
    decision: 'not_allowed', reason: 'agent session ID unavailable (refusing raw launch replay)'
  })
  const calls: Array<{ paneKeys?: string[]; expectedTargets?: Array<{ key: string; command?: string }> }> = []
  const host = mockHost({ requests: {
    'revive.status': () => status,
    'revive.restore': (input) => {
      calls.push(input)
      return {
        status,
        result: { mode: input.mode, generation: 'g', snapshotId: status.latest!.id,
          executed: 1, verified: 1, unverified: 0, skipped: 0, failed: 0, outcomes: [] }
      }
    }
  } })
  view = await mount(panel, { host })
  const table = { label: 'Recovery decisions' }
  await view.toggle({ type: 'Collapsible', label: 'Commands and reasons' })
  assert.ok(view.find({ text: /agent session ID unavailable/ }))
  assert.equal(view.find({ text: /private blocked text/ }), null)
  await view.toggle({ type: 'Collapsible', label: 'Commands and reasons' })
  await view.selectRows(table, [])
  assert.equal(view.find({ text: 'Relaunch idle panes' })?.disabled, true)
  await view.selectRows(table, ['ws::term_1'])
  await view.press({ text: 'Relaunch idle panes' })
  assert.ok(view.find({ text: /claude --resume sess-123456/ }))
  assert.equal(view.find({ text: /ssh dev/ }), null)
  await view.selectRows(table, ['ws::term_2'])
  assert.equal(view.find({ text: 'Confirm Relaunch' }), null)
  await view.press({ text: 'Relaunch idle panes' })
  await view.press({ text: 'Confirm Relaunch' })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].paneKeys, ['ws::term_2'])
  assert.equal(calls[0].expectedTargets?.[0].command, 'ssh dev')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('Restore missing confirms only selected missing tabs and cancels on a new snapshot', async () => {
  const status = sampleStatus()
  status.panes[1] = { ...status.panes[1], decision: 'pane_missing', reason: 'pane is gone' }
  delete status.panes[1].targetHandle
  const requests: Array<{ paneKeys?: string[]; mode: string; snapshotId?: string }> = []
  const host = mockHost({ requests: {
    'revive.status': () => status,
    'revive.restore': (input) => {
      requests.push(input)
      return {
        status,
        result: { mode: input.mode, generation: 'g', snapshotId: input.snapshotId!,
          executed: 1, verified: 1, unverified: 0, skipped: 0, failed: 0, outcomes: [] }
      }
    }
  } })
  view = await mount(panel, { host })
  await view.press({ text: 'Restore missing' })
  assert.equal(requests.length, 0)
  assert.ok(view.find({ text: /ssh dev/ }))
  assert.equal(view.find({ text: /claude --resume/ }), null)
  const next = { ...status, latest: { ...status.latest!, id: 'snap-003' } }
  await view.post('revive.changed', next)
  assert.equal(view.find({ text: 'Confirm Restore' }), null)
  await view.press({ text: 'Restore missing' })
  await view.press({ text: 'Confirm Restore' })
  assert.deepEqual(requests[0].paneKeys, ['ws::term_2'])
  assert.equal(requests[0].mode, 'restore')
  assert.equal(requests[0].snapshotId, 'snap-003')
  assert.deepEqual(view.errors, [])
})

test('history stays pinned across autosaves until retention deletes it, without stale confirmations', async () => {
  const old = sampleStatus()
  const newer = sampleStatus({
    latest: { ...old.latest!, id: 'snap-002' },
    snapshots: [{ ...old.snapshots[0], id: 'snap-002' }, ...old.snapshots],
    panes: [old.panes[1]]
  })
  const historical = { ...old, snapshots: newer.snapshots, panes: [old.panes[0]] }
  const host = mockHost({ requests: {
    'revive.status': (input) => input?.snapshotId === 'snap-001' ? historical : newer
  } })
  view = await mount(panel, { host })
  await view.select({ label: 'Snapshot history' }, 'snap-001')
  await view.post('revive.changed', newer)
  assert.deepEqual(view.rowsOf({ label: 'Recovery decisions' }), ['ws::term_1'])
  await view.press({ text: 'Delete snapshot' })
  await view.post('revive.changed', { ...newer, snapshots: [newer.snapshots[0]] })
  assert.deepEqual(view.rowsOf({ label: 'Recovery decisions' }), ['ws::term_2'])
  assert.equal(view.find({ text: 'Confirm delete snapshot' }), null)
  assert.deepEqual(view.errors, [])
})

test('opening a named space previews the target commands and warnings before any creation', async () => {
  const status = sampleStatus({
    spaces: [{
      name: 'dev', slug: 'dev', sourceWorktreeId: 'another', paneCount: 2, commandPaneCount: 2, agentPaneCount: 0,
      savedAt: '2026-12-27T00:00:00Z', savedAtMs: 1798290000000
    }]
  })
  const calls: string[] = []
  const host = mockHost({ requests: {
    'revive.status': () => status,
    'revive.space.open': ({ targetWorktreeId, dryRun, expectedPlanId }) => {
      calls.push(dryRun ? 'preview' : 'open-' + expectedPlanId)
      return {
        status,
        report: {
          planId: 'checked-plan', sourceWorktreeId: 'another', targetWorktreeId, dryRun: Boolean(dryRun),
          rows: [{ id: 'dev', sourceName: 'dev', sourceWorktreeId: 'another', tabCount: 2,
            paneCount: 2, agentCount: 0, action: 'create',
            notes: ['cd /app/api && npm run dev', 'outside the source worktree (opens shell)'] }],
          warnings: [], applied: dryRun ? null : 1, totalToCreate: 1
        }
      }
    }
  } })
  view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'spaces')
  await view.press({ text: 'Open copy' })
  assert.deepEqual(calls, ['preview'])
  assert.ok(view.find({ text: /cd \/app\/api/ }))
  assert.ok(view.find({ text: /outside the source/ }))
  await view.press({ text: 'Confirm open' })
  assert.deepEqual(calls, ['preview', 'open-checked-plan'])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('history distinguishes snapshots from the same minute and confirms the selected ID', async () => {
  const latest = sampleStatus()
  const latestId = 'snap-2026-12-27T00-00-30-000Z-abcdef'
  const earlierId = 'snap-2026-12-27T00-00-30-000Z-123456'
  latest.latest!.id = latestId
  latest.snapshots = [latestId, earlierId].map((id) => ({ ...latest.snapshots[0], id }))
  const earlier = { ...latest, latest: { ...latest.latest!, id: earlierId } }
  const host = mockHost({ requests: {
    'revive.status': (input) => input?.snapshotId === earlierId ? earlier : latest
  } })
  view = await mount(panel, { host })
  const history = { label: 'Snapshot history' }
  const labels = (view.find(history)?.props.options as Array<{ label: string }>).map((option) => option.label)
  assert.equal(new Set(labels).size, 2)
  assert.ok(labels[0].includes('abcdef') && labels[1].includes('123456'))
  await view.select(history, earlierId)
  await view.press({ text: 'Relaunch idle panes' })
  assert.ok(view.find({ text: 'Snapshot ' + earlierId }))
  await view.press({ text: 'Cancel' })
  await view.press({ text: 'Delete snapshot' })
  assert.ok(view.find({ text: 'Delete ' + earlierId + '?' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
})

test('a failed copy immediately shows the pending destination without retrying the operation', async () => {
  const status = sampleStatus()
  let attempts = 0
  const host = mockHost({ requests: {
    'revive.status': () => status,
    'revive.clone.plan': () => ({
      sourceWorktreeId: 'ws', newWorktree: true, targetName: 'new', dryRun: true, planId: 'copy-review',
      rows: [{ id: 'ws', sourceWorktreeId: 'ws', sourceName: 'app', tabCount: 1, paneCount: 1,
        agentCount: 0, action: 'create', notes: [] }],
      warnings: [], applied: null, totalToCreate: 1
    }),
    'revive.clone.apply': () => {
      attempts++
      status.recovery.pending = {
        generation: 'gen-copy', mode: 'clone', state: 'partial', runtimeId: 'rt-1',
        startedAt: '2026-12-27T00:00:00Z',
        targets: [{ targetKey: 'clone:ws', worktreeId: 'ws-new-1234', status: 'failed',
          updatedAt: '2026-12-27T00:00:01Z' }]
      }
      throw new Error('Split result unknown')
    }
  } })
  view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'clone')
  await view.type({ label: 'New worktree name' }, 'new')
  await view.press({ text: 'Plan copy' })
  await view.press({ text: 'Copy 1' })
  assert.equal(attempts, 1)
  assert.ok(view.find({ text: /Split result unknown/ }))
  assert.ok(view.find({ text: 'Acknowledge without retry' }))
  assert.ok(view.find({ text: /ws-new-1234/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('a busy pane remains focusable without being added to the relaunch selection', async () => {
  const status = sampleStatus()
  status.panes[0].decision = 'pane_busy'
  status.panes[0].reason = 'another agent is active in this pane'
  const focused: string[] = []
  const host = mockHost({ requests: {
    'revive.status': () => status,
    'revive.terminal.focus': ({ terminalId }) => { focused.push(terminalId); return { focused: true } }
  } })
  view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', label: 'Commands and reasons' })
  await view.press({ text: 'Focus pane' })
  assert.deepEqual(focused, ['term_1'])
  assert.deepEqual(view.valueOf({ label: 'Recovery decisions' }), ['ws::term_2'])
  assert.deepEqual(view.errors, [])
})

test('changed clone commands can be reviewed separately before opening a new tab', async () => {
  const state = sampleStatus()
  let applied: string[] | undefined
  const report = (selected?: string[]) => ({
    sourceWorktreeId: 'ws', targetWorktreeId: 'other', planId: selected ? 'plan-2' : 'plan-1',
    dryRun: true, totalToCreate: selected ? 1 : 0, applied: null,
    warnings: selected ? [] : ['Launch decisions changed.'],
    rows: [{
      id: 'ws', sourceName: 'app', sourceWorktreeId: 'ws', tabCount: 1, paneCount: 1, agentCount: 0,
      notes: ['term_2: ssh dev'], changedPanes: ['term_2'], ...(selected ? { selectedPanes: selected } : {}),
      action: selected ? 'create' as const : 'unchanged' as const
    }]
  })
  const host = mockHost({ requests: {
    'revive.status': () => state,
    'revive.clone.plan': ({ paneHandles }) => report(paneHandles),
    'revive.clone.apply': ({ paneHandles, expectedPlanId }) => {
      assert.equal(expectedPlanId, 'plan-2')
      applied = paneHandles
      return { status: state, report: { ...report(paneHandles), dryRun: false, applied: 1 } }
    }
  } })
  view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'clone')
  await view.press({ text: 'Plan copy' })
  await view.press({ text: 'Review term_2' })
  assert.equal(applied, undefined)
  await view.press({ text: 'Copy 1' })
  assert.deepEqual(applied, ['term_2'])
})

test('pinning updates retention and disables deletion without changing the displayed snapshot', async () => {
  const state = sampleStatus({ snapshotWarning: 'Latest snapshot is damaged. Reviewing a valid snapshot.' })
  const pins: boolean[] = []
  const host = mockHost({ requests: {
    'revive.status': () => state,
    'revive.snapshot.pin': ({ snapshotId, pinned }) => {
      assert.equal(snapshotId, 'snap-001')
      pins.push(pinned)
      state.latest!.pinned = pinned
      state.snapshots[0].pinned = pinned
      return { status: state, snapshotId, pinned }
    }
  } })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /Latest snapshot is damaged/ }))
  await view.press({ text: 'Pin snapshot' })
  await view.press({ text: 'Refresh' })
  assert.equal(Boolean(view.find({ text: 'Delete snapshot' })), false)
  await view.press({ text: 'Unpin snapshot' })
  assert.ok(view.find({ text: 'Delete snapshot' }))
  assert.deepEqual(pins, [true, false])
})

test('comparing snapshots is read-only and clears the result on a change of history', async () => {
  const old = sampleStatus()
  const state = sampleStatus({
    latest: { ...old.latest!, id: 'snap-002' },
    snapshots: [{ ...old.snapshots[0], id: 'snap-002' }, ...old.snapshots]
  })
  const pairs: string[][] = []
  const host = mockHost({ requests: {
    'revive.status': (input) => input?.snapshotId === old.latest!.id ? { ...old, snapshots: state.snapshots } : state,
    'revive.snapshot.diff': ({ fromId, toId }) => {
      pairs.push([fromId, toId])
      return {
        fromId, toId, counts: { added: 0, removed: 0, changed: 1, unchanged: 1 },
        panes: [{ worktreeId: 'ws', workspaceName: 'app', handle: 'term_1', change: 'changed', fields: ['cwd', 'command'] }],
        workspaces: [], warnings: []
      }
    }
  } })
  view = await mount(panel, { host })
  await view.toggle({ type: 'Collapsible', label: 'Compare snapshots' })
  await view.press({ text: 'Compare' })
  assert.deepEqual(pairs, [['snap-001', 'snap-002']])
  assert.ok(view.find({ text: /cwd, command/ }))
  await view.select({ label: 'Snapshot history' }, 'snap-001')
  assert.equal(view.find({ text: /cwd, command/ }), null)
  assert.deepEqual(view.errors, [])
})

test('Setup runs local diagnostics on demand and displays remediation separately from installation', async () => {
  let count = 0
  const host = mockHost({ requests: {
    'revive.status': () => sampleStatus(),
    'revive.doctor': () => {
      count += 1
      return {
        counts: { ok: 1, warning: 0, error: 1 },
        checks: [
          { id: 'node', level: 'ok' as const, message: 'Node ready' },
          { id: 'journal', level: 'error' as const, message: 'Journal damaged', hint: 'Check the recovery record.' }
        ]
      }
    }
  } })
  view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'setup')
  assert.equal(count, 0)
  await view.press({ text: 'Run diagnostics' })
  assert.equal(count, 1)
  assert.ok(view.find({ text: /Check the recovery record/ }))
  assert.deepEqual(view.errors, [])
})

test('Setup explains the separate CLI replay switch and config overrides', async () => {
  const status = sampleStatus()
  status.config.auto_restore = true
  status.config.restore_commands = false
  status.config.fileKeys = ['restore_commands']
  const host = mockHost({ requests: { 'revive.status': () => status } })
  view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'setup')
  assert.ok(view.find({ text: /CLI command replay is off/ }))
  assert.ok(view.find({ text: /restore_commands in config.toml/ }))
  assert.deepEqual(view.errors, [])
})

test('Windows Setup discovers guests, waits for an explicit start and edits only the displayed profile', async () => {
  const status = sampleStatus()
  status.install.support = { offlineSnapshots: true, inspectProcesses: false, installHook: true,
    sendShellCommand: false, powerShellStartup: true, reason: 'Windows' }
  const edits: unknown[] = []
  let running = false
  let installed = false
  const report = () => ({
    distros: [{ name: 'Ubuntu', running, isDefault: true }], distro: 'Ubuntu',
    connection: running ? 'ready' as const : 'stopped' as const,
    message: running ? 'Connected to Windows Node.js.' : 'Stopped.',
    loginShell: 'bash' as const, uid: '1000',
    shells: running ? [
      { shell: 'bash' as const, available: true, rcPath: '/tmp/project/.bashrc', state: 'missing' as const, revision: 'b'.repeat(64) },
      { shell: 'fish' as const, available: true, rcPath: '/tmp/project/fish/config.fish',
        state: installed ? 'installed' as const : 'missing' as const, revision: (installed ? 'c' : 'a').repeat(64),
        ...(installed ? { last: { at: 1780000000000, code: 'typing' as const, message: 'Pending input was preserved.' } } : {}) }
    ] : []
  })
  let scans = 0
  const host = mockHost({ requests: {
    'revive.status': () => status,
    'revive.wsl.inspect': (input) => {
      scans++
      if (input?.start && input.distro === 'Ubuntu') running = true
      return report()
    },
    'revive.wsl.change': (input) => {
      edits.push(input)
      installed = input.action === 'install'
      return report()
    }
  } })
  view = await mount(panel, { host })
  assert.equal(scans, 0)
  await view.select({ type: 'Tabs' }, 'setup')
  assert.equal(scans, 1)
  assert.equal(running, false)
  await view.press({ text: 'Start and inspect' })
  assert.ok(view.find({ text: /Connected to Windows Node/ }))
  await view.select({ label: 'Guest shell' }, 'fish')
  assert.ok(JSON.stringify(view.tree()).includes('/tmp/project/fish/config.fish'))
  await view.press({ text: 'Install Fish hook' })
  assert.ok(view.find({ text: /Pending input was preserved/ }))
  await view.press({ text: 'Remove Fish hook' })
  assert.deepEqual(edits, [
    { distro: 'Ubuntu', shell: 'fish', revision: 'a'.repeat(64), action: 'install' },
    { distro: 'Ubuntu', shell: 'fish', revision: 'c'.repeat(64), action: 'uninstall' }
  ])
  assert.ok(view.find({ text: 'Install Fish hook' }))
  assert.deepEqual(view.errors, [])
})

test('acknowledged rows are marked for a deliberate manual retry and initially excluded from batch relaunch', async () => {
  const status = sampleStatus()
  status.panes[0].autoRestoreBlocked = true
  const host = mockHost({ requests: { 'revive.status': () => status } })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /1 of 2 eligible panes selected/ }))
  assert.ok(view.find({ text: /Manual retry/ }))
  await view.press({ text: 'Select all' })
  assert.ok(view.find({ text: /2 of 2 eligible panes selected/ }))
  assert.deepEqual(view.errors, [])
})

test('workspace selectors distinguish projects with the same display name', async () => {
  const status = sampleStatus()
  status.workspaces.push({ ...status.workspaces[0], id: 'second', path: '/other-app' })
  const host = mockHost({ requests: { 'revive.status': () => status } })
  view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'clone')
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('app · /app') && tree.includes('app · /other-app'))
})

test('manual-only and unverified panes require an individual choice even with bulk selection', async () => {
  const state = sampleStatus()
  state.panes[0] = {
    ...state.panes[0], decision: 'manual_only', requiresSelection: true,
    reason: 'manual agent recovery. Select this pane individually to resume.'
  }
  const requests: string[][] = []
  const host = mockHost({ requests: {
    'revive.status': () => state,
    'revive.restore': (request) => {
      requests.push(request.paneKeys!)
      assert.equal(request.expectedTargets![0].requiresSelection, true)
      return {
        status: state, result: { mode: 'rehydrate' as const, generation: 'gen', snapshotId: 'snap-001',
          executed: 1, verified: 0, unverified: 1, skipped: 0, failed: 0, outcomes: [] }
      }
    }
  } })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /1 of 2 eligible panes selected/ }))
  await view.press({ text: 'Clear selection' })
  await view.press({ text: 'Select ready' })
  assert.ok(view.find({ text: /1 of 2 eligible panes selected/ }))
  await view.press({ text: 'Clear selection' })
  await view.press({ text: 'Select claude · term_1' })
  await view.press({ text: 'Relaunch idle panes' })
  await view.press({ text: 'Confirm Relaunch' })
  assert.deepEqual(requests, [['ws::term_1']])
  assert.ok(view.find({ text: /0 verified · 1 unverified/ }))
  state.panes[0].recoveryState = 'unverified'
  await view.press({ text: 'Refresh' })
  assert.ok(view.find({ text: /0 of 2 eligible panes selected/ }))
  assert.deepEqual(view.errors, [])
})

test('recovery groups preserve selections in other workspaces and collapse active sessions', async () => {
  const state = sampleStatus()
  state.panes.push({ ...state.panes[1], worktreeId: 'second', workspaceName: 'Second',
    key: 'second::terminal', handle: 'terminal', targetHandle: 'terminal' })
  state.panes[0] = {
    ...state.panes[0], decision: 'pane_busy', recoveryState: 'running', focusHandle: 'actual-tab',
    reason: 'agent session already running in Orca'
  }
  const focused: string[] = []
  const host = mockHost({ requests: {
    'revive.status': () => state,
    'revive.terminal.focus': ({ terminalId }) => { focused.push(terminalId); return { focused: true } }
  } })
  view = await mount(panel, { host })
  assert.deepEqual(view.rowsOf({ label: 'Recovery · ws' }), ['ws::term_2'])
  await view.selectRows({ label: 'Recovery · ws' }, [])
  assert.deepEqual(view.valueOf({ label: 'Recovery · second' }), ['second::terminal'])
  assert.ok(view.find({ text: /1 of 2 eligible panes selected/ }))
  assert.equal(view.find({ text: 'Focus pane' }), null)
  await view.toggle({ type: 'Collapsible', label: 'No action needed (1)' })
  await view.press({ text: 'Focus pane' })
  assert.deepEqual(focused, ['actual-tab'])
  assert.deepEqual(view.errors, [])
})

test('a queued shell is focusable and excluded from restore while waiting for Enter', async () => {
  const state = sampleStatus()
  state.panes = [{ ...state.panes[1], decision: 'pane_busy', recoveryState: 'queued', reason: 'input queued' }]
  const host = mockHost({ requests: { 'revive.status': () => state } })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: /Check the queued input/ }))
  assert.ok(view.find({ text: 'Check ssh · term_2' }))
  assert.equal(view.find({ text: 'Relaunch idle panes' })?.disabled, true)
  assert.equal(view.find({ text: 'Restore missing' })?.disabled, true)
  assert.deepEqual(view.errors, [])
})

test('next start previews an already running task and exposes advice without a launch action', async () => {
  const status = sampleStatus()
  status.readiness = {
    snapshotId: status.latest!.id, scope: 'latest', counts: { candidate: 1, manual: 0, blocked: 1, managed: 0 },
    rows: [
      { key: status.panes[0].key, state: 'candidate', reasonCode: 'allowed', nextAction: 'Eligible after restart.' },
      { key: status.panes[1].key, state: 'blocked', reasonCode: 'missing', nextAction: 'Working folder missing.' }
    ]
  }
  status.panes[0].recoveryState = 'running'
  status.panes[0].decision = 'pane_busy'
  const host = mockHost({ requests: { 'revive.status': () => status } })
  view = await mount(panel, { host })
  await view.press({ text: '1 candidate' })
  assert.ok(view.find({ text: /Eligible after restart/ }))
  await view.press({ text: '1 blocked' })
  assert.ok(view.find({ text: /Working folder missing/ }))
  assert.equal(view.find({ text: /Eligible after restart/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('Check again preserves its row and focuses the actual observation without requesting a retry', async () => {
  const status = sampleStatus()
  const row = status.panes[0]
  Object.assign(row, { decision: 'manual_only', recoveryState: 'unverified', observedAt: '2026-12-28T00:00:00Z' })
  const focused: string[] = []
  const host = mockHost({ requests: {
    'revive.status': () => status,
    'revive.recovery.recheck': (input) => {
      assert.equal(input.paneKey, row.key)
      assert.equal(input.observedAt, row.observedAt)
      return { state: 'elsewhere', reasonCode: 'different_target', focusHandle: 'actual' }
    },
    'revive.terminal.focus': ({ terminalId }) => { focused.push(terminalId); return { focused: true } }
  } })
  view = await mount(panel, { host })
  await view.press({ text: 'Check again' })
  assert.ok(view.find({ text: /Running in another pane/ }))
  assert.ok(view.find({ text: 'Check again' }))
  await view.press({ text: 'Focus pane' })
  assert.deepEqual(focused, ['actual'])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('protected comparison leaves the selected snapshot intact and release waits for confirmation', async () => {
  const current = sampleStatus()
  current.protection = { protectedId: 'prior', protectionReason: 'empty' }
  current.snapshots.push({ ...current.snapshots[0], id: 'prior' })
  let releases = 0
  const host = mockHost({ requests: {
    'revive.status': () => current,
    'revive.snapshot.diff': ({ fromId, toId }) => {
      assert.equal(fromId, 'prior')
      assert.equal(toId, current.latest!.id)
      return { fromId, toId, counts: { added: 0, removed: 2, changed: 0, unchanged: 0 }, workspaces: [], panes: [], warnings: [] }
    },
    'revive.snapshot.release': ({ snapshotId }) => {
      releases++
      const status = { ...current }
      delete status.protection
      return { released: snapshotId, status }
    }
  } })
  view = await mount(panel, { host })
  await view.press({ text: 'Compare protected' })
  assert.ok(view.find({ text: /2 removed/ }))
  await view.press({ text: 'Release protection' })
  assert.equal(releases, 0)
  await view.press({ text: 'Confirm release' })
  assert.equal(releases, 1)
  assert.deepEqual(view.refusals, [])
  assert.equal(view.find({ text: 'Release protection' }), null)
  assert.deepEqual(view.errors, [])
})

test('recent attempts are collapsed and display aggregate outcomes separately from live state', async () => {
  const status = sampleStatus()
  status.recovery.reports = [{ generation: 'gen-1', mode: 'rehydrate', startedAt: '2026-12-26T01:02:03.000Z',
    finishedAt: '2026-12-26T01:03:02.000Z', outcome: 'acknowledged', verified: 3, unverified: 1,
    failed: 1, skipped: 0, notAttempted: 2 }]
  const host = mockHost({ requests: { 'revive.status': () => status } })
  view = await mount(panel, { host })
  assert.equal(view.find({ text: /2 not attempted/ }), null)
  await view.toggle({ type: 'Collapsible', label: 'Recent recoveries' })
  assert.ok(view.find({ text: /3 verified/ }))
  assert.ok(view.find({ text: /2 not attempted/ }))
  assert.ok(view.find({ text: /acknowledged/ }))
  assert.deepEqual(view.errors, [])
})

test('Setup previews the shareable JSON locally only when requested', async () => {
  let reads = 0
  const host = mockHost({ requests: {
    'revive.status': () => sampleStatus(),
    'revive.doctor.share': () => {
      reads++
      return { version: '1.2.3', os: 'macOS', nodeMajor: 24,
        support: { inspectProcesses: true, offlineSnapshots: true, installHook: true, sendShellCommand: true }, checks: [] }
    }
  } })
  view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'setup')
  assert.equal(reads, 0)
  await view.press({ text: 'Shareable summary' })
  assert.equal(reads, 1)
  assert.ok(view.find({ text: /nodeMajor/ }))
  assert.deepEqual(view.errors, [])
})

for (const outcome of ['verified', 'unverified', 'failed'] as const) {
  test('staged recovery waits for a new decision after ' + outcome, async () => {
    const status = sampleStatus()
    const sent: string[] = []
    const host = mockHost({ requests: {
      'revive.status': () => status,
      'revive.stages.plan': ({ snapshotId, stages }) => ({
        snapshotId, stages, rows: status.panes.filter(row => stages.some(s => s.paneKeys.includes(row.key)))
      }),
      'revive.restore': ({ paneKeys, mode, snapshotId }) => {
        sent.push(...paneKeys!)
        return { status, result: {
          mode, snapshotId: snapshotId!, generation: 'g', executed: outcome === 'failed' ? 0 : 1,
          verified: outcome === 'verified' ? 1 : 0, failed: outcome === 'failed' ? 1 : 0,
          unverified: outcome === 'unverified' ? 1 : 0, skipped: 0,
          outcomes: [{ targetKey: paneKeys![0], worktreeId: 'ws', status: outcome === 'failed' ? 'failed' : 'sent',
            verification: outcome, updatedAt: '2026-12-28T00:00:00.000Z' }]
        } }
      }
    } })
    view = await mount(panel, { host })
    await view.press({ text: 'Run in stages' })
    await view.press({ text: 'Review stage 1' })
    assert.equal(sent.length, 0)
    assert.ok(view.find({ text: /claude --resume sess-123456/ }))
    await view.press({ text: 'Confirm stage 1' })
    assert.deepEqual(sent, ['ws::term_1'])
    assert.equal(view.find({ text: 'Confirm stage 2' }), null)
    if (outcome === 'failed') {
      assert.equal(view.find({ text: 'Review stage 2' }), null)
    } else {
      if (outcome === 'unverified') {
        assert.equal(view.find({ text: 'Review stage 2' }), null)
        await view.press({ text: 'Exclude unverified' })
      }
      await view.press({ text: 'Review stage 2' })
      assert.deepEqual(sent, ['ws::term_1'])
      await view.press({ text: 'Cancel stages' })
      assert.equal(view.find({ text: 'Confirm stage 2' }), null)
    }
    assert.deepEqual(sent, ['ws::term_1'])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  })
}

test('stage drafts do not cross tabs, boots or snapshots', async () => {
  const status = sampleStatus()
  status.bootId = 'boot'
  const host = mockHost({ requests: { 'revive.status': () => status } })
  view = await mount(panel, { host })
  await view.press({ text: 'Run in stages' })
  await view.select({ type: 'Tabs' }, 'setup')
  await view.select({ type: 'Tabs' }, 'restore')
  assert.equal(view.find({ text: 'Review stage 1' }), null)
  await view.press({ text: 'Run in stages' })
  await view.post('revive.changed', { ...status, bootId: 'other' })
  assert.equal(view.find({ text: 'Review stage 1' }), null)
  await view.press({ text: 'Run in stages' })
  await view.post('revive.changed', { ...status, latest: { ...status.latest!, id: 'different' } })
  assert.equal(view.find({ text: 'Review stage 1' }), null)
  assert.deepEqual(view.errors, [])
})

test('history loads older metadata and keeps selections outside the first page across push updates', async () => {
  const current = sampleStatus({ nextCursor: 'snap-001' })
  const old = { ...current.snapshots[0], id: 'old' }
  const selected = { ...current, latest: { ...current.latest!, id: old.id }, panes: [current.panes[1]] }
  let pages = 0
  const host = mockHost({ requests: {
    'revive.status': input => input?.snapshotId === old.id ? selected : current,
    'revive.snapshots.page': ({ cursor }) => {
      assert.equal(cursor, 'snap-001')
      pages++
      return { items: [old], nextCursor: null }
    }
  } })
  view = await mount(panel, { host })
  await view.press({ text: 'Load older snapshots' })
  await view.select({ label: 'Snapshot history' }, 'old')
  await view.post('revive.changed', current)
  assert.equal(pages, 1)
  assert.deepEqual(view.rowsOf({ label: 'Recovery decisions' }), ['ws::term_2'])
  assert.equal(view.find({ label: 'Snapshot history' })?.props.value, 'old')
  assert.deepEqual(view.errors, [])
})

test('a delayed historical status cannot overwrite an intervening push that removed its selection', async () => {
  const current = sampleStatus()
  const first = current.snapshots[0]
  const old = { ...first, id: 'old' }
  current.snapshots = [first, old]
  const newer = { ...current, snapshots: [{ ...first, id: 'new' }, first],
    latest: { ...current.latest!, id: 'new' }, panes: [current.panes[0]] }
  let resolve!: (value: ReviveStatusResult) => void
  let signal!: () => void
  const started = new Promise<void>(done => { signal = done })
  const pending = new Promise<ReviveStatusResult>(done => { resolve = done })
  const host = mockHost({ requests: {
    'revive.status': (input) => {
      if (input?.snapshotId !== old.id) return current
      signal()
      return pending
    }
  } })
  view = await mount(panel, { host })
  const selection = view.select({ label: 'Snapshot history' }, old.id)
  await started
  const update = view.post('revive.changed', newer)
  await Promise.resolve()
  resolve({ ...current, latest: { ...current.latest!, id: old.id }, panes: [current.panes[1]] })
  await Promise.all([selection, update])
  assert.equal(view.find({ label: 'Snapshot history' })?.props.value, 'new')
  assert.deepEqual(view.rowsOf({ label: 'Recovery decisions' }), ['ws::term_1'])
  assert.deepEqual(view.errors, [])
})

for (const theme of ['light', 'dark'] as const) {
  test('recovery prioritizes program and decision at 320px in ' + theme, async () => {
    const state = sampleStatus()
    state.panes[0].cwd = '/project/' + '한글-long-path/'.repeat(15)
    const host = mockHost({ requests: { 'revive.status': () => state } })
    view = await mount(panel, { host, theme })
    const table = { label: 'Recovery decisions' }
    assert.deepEqual(view.columnsOf(table), ['program', 'cwd', 'decision'])
    assert.deepEqual(view.columnsOf(table, { width: 320 }), ['program', 'decision'])
    assert.deepEqual(view.refusals, [])
  })
}

test('an earlier push cannot undo a later selected snapshot or enable a cleared pane', async () => {
  const a = Object.assign(sampleStatus(), { statusSequence: 1 })
  const first = a.snapshots[0]
  const b = Object.assign(sampleStatus({
    latest: { ...a.latest!, id: 'new' },
    snapshots: [{ ...first, id: 'new' }, { ...first, id: 'chosen' }]
  }), { statusSequence: 2 })
  const chosen = { ...b, statusSequence: 3, latest: { ...b.latest!, id: 'chosen' } }
  const host = mockHost({ requests: {
    'revive.status': input => input?.snapshotId === 'chosen' ? chosen : b
  } })
  view = await mount(panel, { host })
  await view.select({ label: 'Snapshot history' }, 'chosen')
  await view.press({ text: 'Clear selection' })
  await view.post('revive.changed', a)
  assert.equal(view.find({ label: 'Snapshot history' })?.props.value, 'chosen')
  assert.ok(view.find({ text: /0 of 2 eligible panes selected/ }))
  assert.deepEqual(view.errors, [])
})

for (const staged of [false, true]) {
  test('the ' + (staged ? 'staged' : 'individual') + ' confirmation repeats both branches and working folder', async () => {
    const state = sampleStatus()
    const row = state.panes[1]
    state.panes.reverse()
    Object.assign(row, { decision: 'manual_only', requiresSelection: true,
      locationState: 'branch_changed', cwd: '/app/backend',
      location: { hostId: 'local', path: '/app', branch: 'feature', bootId: 'boot' },
      reason: 'Branch changed: main → feature. Select this pane individually.' })
    const host = mockHost({ requests: {
      'revive.status': () => state,
      'revive.stages.plan': ({ snapshotId, stages }) => ({ snapshotId, stages, rows: state.panes })
    } })
    view = await mount(panel, { host })
    if (!staged) await view.press({ text: 'Clear selection' })
    await view.press({ text: 'Select ssh · term_2' })
    if (staged) {
      await view.press({ text: 'Run in stages' })
      await view.press({ text: 'Review stage 1' })
    } else {
      await view.press({ text: 'Relaunch idle panes' })
    }
    assert.ok(view.find({ text: /main.*feature/ }))
    assert.ok(view.find({ text: /\/app\/backend/ }))
    assert.deepEqual(view.refusals, [])
  })
}

for (const state of ['confirmed', 'failed'] as const) {
  test('rechecking queued input updates all live counts to ' + state, async () => {
    const status = sampleStatus()
    Object.assign(status.panes[0], { decision: 'manual_only', recoveryState: 'queued', observedAt: 'now' })
    const host = mockHost({ requests: {
      'revive.status': () => status,
      'revive.recovery.recheck': () => ({ state, reasonCode: 'test', focusHandle: 'term_1' })
    } })
    view = await mount(panel, { host })
    assert.ok(view.find({ text: '1 awaiting Enter' }))
    await view.press({ text: 'Check again' })
    assert.equal(view.find({ text: '1 awaiting Enter' }), null)
    assert.ok(view.find({ text: state === 'confirmed' ? '1 running' : '1 failed' }))
    assert.ok(view.find({ text: 'Check again' }))
    assert.deepEqual(view.errors, [])
  })
}
