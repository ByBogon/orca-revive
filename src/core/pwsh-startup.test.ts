import { test, assert } from 'orca/testing'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolateTestHome } from '../../tests/isolated-home'
import { resolvePaths } from './paths'
import { captureRuntime, currentPaneHook } from './capture'
import { matchTerminals } from './matching'
import { acknowledgeRecovery, beginMutation, loadJournal, savePaneHookRecord, saveSnapshot, withOperationLockSync } from './storage'
import { DEFAULT_CONFIG } from './toml'
import type { ReviveSnapshot, RuntimeStateSnapshot, SavedPaneRecord } from './types'

isolateTestHome()

function fixture(change: Partial<SavedPaneRecord> = {}) {
  const paths = resolvePaths()
  const cwd = process.env.HOME!
  const pane = { worktreeId: 'w', worktreePath: cwd, handle: 'old', ptyId: 'old-pty', tabId: 'tab',
    leafId: 'leaf', paneIndex: 0, capturedAt: 'now', isIdleShell: false,
    executable: 'npm', command: 'npm run dev', argv: ['npm', 'run', 'dev'], cwd, ...change }
  const snapshot: ReviveSnapshot = { schemaVersion: 1, id: 'last', createdAtMs: 1, createdAt: 'now',
    trigger: 'manual', runtimeId: 'daemon-v1:previous', workspaces: [{ worktreeId: 'w', worktreePath: cwd,
      hostId: 'local', branch: 'main', name: 'project', panes: [pane] }],
    summary: { paneCount: 1, commandPaneCount: 1, agentPaneCount: pane.agent ? 1 : 0, workspaceCount: 1 } }
  saveSnapshot(paths, snapshot, 10)
  const config = { ...DEFAULT_CONFIG, auto_restore: true, allowed_programs: ['npm', 'codex'], settle_ms: 0 }
  const term = { handle: 'new', ptyId: 'new-pty', worktreeId: 'w', worktreePath: cwd, tabId: 'tab', leafId: 'leaf',
    connected: true, writable: true, executionHostId: 'local' }
  const bootId = 'daemon-v1:current'
  const runtime: RuntimeStateSnapshot = { runtimeId: 'worker', daemonGenerationId: bootId, terminals: [term],
    workspaces: [{ id: 'w', name: 'project', path: cwd, branch: 'main', kind: 'worktree', hostId: 'local', terminalCount: 1 }],
    visualLayouts: [], observedAgents: [], historySessions: [] }
  const prompt = { handle: term.handle, worktreeId: 'w', paneKey: 'tab:leaf', ptyId: term.ptyId, bootId, cwd }
  return { paths, config, runtime, prompt, term, snapshot }
}

test('the first PowerShell prompt recovers only its stable pane across a PTY restart and claims once', async () => {
  const { prepareStartup, claimStartup } = await import('./pwsh-startup')
  const { paths, config, runtime, prompt } = fixture()
  const plan = prepareStartup(paths, prompt, DEFAULT_CONFIG)!
  assert.ok(plan)
  assert.deepEqual(plan.launch.argv, ['npm', 'run', 'dev'])
  assert.ok(!JSON.stringify(plan.request).includes('npm'))
  assert.ok(!JSON.stringify(plan.request).includes(prompt.cwd))
  assert.equal(claimStartup(paths, plan.request, config, runtime), plan.proof)
  assert.equal(claimStartup(paths, plan.request, config, runtime), null)
  const boot = loadJournal(paths).claims[prompt.bootId]
  assert.ok(boot.panes['new-pty'])
  assert.equal(Object.values(boot.launches!)[0].state, 'unverified')
})

