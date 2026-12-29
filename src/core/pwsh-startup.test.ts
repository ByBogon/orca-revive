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

function fixture(change: Partial<SavedPaneRecord> = {}, cwd = process.env.HOME!, hostId = 'local') {
  const paths = resolvePaths()
  const pane = { worktreeId: 'w', worktreePath: cwd, handle: 'old', ptyId: 'old-pty', tabId: 'tab',
    leafId: 'leaf', paneIndex: 0, capturedAt: 'now', isIdleShell: false,
    executable: 'npm', command: 'npm run dev', argv: ['npm', 'run', 'dev'], cwd, ...change }
  const snapshot: ReviveSnapshot = { schemaVersion: 1, id: 'last', createdAtMs: 1, createdAt: 'now',
    trigger: 'manual', runtimeId: 'daemon-v1:previous', workspaces: [{ worktreeId: 'w', worktreePath: cwd,
      hostId, branch: 'main', name: 'project', panes: [pane] }],
    summary: { paneCount: 1, commandPaneCount: 1, agentPaneCount: pane.agent ? 1 : 0, workspaceCount: 1 } }
  saveSnapshot(paths, snapshot, 10)
  const config = { ...DEFAULT_CONFIG, auto_restore: true, restore_commands: true, allowed_programs: ['npm', 'codex'], settle_ms: 0 }
  const term = { handle: 'new', ptyId: 'new-pty', worktreeId: 'w', worktreePath: cwd, tabId: 'tab', leafId: 'leaf',
    connected: true, writable: true, executionHostId: hostId }
  const bootId = 'daemon-v1:current'
  const runtime: RuntimeStateSnapshot = { runtimeId: 'worker', daemonGenerationId: bootId, terminals: [term],
    workspaces: [{ id: 'w', name: 'project', path: cwd, branch: 'main', kind: 'worktree', hostId, terminalCount: 1 }],
    visualLayouts: [], observedAgents: [], historySessions: [] }
  const prompt = { handle: term.handle, worktreeId: 'w', paneKey: 'tab:leaf', ptyId: term.ptyId, bootId, cwd }
  return { paths, config, runtime, prompt, term, snapshot }
}

const wsl = { distro: 'Ubuntu', uid: '1000', installId: '7'.repeat(32), boot: 'a'.repeat(32), shell: 'zsh' as const }

for (const guest of [false, true]) {
  test((guest ? 'WSL2' : 'PowerShell') + ' refuses command startup without explicit consent before claiming a pane', async () => {
    const { prepareStartup, prepareWslStartup, claimStartup } = await import('./pwsh-startup')
    const { paths, prompt, runtime, config } = guest ? fixture({ wsl, cwd: '/mnt/c/dev' }, 'C:\\dev') : fixture()
    const plan = guest ? prepareWslStartup(paths, { ...prompt, wsl, cwd: '/mnt/c/dev' }, DEFAULT_CONFIG)[0]
      : prepareStartup(paths, prompt, DEFAULT_CONFIG)!
    const reasons: string[] = []
    const old = { ...DEFAULT_CONFIG, auto_restore: true, allowed_programs: ['*'] }
    assert.equal(claimStartup(paths, plan.request, old, runtime, code => reasons.push(code)), null)
    assert.deepEqual(reasons, ['commands_disabled'])
    assert.equal(Object.keys(loadJournal(paths).claims).length, 0)
    assert.equal(claimStartup(paths, plan.request, { ...config, restore_commands: true }, runtime), plan.proof)
  })
}

test('WSL prompt diagnostics distinguish local gates, worker declines and duplicate protection', async () => {
  const { listenForPowerShell, requestPowerShellStartup } = await import('./pwsh-handoff')
  const { paths, prompt, term, runtime, config } = fixture({ wsl, cwd: '/mnt/c/dev' }, 'C:\\dev')
  const input = { ...prompt, cwd: '/mnt/c/dev', wsl }
  const reasons: string[] = []
  const note = (code: string) => { reasons.push(code) }
  const ask = () => requestPowerShellStartup(paths, input, 3000, note)
  assert.equal(await requestPowerShellStartup(paths, { ...input, wsl: { ...wsl, uid: '999' } }, 100, note), null)
  assert.deepEqual(reasons, ['wrong_install'])
  assert.equal(await requestPowerShellStartup(paths, input, 100, note), null)
  assert.equal(reasons.pop(), 'expired')
  const service = listenForPowerShell(paths, { config: async () => config, read: async () => runtime })
  try {
    config.auto_restore = false
    assert.equal(await ask(), null)
    assert.equal(reasons.pop(), 'disabled')
    config.auto_restore = true
    config.allowed_programs = ['other']
    assert.equal(await ask(), null)
    assert.equal(reasons.pop(), 'denied')
    config.allowed_programs = ['npm']
    runtime.terminals = [{ ...term, writable: false }]
    assert.equal(await ask(), null)
    assert.equal(reasons.pop(), 'disconnected')
    runtime.terminals = [term]
    runtime.workspaces[0].branch = 'changed'
    assert.equal(await ask(), null)
    assert.equal(reasons.pop(), 'location')
    runtime.workspaces[0].branch = 'main'
    assert.deepEqual((await ask())?.argv, ['npm', 'run', 'dev'])
    assert.equal(await ask(), null)
    assert.equal(reasons.pop(), 'duplicate')
  } finally { service.dispose() }
})

