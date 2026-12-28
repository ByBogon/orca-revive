import { readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { recheckLaunch } from './verification'
import { commandClaim, launchClaim } from './matching'
import { getReviveStatus, handleHookEvent, handleHookRehydrate, performAcknowledgeRecovery, performPinSnapshot, performReleaseProtection, performSave } from './engine'
import { resolvePaths } from './paths'
import { applyClone, planClone, previewRestore, runRestore, type RestoreExecutor } from './restore'
import {
  beginMutation, deleteSnapshot, listSnapshots, loadJournal, loadLatestSnapshot,
  loadPaneHookRecords, markBootPaneClaimed, protectionReason, saveSnapshot
} from './storage'
import { DEFAULT_CONFIG } from './toml'
import type { DetectedLiveProcess, ReviveConfig, ReviveSnapshot, RuntimeStateSnapshot, SavedPaneRecord } from './types'

isolateTestHome()

const config: ReviveConfig = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm', 'codex'], auto_restore: true }
const ws = { hostId: 'local', worktreeId: 'app', worktreePath: '/app' }
const server: SavedPaneRecord = {
  ...ws, handle: 'server', ptyId: 'pty-A', cwd: '/app/api', paneIndex: 0, capturedAt: new Date(0).toISOString(),
  isIdleShell: false, command: 'npm run dev', executable: 'npm', argv: ['npm', 'run', 'dev']
}
const agent: SavedPaneRecord = {
  ...ws, handle: 'agent', ptyId: 'pty-B', cwd: '/app', paneIndex: 1, capturedAt: server.capturedAt,
  isIdleShell: false, executable: 'codex', command: 'codex',
  agent: { agent: 'codex', sessionId: 'session-exact-111', source: 'orca-live' }
}
const live: DetectedLiveProcess = {
  ...server, tty: 'tty1', shellPid: 3, shellPgid: 3, tpgid: 4, isIdle: false, isStartup: false
}
const other = { ...ws, handle: 'other', ptyId: 'pty-C' }
const noDispatch: RestoreExecutor = {
  async sendText() { throw new Error('unexpected send') },
  async createTerminal() { throw new Error('unexpected creation') }
}

function snapshot(...panes: SavedPaneRecord[]): ReviveSnapshot {
  return {
    schemaVersion: 1, runtimeId: 'before', id: 'saved', trigger: 'manual', createdAt: server.capturedAt, createdAtMs: 0,
    workspaces: [{ ...ws, name: 'Application', branch: 'main', panes }],
    summary: {
      workspaceCount: 1, commandPaneCount: panes.length, paneCount: panes.length, agentPaneCount: panes.filter((p) => p.agent).length
    }
  }
}

function runtime(overrides: Partial<RuntimeStateSnapshot> = {}): RuntimeStateSnapshot {
  return {
    runtimeId: 'boot', inspectDirectory: () => 'present', workspaces: [{ hostId: 'local', id: 'app', path: '/app', branch: 'main', kind: 'worktree', name: 'App', terminalCount: 3 }],
    terminals: [server, agent, other], visualLayouts: [], observedAgents: [], historySessions: [], ...overrides
  }
}

test('CLI replay is opt-in for all restore modes, even with a wildcard and explicit pane selection', async () => {
  const paths = resolvePaths()
  const disabled = { ...DEFAULT_CONFIG, auto_restore: true, allowed_programs: ['*'] }
  const saved = snapshot(server, agent)
  saveSnapshot(paths, saved, 10)
  for (const mode of ['rehydrate', 'restore', 'recreate'] as const) {
    const params = { paths, config: disabled, runtime: runtime(), snapshot: saved, mode }
    const preview = previewRestore(params)
    assert.equal(preview.rows[0].decision, 'not_allowed')
    assert.match(preview.rows[0].reason, /Restore CLI commands/)
    assert.equal(preview.rows[0].command, undefined)
    assert.equal(preview.rows[1].decision, 'will_resume_agent')
    const res = await runRestore({ ...params, executor: noDispatch, paneKeys: ['app::server'] })
    assert.equal(res.executed, 0)
  }
  const hook = { paths, config: disabled, runtime: runtime(), runtimeId: 'boot', queued: true, ...server }
  assert.equal(handleHookRehydrate(hook), null)
  assert.equal(loadJournal(paths).claims.boot, undefined)
  assert.equal(handleHookRehydrate({ ...hook, config: { ...disabled, restore_commands: true } }), 'npm run dev')
})

test('copied layouts cannot run ordinary commands when command replay is off', () => {
  const paths = resolvePaths()
  const base = runtime()
  const target = { ...base.workspaces[0], id: 'feature', path: '/feature', name: 'feature' }
  const plan = planClone({ paths, targetWorktreeId: target.id, sourceWorkspace: snapshot(server).workspaces[0],
    config: { ...DEFAULT_CONFIG, allowed_programs: ['npm'] }, runtime: { ...base, workspaces: [...base.workspaces, target] } })
  const note = plan.rows[0].notes.join('\n')
  assert.match(note, /Restore CLI commands/)
  assert.ok(!note.includes('npm run dev'))
})

test('command identity respects complete arguments, worktree, directory, shell syntax and quoted words', () => {
  const key = launchClaim(server)
  assert.ok(key?.startsWith('command:'))
  assert.equal(key?.includes('npm'), false)
  assert.equal(commandClaim('app', { ...server, cwd: '/app/api/', command: 'npm  run "dev"' }), key)
  for (const change of [
    { command: 'npm run dev -- --port 8000' }, { command: 'npm run dev ""' }, { cwd: '/app/ui' },
    { executable: '/opt/bin/npm' }, { command: 'npm run developer' }, { cwd: undefined }
  ]) assert.notEqual(commandClaim('app', { ...server, ...change }), key)
  assert.notEqual(commandClaim('other', server), key)
  assert.notEqual(commandClaim('app', { ...server, command: 'npm run "$TASK"' }),
    commandClaim('app', { ...server, command: "npm run '$TASK'" }))
})

test('an exact foreground command elsewhere suppresses a send and new tab, with the real focus handle', () => {
  const saved = snapshot(server)
  for (const mode of ['rehydrate', 'restore', 'recreate'] as const) {
    const preview = (change: Partial<DetectedLiveProcess>) => previewRestore({
      snapshot: saved, config, mode, runtime: runtime({ liveProcesses: [{ ...live, ...other, ...change }] })
    }).rows[0]
    const row = preview({})
    assert.equal(row.recoveryState, 'running')
    assert.equal(row.decision, 'pane_busy')
    assert.equal(row.focusHandle, 'other')
    for (const change of [
      { isIdle: true }, { isStartup: true }, { cwd: '/app/web' }, { worktreeId: 'other' },
      { command: 'npm run dev -- --port 4001' }
    ]) assert.equal(preview(change).decision, 'will_relaunch')
  }
})

test('a fresh hook identifies transformed foreground argv while old boots and idle shells do not', () => {
  const hook = { ...server, ...other, agent: undefined, updatedAt: new Date().toISOString(), state: 'running' as const, runtimeId: 'boot' }
  const process = { ...live, ...other, command: 'node dev.js', executable: 'node' }
  const check = (runtimeId: string, isIdle = false) => previewRestore({
    snapshot: snapshot(server), config, hookRecords: new Map([[other.handle, { ...hook, runtimeId }]]),
    runtime: runtime({ liveProcesses: [{ ...process, isIdle }] })
  }).rows[0]
  assert.equal(check('boot').focusHandle, 'other')
  assert.equal(check('previous').decision, 'will_relaunch')
  assert.equal(check('boot', true).decision, 'will_relaunch')
})

test('same-plan command dedup prefers an existing pane, respecting explicit selections', () => {
  const saved = snapshot({ ...server, handle: 'gone', ptyId: 'gone' }, server)
  const options = { snapshot: saved, config, runtime: runtime(), mode: 'restore' as const }
  const plan = previewRestore(options)
  assert.deepEqual(plan.rows.map((r) => r.decision), ['pane_busy', 'will_relaunch'])
  assert.equal(plan.counts.willRelaunch, 1)
  assert.equal(previewRestore({ ...options, paneKeys: ['app::gone'] }).rows[0].decision, 'will_relaunch')
})

test('startup queues once across tabs, keeps the snapshot while waiting, and clears on a prompt event', async () => {
  const paths = resolvePaths()
  const saved = snapshot(server, { ...server, ...other })
  saveSnapshot(paths, saved, 10)
  const hook = { paths, config, runtime: runtime(), runtimeId: 'boot', queued: true, ...server }
  assert.equal(handleHookRehydrate(hook), 'npm run dev')
  assert.equal(handleHookRehydrate({ ...hook, ...other }), null)
  const boot = loadJournal(paths).claims.boot
  assert.equal(boot.panes[server.ptyId!], 'queued')
  assert.equal(boot.panes[launchClaim(server)!], 'queued')
  assert.equal(JSON.stringify(boot).includes('npm run dev'), false)
  const state = runtime({ liveProcesses: [{ ...live, isIdle: true }] })
  const status = await getReviveStatus({ paths, config, runtime: state })
  assert.equal(status.panes[0].recoveryState, 'queued')
  const result = await runRestore({ paths, snapshot: saved, config, runtime: state, mode: 'restore', executor: noDispatch })
  assert.equal(result.executed + result.failed, 0)
  const timer = await performSave({ paths, config, runtime: state, trigger: 'timer', force: true })
  assert.ok(timer.ok && timer.snapshot.workspaces[0].panes.find((p) => p.handle === 'server')?.command === server.command)
  handleHookEvent({ ...hook, phase: 'end', exitCode: 0 })
  const cleared = previewRestore({ snapshot: saved, runtime: state, config, journal: loadJournal(paths), hookRecords: loadPaneHookRecords(paths) })
  assert.equal(cleared.rows[0].decision, 'will_relaunch')
})

test('hook checks the live foreground process before queueing a duplicate in another tab', () => {
  const paths = resolvePaths()
  saveSnapshot(paths, snapshot(server), 10)
  const relaunch = handleHookRehydrate({
    paths, config, runtime: runtime(), ...server, runtimeId: 'boot', queued: true, readLiveProcesses: () => [{ ...live, ...other }]
  })
  assert.equal(relaunch, null)
  assert.equal(loadJournal(paths).claims.boot.panes.server, 'already-running')
})

test('the three agent recovery modes and the legacy off switch apply to both existing and missing panes', () => {
  const plan = (mode: ReviveConfig['agent_restore_mode'], selected: boolean, missing: boolean, enabled = true) =>
    previewRestore({
      config: { ...config, agent_restore_mode: mode, resume_agents: enabled },
      snapshot: snapshot(agent), mode: 'restore', paneKeys: selected ? ['app::agent'] : undefined,
      runtime: runtime({ terminals: missing ? [] : [agent] })
    }).rows[0]
  for (const missing of [true, false]) {
    assert.equal(plan('orca', true, missing).recoveryState, 'managed')
    assert.equal(plan('orca', true, missing).command, undefined)
    assert.equal(plan('manual', false, missing).decision, 'manual_only')
    assert.equal(plan('manual', true, missing).decision, 'will_resume_agent')
    assert.equal(plan('manual', true, missing).requiresSelection, true)
    assert.equal(plan('fallback', false, missing).decision, 'will_resume_agent')
    assert.equal(plan('fallback', true, missing, false).command, undefined)
  }
  const row = previewRestore({ config, snapshot: snapshot(agent), runtime: runtime({ agentListIncomplete: true }) }).rows[0]
  assert.equal(row.decision, 'pane_busy')
  assert.match(row.reason, /incomplete/)
})

test('manual mode excludes bulk operations and rechecks the individual confirmation', async () => {
  const paths = resolvePaths()
  const mode = { ...config, agent_restore_mode: 'manual' as const }
  const base = { paths, config: mode, snapshot: snapshot(agent), runtime: runtime(), mode: 'rehydrate' as const, executor: noDispatch }
  const bulk = await runRestore(base)
  assert.equal(bulk.skipped, 1)
  assert.equal(bulk.failed, 0)
  const paneKeys = ['app::agent']
  const expectedTargets = previewRestore({ ...base, config }).rows
  await assert.rejects(() => runRestore({ ...base, paneKeys, expectedTargets }), /confirm again/)
  assert.equal(loadJournal(paths).pending, null)
  const calls: string[] = []
  await runRestore({ ...base, paneKeys, executor: { ...noDispatch, async sendText(id) { calls.push(id) } } })
  assert.deepEqual(calls, ['agent'])
})

test('Orca starting the exact session between planning and dispatch cancels fallback', async () => {
  const paths = resolvePaths()
  const result = await runRestore({
    paths, config, snapshot: snapshot(agent), runtime: runtime(), mode: 'rehydrate', onlyUnclaimedForBoot: true,
    executor: { ...noDispatch, async readRuntimeState() {
      return runtime({ observedAgents: [{
        terminalId: other.handle, workspaceId: 'app', agent: 'codex', sessionId: agent.agent!.sessionId,
        state: 'running', updatedAt: Date.now()
      }] })
    } }
  })
  assert.equal(result.executed + result.failed, 0)
  assert.equal(result.skipped, 1)
  assert.equal(loadJournal(paths).pending, null)
})

test('accepted sends are verified only on the exact destination with a matching command', async () => {
  const paths = resolvePaths()
  const cases: Array<[Partial<RuntimeStateSnapshot>, boolean]> = [
    [{ liveProcesses: [live] }, true],
    [{ liveProcesses: [{ ...live, ...other }] }, false],
    [{ liveProcesses: [{ ...live, ptyId: 'changed' }] }, false],
    [{ runtimeId: 'new-boot', liveProcesses: [live] }, false],
    [{ liveProcesses: [{ ...live, command: 'npm run other' }] }, false],
    [{ liveProcesses: [{ ...live, isIdle: true }] }, false],
    [{}, false]
  ]
  for (const [after, succeeds] of cases) {
    let sent = false
    const result = await runRestore({
      paths, config: { ...config, timeout_ms: 120 }, snapshot: snapshot(server),
      paneKeys: ['app::server'], runtime: runtime(), mode: 'rehydrate',
      executor: { ...noDispatch, async sendText() { sent = true }, async readRuntimeState() { return runtime(sent ? after : {}) } }
    })
    assert.equal(result.verified, succeeds ? 1 : 0)
    assert.equal(result.unverified, succeeds ? 0 : 1)
    assert.equal(result.outcomes[0].verification, succeeds ? 'verified' : 'unverified')
    assert.equal(result.failed, 0)
    assert.equal(loadJournal(paths).pending, null)
  }
  const next = { paths, config, snapshot: snapshot(server), runtime: runtime(), mode: 'rehydrate' as const }
  assert.equal(previewRestore({ ...next, journal: loadJournal(paths) }).rows[0].recoveryState, 'unverified')
  const bulk = await runRestore({ ...next, executor: noDispatch })
  assert.equal(bulk.skipped, 1)
  assert.equal(bulk.failed, 0)
})

test('a delayed process and a new agent tab are verified together without resending', async () => {
  const paths = resolvePaths()
  const sent: string[] = []
  let reads = 0
  const newTab = { ...ws, handle: 'new', ptyId: 'pty-new' }
  const result = await runRestore({
    paths, config: { ...config, timeout_ms: 2000 }, runtime: runtime({ terminals: [server] }),
    snapshot: snapshot(server, agent), mode: 'restore',
    executor: {
      async sendText(id) { sent.push(id) },
      async createTerminal() { sent.push('created'); return { terminalId: newTab.handle } },
      async readRuntimeState() {
        reads++
        if (sent.length < 2) return runtime({ terminals: [server] })
        return runtime({
          terminals: [server, newTab], liveProcesses: [{ ...live, isIdle: reads < 3 }],
          observedAgents: [{ workspaceId: 'app', terminalId: newTab.handle, agent: 'codex',
            sessionId: agent.agent!.sessionId, state: 'running', updatedAt: Date.now() }]
        })
      }
    }
  })
  assert.deepEqual(sent, ['server', 'created'])
  assert.equal(result.verified, 2)
  assert.equal(result.unverified, 0)
  assert.equal(result.outcomes[1].handle, 'new')
  assert.equal(loadJournal(paths).claims.boot.panes.new, 'will_resume_agent')
  assert.equal(loadJournal(paths).pending, null)
})

test('a nonzero prompt after a send remains a partial recovery until acknowledged', async () => {
  const paths = resolvePaths()
  const saved = snapshot(server)
  saveSnapshot(paths, saved, 10)
  let sent = false
  const result = await runRestore({
    paths, config, runtime: runtime(), snapshot: saved, mode: 'rehydrate',
    executor: { ...noDispatch, async sendText() { sent = true }, async readRuntimeState() {
      if (!sent) return runtime()
      handleHookEvent({ paths, ...server, runtimeId: 'boot', phase: 'end', exitCode: 127 })
      return runtime({ liveProcesses: [{ ...live, isIdle: true }] })
    } }
  })
  assert.equal(result.verified, 0)
  assert.equal(result.failed, 1)
  assert.match(result.outcomes[0].detail!, /127/)
  assert.equal(loadJournal(paths).pending?.state, 'partial')
  assert.equal((await getReviveStatus({ paths, config, runtime: runtime() })).panes[0].recoveryState, 'failed')
  await assert.rejects(() => runRestore({ paths, config, runtime: runtime(), snapshot: saved,
    mode: 'rehydrate', executor: noDispatch }), /pending/i)
})

test('observer failure never retries an accepted send or reports a verified process', async () => {
  const paths = resolvePaths()
  let sends = 0
  const result = await runRestore({
    paths, config, runtime: runtime(), snapshot: snapshot(server), mode: 'rehydrate',
    executor: { ...noDispatch, async sendText() { sends++ }, async readRuntimeState() { if (!sends) return runtime()
      throw new Error('offline') } }
  })
  assert.equal(sends, 1)
  assert.equal(result.unverified, 1)
  assert.equal(result.verified, 0)
  assert.equal(loadJournal(paths).pending, null)
})

test('a queued command follows its PTY after a handle rotates and does not re-enter an active shell', () => {
  const paths = resolvePaths()
  const saved = snapshot(server)
  saveSnapshot(paths, saved, 10)
  handleHookRehydrate({ paths, config, runtime: runtime(), runtimeId: 'boot', queued: true, ...server })
  const rotated = { ...server, handle: 'rotated' }
  const options = { config, snapshot: saved, journal: loadJournal(paths) }
  const before = previewRestore({ ...options, runtime: runtime({ terminals: [rotated] }) }).rows[0]
  assert.equal(before.recoveryState, 'queued')
  assert.equal(before.focusHandle, 'rotated')
  const after = previewRestore({
    ...options, runtime: runtime({ terminals: [rotated], liveProcesses: [{ ...live, handle: 'rotated', command: 'node server.js' }] })
  }).rows[0]
  assert.equal(after.recoveryState, 'unverified')
  assert.equal(after.decision, 'pane_busy')
})

test('a fallback recheck cannot acquire a previously busy pane or a detached native chat', async () => {
  const after = runtime({ detachedAgents: [{ sessionId: agent.agent!.sessionId, agent: 'codex' }] })
  const saved = snapshot(server, agent)
  const plan = previewRestore({ runtime: after, config, snapshot: saved })
  assert.equal(plan.rows[1].recoveryState, 'running')
  assert.equal(plan.rows[1].focusHandle, undefined)
  const paths = resolvePaths()
  const result = await runRestore({
    paths, config, snapshot: saved, mode: 'rehydrate', onlyUnclaimedForBoot: true,
    runtime: runtime({ liveProcesses: [live] }), executor: { ...noDispatch, async readRuntimeState() { return after } }
  })
  assert.equal(result.skipped, 2)
  assert.equal(result.failed, 0)
})

test('acknowledging a partial launch blocks the same command in another tab across automatic saves', async () => {
  const paths = resolvePaths()
  const saved = snapshot(server, { ...server, ...other })
  saveSnapshot(paths, saved, 10)
  const pending = beginMutation(paths, 'rehydrate', 'previous', [{
    targetKey: 'app::server', worktreeId: ws.worktreeId, handle: server.handle
  }], saved.id)
  performAcknowledgeRecovery(paths, pending.generation)
  const options = { paths, runtime: runtime(), config, snapshot: saved }
  const before = previewRestore({ ...options, journal: loadJournal(paths), onlyUnclaimedForBoot: true })
  assert.equal(before.counts.willRelaunch, 0)
  const hook = { config, paths, runtime: runtime(), runtimeId: 'boot', ...other, cwd: server.cwd }
  assert.equal(handleHookRehydrate(hook), null)
  assert.equal(loadJournal(paths).claims.boot.panes.other, 'acknowledged')
  const timer = await performSave({ ...options, runtime: runtime({ terminals: [other], liveProcesses: [{ ...live, ...other }] }),
    trigger: 'timer', force: true })
  assert.ok(timer.ok && timer.snapshot.workspaces[0].panes[0].autoRestoreBlocked)
  assert.equal(handleHookRehydrate({ ...hook, runtimeId: 'next' }), null)
})

test('clone compares programs in the remapped folder and leaves manual agents as blank shells', () => {
  const paths = resolvePaths()
  const destination = { worktreeId: 'feature', worktreePath: '/feature', handle: 'dest', ptyId: 'dest-pty' }
  const base = runtime()
  const plan = (cwd: string) => planClone({
    paths, config: { ...config, agent_restore_mode: 'manual' }, targetWorktreeId: 'feature',
    sourceWorkspace: snapshot(server, agent).workspaces[0],
    runtime: {
      ...base, terminals: [...base.terminals, destination], liveProcesses: [live, { ...live, ...destination, cwd }],
      workspaces: [...base.workspaces, { ...base.workspaces[0], id: 'feature', path: '/feature', name: 'feature' }]
    }
  }).rows[0].notes.join('\n')
  assert.match(plan('/feature/api'), /command is already running/)
  assert.match(plan('/feature/api'), /manual agent recovery only/)
  assert.match(plan('/feature/web'), /cd \/feature\/api && npm run dev/)
})

test('the startup hook recognizes a transformed process in another saved PTY in the same worktree', () => {
  const paths = resolvePaths()
  saveSnapshot(paths, snapshot(server, { ...server, ...other }), 10)
  handleHookEvent({ paths, ...other, phase: 'start', cwd: server.cwd, command: server.command, runtimeId: 'boot' })
  const launch = handleHookRehydrate({
    paths, config, runtime: runtime(), ...server, runtimeId: 'boot', queued: true,
    readLiveProcesses: () => [{
      ...live, ...other, worktreeId: undefined, executable: 'node', command: 'node server.js', argv: ['node', 'server.js']
    }]
  })
  assert.equal(launch, null)
  assert.equal(loadJournal(paths).claims.boot.panes.server, 'already-running')
})

test('a queued command cannot preserve a different command saved later on the same terminal', async () => {
  const paths = resolvePaths()
  saveSnapshot(paths, snapshot(server), 10)
  handleHookRehydrate({ paths, config, runtime: runtime(), ...server, runtimeId: 'boot', queued: true })
  const manual = await performSave({
    paths, config, runtime: runtime({ terminals: [server],
      liveProcesses: [{ ...live, command: 'npm run other', argv: ['npm', 'run', 'other'] }] }), trigger: 'manual'
  })
  assert.ok(manual.ok && manual.snapshot.workspaces[0].panes[0].command === 'npm run other')
  const timer = await performSave({
    paths, config, runtime: runtime({ terminals: [server], liveProcesses: [{ ...live, isIdle: true }] }),
    trigger: 'timer', force: true
  })
  assert.ok(timer.ok && timer.snapshot.workspaces[0].panes[0].isIdleShell)
})

test('a branch change requires a fresh, individual decision even on the original PTY', async () => {
  const state = runtime()
  const base = { paths: resolvePaths(), snapshot: snapshot(server), config, runtime: state, mode: 'rehydrate' as const }
  const expectedTargets = previewRestore(base).rows
  const changed = runtime()
  changed.workspaces[0].branch = 'feature'
  let sends = 0
  const executor = { ...noDispatch, async sendText() { sends++ }, async readRuntimeState() { return changed } }
  await assert.rejects(() => runRestore({ ...base, expectedTargets, executor }), /confirm again/)
  assert.equal(sends, 0)
  assert.equal(loadJournal(base.paths).pending, null)
  const options = { ...base, runtime: changed }
  const row = previewRestore(options).rows[0]
  assert.equal(row.decision, 'manual_only')
  assert.match(row.reason, /main.*feature/)
  const individual = previewRestore({ ...options, paneKeys: [row.key] }).rows[0]
  assert.equal(individual.decision, 'will_relaunch')
  assert.match(individual.reason, /main.*feature/)
  assert.equal(previewRestore({ ...options, paneKeys: [row.key], onlyUnclaimedForBoot: true }).counts.willRelaunch, 0)
  changed.workspaces[0].branch = 'other'
  await assert.rejects(() => runRestore({ ...options, expectedTargets: [row], paneKeys: [row.key], executor }), /confirm again/)
  assert.equal(sends, 0)
})

test('a moved workspace or missing or unknown host blocks even selected sends and leaves hook claims free', () => {
  const paths = resolvePaths()
  const saved = snapshot(server)
  saveSnapshot(paths, saved, 5)
  for (const change of [{ hostId: null }, { hostId: 'ssh:other' }, { path: '/elsewhere' }]) {
    const state = runtime({ inspectDirectory() { throw new Error('must not probe this directory') } })
    Object.assign(state.workspaces[0], change)
    const row = previewRestore({ snapshot: saved, config, runtime: state, paneKeys: ['app::server'] }).rows[0]
    assert.equal(row.decision, 'not_allowed')
    assert.equal(row.command, undefined)
    assert.equal(handleHookRehydrate({ paths, config, runtimeId: 'boot', runtime: state, ...server }), null)
  }
  assert.equal(handleHookRehydrate({ paths, config, runtimeId: 'boot', ...server }), null)
  assert.equal(loadJournal(paths).claims.boot, undefined)
})

test('recheck each destination between sends and stop on changed identity', async () => {
  const second = { ...server, ...other, command: 'npm test', argv: ['npm', 'test'] }
  const sent: string[] = []
  const saved = snapshot(server, second)
  const options = { snapshot: saved, config: { ...config, timeout_ms: 40 }, runtime: runtime() }
  const result = await runRestore({ ...options, paths: resolvePaths(), mode: 'rehydrate',
    expectedTargets: previewRestore(options).rows,
    executor: { ...noDispatch, async sendText(handle) { sent.push(handle) },
      async readRuntimeState() { return sent.length ? runtime({ terminals: [server, { ...other, ptyId: 'replacement' }] }) : runtime() } }
  })
  assert.deepEqual(sent, ['server'])
  assert.equal(result.failed, 1)
})

test('explicit copying accepts a distinct root but binds the chosen host, path and branch', () => {
  const paths = resolvePaths()
  const state = runtime()
  const target = { ...state.workspaces[0], id: 'dest', path: '/dest', branch: 'other' }
  state.workspaces.push(target)
  const plan = () => planClone({ paths, runtime: state, config, sourceWorkspace: snapshot(server).workspaces[0], targetWorktreeId: 'dest' })
  const first = plan()
  assert.match(first.rows[0].notes.join(' '), /npm run dev/)
  target.branch = 'next'
  assert.notEqual(first.planId, plan().planId)
  target.hostId = null
  assert.equal(plan().rows[0].notes.join(' ').includes('npm run dev'), false)
  target.hostId = 'local'
  state.inspectDirectory = () => 'missing'
  assert.equal(plan().rows[0].notes.join(' ').includes('npm run dev'), false)
})

test('a running command can still be a next-start candidate while history stays manual', async () => {
  const paths = resolvePaths()
  const first = snapshot(server)
  saveSnapshot(paths, first, 10)
  saveSnapshot(paths, { ...first, id: 'two', createdAtMs: 2 }, 10)
  const opts = { paths, runtime: runtime({ liveProcesses: [live] }), config }
  const status = await getReviveStatus(opts)
  assert.equal(status.panes[0].recoveryState, 'running')
  assert.equal(status.readiness?.counts.candidate, 1)
  const history = await getReviveStatus({ ...opts, snapshotSelector: first.id })
  assert.equal(history.readiness?.scope, 'selected')
  assert.equal(history.readiness?.counts.candidate, 0)
  assert.equal((await getReviveStatus(opts)).latest?.id, 'two')
})

test('a late verification reads once and never sends again, changes the journal or clears a pending operation', async () => {
  const paths = resolvePaths()
  const saved = snapshot(server)
  saveSnapshot(paths, saved, 3)
  let sends = 0
  const first = await runRestore({ paths, config: { ...config, timeout_ms: 0 }, runtime: runtime(),
    snapshot: saved, mode: 'rehydrate', executor: { ...noDispatch, async sendText() { sends++ } } })
  assert.equal(first.unverified, 1)
  const row = (await getReviveStatus({ paths, config, runtime: runtime() })).panes[0]
  assert.ok(row.observedAt)
  const input = { snapshotId: saved.id, paneKey: row.key, observedAt: row.observedAt }
  beginMutation(paths, 'restore', 'boot', [], saved.id)
  const before = loadJournal(paths)
  let reads = 0
  const check = (state: RuntimeStateSnapshot) => recheckLaunch(paths, input, config, async () => { reads++; return state })
  const result = await check(runtime({ liveProcesses: [live] }))
  assert.equal(result.state, 'confirmed')
  assert.equal(reads, 1)
  assert.equal(sends, 1)
  const rotated = { ...server, handle: 'rotated' }
  assert.equal((await check(runtime({ terminals: [rotated], liveProcesses: [{ ...live, ...rotated }] }))).focusHandle, 'rotated')
  assert.equal((await check(runtime({ liveProcesses: [{ ...live, ...other }] }))).state, 'elsewhere')
  assert.equal((await check(runtime({ terminals: [{ ...server, ptyId: 'reused' }], liveProcesses: [live] }))).state, 'stale')
  assert.equal((await check(runtime({ runtimeId: 'after' }))).state, 'stale')
  assert.equal((await check(runtime({ liveProcesses: [{ ...live, isStartup: true }] }))).state, 'unverified')
  assert.equal((await recheckLaunch(paths, input, config, async () => { throw new Error('offline') })).state, 'unverified')
  const skipped = await recheckLaunch(paths, input, { ...config, timeout_ms: 0 }, async () => { reads++; return runtime() })
  assert.equal(skipped.state, 'unverified')
  assert.equal(reads, 6)
  assert.equal((await recheckLaunch(paths, { ...input, observedAt: 'old' }, config, async () => runtime())).state, 'stale')
  assert.deepEqual(loadJournal(paths), before)
})

test('recheck cannot promote a queued input or accept a different snapshot or intervening attempt', async () => {
  const paths = resolvePaths()
  const saved = snapshot(server)
  saveSnapshot(paths, saved, 3)
  handleHookRehydrate({ paths, runtime: runtime(), config, ...server, runtimeId: 'boot', queued: true })
  const row = (await getReviveStatus({ paths, config, runtime: runtime() })).panes[0]
  const input = { snapshotId: saved.id, paneKey: row.key, observedAt: row.observedAt! }
  assert.equal((await recheckLaunch(paths, input, config, async () => runtime())).state, 'queued')
  const next = { ...saved, id: 'next', createdAtMs: 1 }
  saveSnapshot(paths, next, 3)
  assert.equal((await recheckLaunch(paths, { ...input, snapshotId: 'next' }, config, async () => runtime())).state, 'stale')
  const stale = await recheckLaunch(paths, input, config, async () => {
    markBootPaneClaimed(paths, 'boot', 'other', 'unverified', 'pty-C', launchClaim(server), saved.id)
    return runtime({ liveProcesses: [live] })
  })
  assert.equal(stale.state, 'stale')
})

function scheduledSnapshot(count: number, id: string, trigger: ReviveSnapshot['trigger'] = 'timer') {
  const panes = Array.from({ length: count }, (_, i) => ({
    ...server, handle: 'term_' + i, ptyId: 'pty_' + i, command: 'npm run app-' + i, argv: ['npm', 'run', 'app-' + i]
  }))
  return { ...snapshot(...panes), id, trigger }
}

test('large drops compare each workspace, protecting a single prior snapshot without changing the automatic target', async () => {
  const paths = resolvePaths()
  const prior = scheduledSnapshot(4, 'prior', 'manual')
  const empty = scheduledSnapshot(0, 'empty')
  assert.equal(protectionReason(prior, scheduledSnapshot(2, 'half')), 'large_drop')
  assert.equal(protectionReason(prior, scheduledSnapshot(3, 'three')), null)
  assert.equal(protectionReason(scheduledSnapshot(1, 'one'), empty), 'empty')
  assert.equal(protectionReason(empty, empty), null)
  assert.equal(protectionReason(prior, { ...empty, trigger: 'manual' }), null)
  assert.equal(protectionReason(prior, { ...empty, workspaces: [] }), null)
  saveSnapshot(paths, prior, 1)
  const result = await performSave({ paths, config: { ...config, retention: 1 }, trigger: 'timer', force: true,
    runtime: runtime({ terminals: [] }) })
  assert.ok(result.ok)
  const latest = loadLatestSnapshot(paths)!
  assert.equal(latest.id, result.snapshot.id)
  assert.equal(latest.summary.commandPaneCount, 0)
  assert.equal(JSON.parse(readFileSync(paths.latestFile, 'utf8')).protectedId, prior.id)
  const status = await getReviveStatus({ paths, config, runtime: runtime() })
  assert.equal(status.protection?.protectedId, prior.id)
  assert.equal(status.protection?.protectionReason, 'empty')
  assert.equal(status.snapshots.length, 2)
  let sent = 0
  await runRestore({ paths, runtime: runtime(), snapshot: latest, mode: 'restore', config,
    executor: { ...noDispatch, async sendText() { sent++ }, async createTerminal() { sent++; return { terminalId: 'new' } } } })
  assert.equal(sent, 0)
  assert.throws(() => deleteSnapshot(paths, prior.id), /protection/i)
  assert.throws(() => deleteSnapshot(paths, latest.id), /protected/i)
  assert.throws(() => performReleaseProtection(paths, latest.id), /changed/)
  performReleaseProtection(paths, prior.id)
  assert.equal(listSnapshots(paths).length, 2)
  saveSnapshot(paths, { ...empty, id: 'later' }, 1)
  assert.equal(listSnapshots(paths).length, 1)
})

test('continuous losses preserve the first baseline, pinning converts it, missing baselines warn', async () => {
  const paths = resolvePaths()
  for (const [count, id] of [[4, 'a'], [2, 'b'], [0, 'c']] as const) saveSnapshot(paths, scheduledSnapshot(count, id), 1)
  const status = () => getReviveStatus({ paths, config, runtime: runtime() })
  assert.equal((await status()).protection?.protectedId, 'a')
  performPinSnapshot(paths, 'a', true)
  assert.equal((await status()).protection, undefined)
  saveSnapshot(paths, scheduledSnapshot(2, 'd'), 1)
  saveSnapshot(paths, scheduledSnapshot(0, 'e'), 1)
  assert.equal(listSnapshots(paths).length, 3)
  assert.equal((await status()).protection?.protectedId, 'd')
  unlinkSync(join(paths.snapshotsDir, 'd.json'))
  assert.ok((await status()).protection?.warning)
  assert.equal(loadLatestSnapshot(paths)?.id, 'e')
  assert.equal(listSnapshots(paths).find(s => s.snapshot.id === 'a')?.snapshot.pinned, true)
})

test('a new branch cannot inherit the previous command during startup', async () => {
  const paths = resolvePaths()
  saveSnapshot(paths, snapshot(server), 1)
  const state = runtime({ terminals: [server], liveProcesses: [{ ...live, isIdle: true, command: undefined, executable: undefined }] })
  state.workspaces[0].branch = 'another'
  const saved = await performSave({ paths, runtime: state, config, trigger: 'timer', force: true })
  assert.ok(saved.ok)
  assert.equal(saved.snapshot.summary.commandPaneCount, 0)
  assert.equal((await getReviveStatus({ paths, config, runtime: state })).protection?.protectedId, 'saved')
})

test('hooks leave reused handles, conflicting PTYs and stale boots unclaimed', () => {
  const paths = resolvePaths()
  saveSnapshot(paths, snapshot(server), 5)
  const live = { ...server, ptyId: 'pty-replacement' }
  for (const item of [
    { runtime: runtime({ terminals: [live] }), ptyId: '' },
    { runtime: runtime({ terminals: [live] }), ptyId: live.ptyId },
    { runtime: runtime({ daemonGenerationId: 'new-boot' }), ptyId: server.ptyId },
    { runtime: runtime({ terminals: [] }), ptyId: 'missing' }
  ]) {
    assert.equal(handleHookRehydrate({ paths, config, runtimeId: 'boot', ...server, ...item }), null)
    assert.deepEqual(loadJournal(paths).claims, {})
  }
})

test('a newer attempt supersedes the old observation even when dispatch is interrupted', async () => {
  const paths = resolvePaths()
  const saved = snapshot(server)
  saveSnapshot(paths, saved, 3)
  markBootPaneClaimed(paths, 'boot', 'server', 'unverified', 'pty-A', launchClaim(server), saved.id, 'app::server')
  const row = (await getReviveStatus({ paths, config, runtime: runtime() })).panes[0]
  const input = { snapshotId: saved.id, paneKey: row.key, observedAt: row.observedAt! }
  assert.ok(input.observedAt)
  const result = await recheckLaunch(paths, input, config, async () => {
    beginMutation(paths, 'rehydrate', 'boot', [
      { targetKey: row.key, handle: 'server', worktreeId: 'app', command: server.command }
    ], saved.id)
    return runtime({ liveProcesses: [live] })
  })
  assert.equal(result.state, 'stale')
  assert.equal(loadJournal(paths).pending?.state, 'in_progress')
})

test('creating a destination cannot upgrade a reviewed empty shell into an agent launch', async () => {
  const paths = resolvePaths()
  const base = runtime({ agentListIncomplete: true })
  const sourceWorkspace = { ...snapshot(agent).workspaces[0], projectId: 'p' }
  const params = { paths, config, sourceWorkspace, runtime: base, newWorktreeName: 'copy' }
  const plan = planClone(params)
  assert.match(plan.rows[0].notes.join(' '), /opens shell/)
  const created = { ...base.workspaces[0], id: 'copy', path: '/copy', name: 'copy', branch: 'copy' }
  const commands: (string | undefined)[] = []
  await applyClone({ ...params, expectedPlanId: plan.planId, executor: {
    ...noDispatch, async createWorkspace() { return { workspaceId: 'copy', workspacePath: '/copy' } },
    async readRuntimeState() { return runtime({ workspaces: [...base.workspaces, created] }) },
    async createTerminal(request) { commands.push(request.command); return { terminalId: 'new' } },
    async resumeAgent() { commands.push('resume'); return { terminalId: 'new', started: true } }
  } })
  assert.deepEqual(commands, [undefined])
})

test('an older timer observation cannot replace a newer manual empty save', async () => {
  const paths = resolvePaths()
  const policy = { ...config, retention: 1 }
  const older = runtime({ liveProcesses: [live], terminals: [server] })
  const empty = await performSave({ paths, config: policy, runtime: runtime({ terminals: [] }), trigger: 'manual' })
  assert.ok(empty.ok)
  const stale = { paths, config: policy, runtime: older, trigger: 'timer' as const, expectedLatestId: null }
  const result = await performSave(stale)
  assert.ok(result.ok)
  assert.equal(result.filePath, '')
  assert.equal(loadLatestSnapshot(paths)?.id, empty.snapshot.id)
  assert.equal(loadLatestSnapshot(paths)?.summary.commandPaneCount, 0)
})

test('a confirmed idle process takes precedence over a running hook on explicit save', async () => {
  const paths = resolvePaths()
  handleHookEvent({ paths, ...server, runtimeId: 'boot', phase: 'start' })
  const process = { ...live, isIdle: true, executable: undefined, command: undefined, argv: undefined }
  const result = await performSave({ paths, config, trigger: 'manual',
    runtime: runtime({ terminals: [server], liveProcesses: [process] }) })
  assert.ok(result.ok)
  assert.equal(result.snapshot.summary.commandPaneCount, 0)
  assert.equal(result.snapshot.workspaces[0].panes[0].command, undefined)
})