test('Windows startup fails closed when identity, policy, location or prompt readiness changes', async () => {
  const { prepareStartup, claimStartup } = await import('./pwsh-startup')
  const { paths, config, runtime, prompt, term, snapshot } = fixture()
  const plan = prepareStartup(paths, prompt, config)!
  assert.equal(prepareStartup(paths, { ...prompt, paneKey: 'wrong' }, config), null)
  const attempt = (updates: Partial<RuntimeStateSnapshot> = {}) =>
    claimStartup(paths, plan.request, config, { ...runtime, ...updates })
  for (const change of [{ auto_restore: false }, { allowed_programs: [] }, { exclude_roots: [prompt.cwd] }]) {
    assert.equal(claimStartup(paths, plan.request, { ...config, ...change }, runtime), null)
  }
  for (const delta of [{ handle: 'other' }, { leafId: 'other' }, { tabId: 'other' }, { ptyId: 'other' },
    { connected: false }, { writable: false }, { writable: undefined }, { orphaned: true }, { agentIdentity: 'codex' },
    { executionHostId: 'ssh' }, { executionHostId: null }]) {
    assert.equal(attempt({ terminals: [{ ...term, ...delta }] }), null)
  }
  for (const delta of [{ hostId: 'ssh' }, { branch: 'other' }, { path: 'other' }, { hostId: null }]) {
    assert.equal(attempt({ workspaces: [{ ...runtime.workspaces[0], ...delta }] }), null)
  }
  assert.equal(attempt({ terminals: [term, term] }), null)
  assert.equal(attempt({ agentListIncomplete: true }), null)
  assert.equal(attempt({ daemonGenerationId: 'changed' }), null)
  assert.equal(attempt({ observedAgents: [{ terminalId: 'new', workspaceId: 'w', updatedAt: 1, state: 'running' }] }), null)
  assert.equal(claimStartup(paths, { ...plan.request, createdAtMs: 1 }, config, runtime), null)
  withOperationLockSync(paths, 'save', () => assert.equal(attempt(), null))
  assert.deepEqual(loadJournal(paths).claims, {})
  saveSnapshot(paths, { ...snapshot, id: 'different' }, 10)
  assert.equal(attempt(), null)
})

test('PowerShell fallback never duplicates a live agent and never resumes an interrupted generation', async () => {
  const { prepareStartup, claimStartup } = await import('./pwsh-startup')
  const agent = { agent: 'codex', sessionId: 'thread-123', source: 'orca-live' as const }
  const { paths, config, runtime, prompt } = fixture({ agent, argv: undefined, command: undefined, executable: 'codex' })
  const plan = prepareStartup(paths, prompt, config)!
  for (const change of [{ resume_agents: false }, { agent_restore_mode: 'orca' as const }, { agent_restore_mode: 'manual' as const }]) {
    assert.equal(claimStartup(paths, plan.request, { ...config, ...change }, runtime), null)
  }
  assert.equal(claimStartup(paths, plan.request, config, { ...runtime, detachedAgents: [agent] }), null)
  const pending = beginMutation(paths, 'restore', 'daemon-v1:interrupted', [{ targetKey: 'w::old', worktreeId: 'w' }], 'last')
  assert.equal(claimStartup(paths, plan.request, config, runtime), null)
  assert.ok(loadJournal(paths).pending)
  acknowledgeRecovery(paths, pending.generation)
  assert.equal(claimStartup(paths, plan.request, config, runtime), null)
})

test('PowerShell resumes an exact allowed session once even when two local panes request it together', async () => {
  const { listenForPowerShell, requestPowerShellStartup } = await import('./pwsh-handoff')
  const agent = { agent: 'codex', sessionId: 'thread-CaseSensitive', source: 'orca-live' as const }
  const { paths, config, runtime, prompt, term, snapshot } = fixture({ agent, argv: undefined, command: undefined, executable: 'codex' })
  const ws = snapshot.workspaces[0]
  ws.panes.push({ ...ws.panes[0], handle: 'old2', leafId: 'leaf2', ptyId: 'old-pty2', paneIndex: 1 })
  saveSnapshot(paths, { ...snapshot, id: 'two',
    summary: { workspaceCount: 1, paneCount: 2, commandPaneCount: 2, agentPaneCount: 2 } }, 10)
  const other = { ...term, handle: 'new2', leafId: 'leaf2', ptyId: 'new-pty2' }
  runtime.terminals.push(other)
  const service = listenForPowerShell(paths, { config: async () => config, read: async () => runtime })
  try {
    const results = await Promise.all([
      requestPowerShellStartup(paths, prompt),
      requestPowerShellStartup(paths, { ...prompt, handle: other.handle, ptyId: other.ptyId, paneKey: 'tab:leaf2' })
    ])
    assert.deepEqual(results.filter(Boolean), [{ argv: ['codex', 'resume', 'thread-CaseSensitive'], cwd: prompt.cwd }])
  } finally { service.dispose() }
})