test('WSL snapshots capture only their own verified shell and scrub agent prompt text', async () => {
  const { buildSnapshotFromInputs } = await import('./capture')
  const { handleHookEvent } = await import('./engine')
  const { loadPaneHookRecords } = await import('./storage')
  const { paths, term, config, runtime } = fixture({}, '/projects/dev', 'runtime:ws')
  const live = { ...term, wslDistro: 'Ubuntu', rawWorktreeId: 'raw' }
  runtime.terminals = [live]
  const event = { paths, wsl, handle: term.handle, runtimeId: runtime.daemonGenerationId,
    worktreeId: 'raw', cwd: '/projects/dev/sub', phase: 'start' as const }
  handleHookEvent({ ...event, argv: ['codex', 'resume', 'thread-123', 'private-text'] })
  const hookRecords = loadPaneHookRecords(paths)
  const hook = hookRecords.get(term.handle)
  assert.ok(!JSON.stringify(hook).includes('private-text'))
  assert.equal(hook?.sessionId, 'thread-123')
  for (const delta of [{ wslDistro: 'Debian' }, { rawWorktreeId: 'other' }, { writable: false }]) {
    assert.equal(currentPaneHook({ ...live, ...delta }, runtime, hookRecords), null)
  }
  const saved = buildSnapshotFromInputs({ trigger: 'manual', hookRecords, runtime, config })
  const pane = saved.workspaces[0].panes[0]
  assert.deepEqual(pane.wsl, wsl)
  assert.equal(pane.agent?.sessionId, 'thread-123')
  assert.equal(pane.cwd, event.cwd)
  assert.ok(!JSON.stringify(saved).includes('private-text'))
})

test('WSL handle-only prompts require one connected local workspace, stable leaf and matching shell installation', async () => {
  const { prepareWslStartup, claimStartup, prepareStartup } = await import('./pwsh-startup')
  const { paths, prompt, term, config, runtime, snapshot } = fixture({ wsl, cwd: '/mnt/c/dev' }, 'C:\\dev')
  const input = { ...prompt, paneKey: '', worktreeId: '', ptyId: undefined, cwd: '/projects/user', wsl }
  assert.equal(prepareStartup(paths, prompt, config), null)
  for (const delta of [{ uid: '1001' }, { distro: 'Debian' }, { installId: '8'.repeat(32) }, { shell: 'bash' as const }]) {
    assert.equal(prepareWslStartup(paths, { ...input, wsl: { ...wsl, ...delta } }, config).length, 0)
  }
  const [plan] = prepareWslStartup(paths, input, DEFAULT_CONFIG)
  assert.deepEqual(plan.launch, { cwd: '/mnt/c/dev', argv: ['npm', 'run', 'dev'] })
  assert.ok(!/Ubuntu|dev|npm|user|new/.test(JSON.stringify(plan.request)))
  for (const terms of [[term, term], [{ ...term, tabId: 'other' }], [{ ...term, leafId: 'other' }],
    [{ ...term, executionHostId: 'ssh' }], [{ ...term, connected: false }], [{ ...term, worktreePath: 'C:\\Dev' }]]) {
    assert.equal(claimStartup(paths, plan.request, config, { ...runtime, terminals: terms }), null)
  }
  for (const change of [{ auto_restore: false }, { allowed_programs: [] }, { allowed_programs: ['node'] }]) {
    assert.equal(claimStartup(paths, plan.request, { ...config, ...change }, runtime), null)
  }
  assert.equal(claimStartup(paths, plan.request, config, runtime), plan.proof)
  assert.equal(claimStartup(paths, plan.request, config, runtime), null)
  saveSnapshot(paths, { ...snapshot, runtimeId: input.bootId, id: 'current' }, 10)
  assert.equal(prepareWslStartup(paths, input, config).length, 0)
  const restarted = { ...input, wsl: { ...wsl, boot: 'b'.repeat(32) } }
  const [next] = prepareWslStartup(paths, restarted, config)
  assert.equal(claimStartup(paths, next.request, config, runtime), next.proof)
})