test('only the same unique Windows tab and leaf survive PTY and handle changes', () => {
  const { snapshot, term } = fixture()
  const [pane] = snapshot.workspaces[0].panes
  const match = (terms: typeof term[]) => matchTerminals([pane], terms, 'tab-leaf').get(pane)?.terminal
  assert.equal(match([term]), term)
  assert.equal(match([term, term]), undefined)
  assert.equal(match([{ ...term, tabId: 'other', handle: pane.handle, ptyId: pane.ptyId! }]), undefined)
  assert.equal(match([{ ...term, worktreeId: 'other' }]), undefined)
  assert.equal(matchTerminals([pane], [term]).get(pane)?.terminal, undefined)
})

test('only a verified PowerShell launch can supply a missing foreground directory during capture', () => {
  const { term, runtime, prompt } = fixture()
  const hook = { shell: 'pwsh' as const, handle: term.handle, worktreeId: term.worktreeId,
    paneKey: prompt.paneKey, runtimeId: prompt.bootId, state: 'running' as const, cwd: prompt.cwd, updatedAt: 'now' }
  const records = new Map([[term.handle, hook]])
  const allowed = [join(prompt.cwd, 'excluded')]
  mkdirSync(allowed[0], { recursive: true })
  assert.equal(currentPaneHook(term, runtime, records), hook)
  assert.equal(captureRuntime(runtime, allowed, records).runtime.terminals.length, 1)
  assert.equal(captureRuntime(runtime, [prompt.cwd], records).runtime.terminals.length, 0)
  for (const change of [{ paneKey: 'wrong' }, { worktreeId: undefined }, { runtimeId: 'unknown' }, { state: 'idle' as const }]) {
    const stale = new Map([[term.handle, { ...hook, ...change }]])
    assert.equal(captureRuntime(runtime, allowed, stale).runtime.terminals.length, 0)
  }
})

test('PowerShell leaves ongoing commands alone', async () => {
  const { prepareStartup, claimStartup } = await import('./pwsh-startup')
  const { paths, config, runtime, prompt } = fixture()
  const plan = prepareStartup(paths, prompt, config)!
  savePaneHookRecord(paths, { handle: 'new', cwd: prompt.cwd, state: 'running', runtimeId: prompt.bootId,
    worktreeId: 'w', ptyId: 'new-pty', updatedAt: new Date().toISOString(), command: 'another', executable: 'another' })
  assert.equal(claimStartup(paths, plan.request, config, runtime), null)
})

test('only a live worker can authorize the waiting PowerShell startup, never a later prompt', async () => {
  const { listenForPowerShell, requestPowerShellStartup } = await import('./pwsh-handoff')
  const { paths, config, runtime, prompt } = fixture()
  let reads = 0
  let flushed = 0
  const service = listenForPowerShell(paths, {
    config: async () => config, read: async () => { reads++; return runtime },
    idle: () => { if (!service.busy) flushed++ }
  })
  try {
    const result = await requestPowerShellStartup(paths, prompt)
    assert.deepEqual(result, { cwd: prompt.cwd, argv: ['npm', 'run', 'dev'] })
    assert.ok(reads >= 1)
    assert.ok(flushed > 0)
    assert.equal(await requestPowerShellStartup(paths, prompt), null)
    assert.deepEqual(readdirSync(join(paths.stateDir, 'pwsh')), [])
  } finally { service.dispose() }
})

test('the worker rechecks a setting change after settling and leaves no reusable startup ticket', async () => {
  const { listenForPowerShell, requestPowerShellStartup } = await import('./pwsh-handoff')
  const { paths, config, runtime, prompt } = fixture()
  let enabled = true
  const service = listenForPowerShell(paths, {
    config: async () => ({ ...config, auto_restore: enabled }),
    read: async () => { enabled = false; return runtime }
  })
  try {
    assert.equal(await requestPowerShellStartup(paths, prompt), null)
    assert.deepEqual(loadJournal(paths).claims, {})
  } finally { service.dispose() }
  writeFileSync(join(paths.stateDir, 'pwsh', 'foreign.reply'), 'not-a-launch')
  assert.equal(await requestPowerShellStartup(paths, prompt, 130), null)
  assert.deepEqual(readdirSync(join(paths.stateDir, 'pwsh')), ['foreign.reply'])
})