test('managed WSL hosts require a verified distro and all available guest identifiers', async () => {
  const { prepareWslStartup, claimStartup } = await import('./pwsh-startup')
  const { paths, prompt, term, config, runtime } = fixture({ wsl }, '/projects/dev', 'runtime:ws')
  const input = { ...prompt, worktreeId: 'raw', wsl }
  const [plan] = prepareWslStartup(paths, input, config)
  const verified = { ...term, wslDistro: 'Ubuntu', rawWorktreeId: 'raw' }
  for (const change of [{ wslDistro: undefined }, { wslDistro: 'Debian' }, { rawWorktreeId: 'other' }, { ptyId: 'old' }]) {
    assert.equal(claimStartup(paths, plan.request, config, { ...runtime, terminals: [{ ...verified, ...change }] }), null)
  }
  const live = { ...runtime, terminals: [verified] }
  assert.equal(claimStartup(paths, plan.request, config, { ...live, workspaces: [{ ...live.workspaces[0], branch: 'dev' }] }), null)
  const pending = beginMutation(paths, 'restore', 'daemon-v1:interrupted', [{ targetKey: 'w::old', worktreeId: 'w' }], 'last')
  assert.equal(claimStartup(paths, plan.request, config, live), null)
  acknowledgeRecovery(paths, pending.generation)
  assert.equal(claimStartup(paths, plan.request, config, live), null)
})

test('a WSL restart retires stale hooks from the same distro without ignoring a live Windows command', async () => {
  const { prepareWslStartup, claimStartup } = await import('./pwsh-startup')
  const { paths, prompt, term, config, runtime } = fixture({ wsl, cwd: '/mnt/c/dev' }, 'C:\\dev')
  const other = { ...term, leafId: 'side', handle: 'side', ptyId: 'side-pty' }
  runtime.terminals = [term, other]
  const input = { ...prompt, cwd: '/mnt/c/dev', wsl: { ...wsl, boot: 'e'.repeat(32) } }
  const [plan] = prepareWslStartup(paths, input, config)
  const record = { cwd: '/mnt/c/dev', state: 'running' as const, runtimeId: prompt.bootId, updatedAt: new Date().toISOString(),
    command: 'npm run dev', executable: 'npm', argv: ['npm', 'run', 'dev'], worktreeId: 'w', handle: other.handle }
  savePaneHookRecord(paths, { ...record, wsl: input.wsl })
  assert.equal(claimStartup(paths, plan.request, config, runtime), null)
  savePaneHookRecord(paths, { ...record, wsl })
  savePaneHookRecord(paths, { ...record, shell: 'pwsh', handle: term.handle, paneKey: 'tab:leaf', cwd: term.worktreePath })
  assert.equal(claimStartup(paths, plan.request, config, runtime), null)
  savePaneHookRecord(paths, { ...record, wsl, handle: term.handle })
  assert.equal(claimStartup(paths, plan.request, config, runtime), plan.proof)
})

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

test('PowerShell startup and hooks match raw ORCA_WORKTREE_ID against identity: snapshots', async () => {
  const { prepareStartup, claimStartup } = await import('./pwsh-startup')
  const cwd = process.env.HOME!
  const hostWsId = 'identity:wt2:local:win-1'
  const rawWsId = `repo::${cwd}`
  const { paths, config, prompt, term, runtime, snapshot } = fixture({ worktreeId: hostWsId }, cwd)
  const bridgedSnapshot: ReviveSnapshot = {
    ...snapshot,
    workspaces: [
      {
        ...snapshot.workspaces[0],
        worktreeId: hostWsId,
        rawWorktreeId: rawWsId,
        panes: [{ ...snapshot.workspaces[0].panes[0], worktreeId: hostWsId }]
      }
    ]
  }
  saveSnapshot(paths, bridgedSnapshot, 10)
  const bridgedTerm = { ...term, worktreeId: hostWsId, rawWorktreeId: rawWsId }
  const bridgedRuntime: RuntimeStateSnapshot = {
    ...runtime,
    workspaces: [{ ...runtime.workspaces[0], id: hostWsId, rawId: rawWsId }],
    terminals: [bridgedTerm]
  }
  const hook = {
    shell: 'pwsh' as const,
    handle: bridgedTerm.handle,
    worktreeId: rawWsId,
    paneKey: prompt.paneKey,
    runtimeId: prompt.bootId,
    state: 'idle' as const,
    cwd,
    updatedAt: new Date().toISOString()
  }
  assert.equal(currentPaneHook(bridgedTerm, bridgedRuntime, new Map([[bridgedTerm.handle, hook]])), hook)
  const plan = prepareStartup(paths, { ...prompt, worktreeId: rawWsId }, config)!
  assert.ok(plan)
  assert.equal(claimStartup(paths, plan.request, config, bridgedRuntime), plan.proof)
  assert.equal(claimStartup(paths, plan.request, config, bridgedRuntime), null)
})
