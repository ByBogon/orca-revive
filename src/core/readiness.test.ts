import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { assessReadiness, type ReadinessFacts } from './readiness'
import { DEFAULT_CONFIG } from './toml'
import type { ReviveSnapshot, SavedPaneRecord } from './types'

isolateTestHome()

const cfg = { ...DEFAULT_CONFIG, auto_restore: true, restore_commands: true, agent_restore_mode: 'orca' as const, allowed_programs: ['npm', 'codex'] }
const panes: SavedPaneRecord[] = ['api', 'web', 'review', 'chat', 'gone', 'idle'].map((handle, paneIndex) => ({
  handle, paneIndex, worktreeId: 'w', worktreePath: '/work', cwd: '/work', capturedAt: '', isIdleShell: handle === 'idle',
  executable: 'npm', command: 'npm run ' + handle, argv: ['npm', 'run', handle]
}))
panes[3].agent = { agent: 'codex', sessionId: 'codex-redacted-0001', source: 'orca-live' }
const snapshot: ReviveSnapshot = {
  schemaVersion: 1, id: 'one', createdAt: '', createdAtMs: 1, runtimeId: 'boot', trigger: 'manual',
  summary: { commandPaneCount: 5, workspaceCount: 1, paneCount: 6, agentPaneCount: 1 },
  workspaces: [{ hostId: 'local', worktreeId: 'w', worktreePath: '/work', branch: 'main', name: 'work', panes }]
}
const facts: ReadinessFacts = {
  scope: 'latest', supported: true,
  destinations: new Map(panes.map(p => ['w::' + p.handle, {
    location: p.handle === 'gone' ? 'missing' : p.handle === 'review' ? 'branch_changed' : 'same', available: true
  }]))
}

test('disabled CLI replay blocks startup independently of exact agent recovery and the allowlist', () => {
  const legacy = { ...DEFAULT_CONFIG, auto_restore: true, allowed_programs: ['npm', 'codex'] }
  const report = assessReadiness(snapshot, legacy, facts)
  assert.equal(report.rows[0].reasonCode, 'commands_disabled')
  assert.equal(report.rows[0].state, 'blocked')
  assert.equal(report.rows[3].state, 'candidate')
  assert.equal(assessReadiness(snapshot, { ...legacy, restore_commands: true, allowed_programs: ['codex'] }, facts)
    .rows[0].reasonCode, 'not_allowed')
  assert.equal(assessReadiness(snapshot, { ...legacy, restore_commands: true, auto_restore: false }, facts)
    .rows[0].reasonCode, 'auto_off')
})

test('next-start projection uses only restart facts, never live process state or raw commands', () => {
  const report = assessReadiness(snapshot, cfg, facts)
  assert.deepEqual(report.counts, { candidate: 2, manual: 1, managed: 1, blocked: 1 })
  assert.deepEqual(report.rows.map(r => r.state), ['candidate', 'candidate', 'manual', 'managed', 'blocked'])
  assert.deepEqual(Object.keys(report.rows[0]).sort(), ['key', 'nextAction', 'reasonCode', 'state'])
  assert.equal(JSON.stringify(report).includes('npm run'), false)
  assert.equal(JSON.stringify(report).includes('codex-redacted'), false)
  assert.equal(assessReadiness(snapshot, { ...cfg, auto_restore: false }, facts).counts.candidate, 0)
  assert.equal(assessReadiness(snapshot, { ...cfg, resume_agents: false }, facts).rows[3].state, 'blocked')
  assert.equal(assessReadiness(snapshot, cfg, { ...facts, pending: true }).counts.blocked, 4)
  assert.equal(assessReadiness(snapshot, cfg, { ...facts, supported: false }).counts.candidate, 0)
  assert.equal(assessReadiness(snapshot, cfg, { ...facts, scope: 'selected' }).counts.candidate, 0)
})

test('acknowledged and repeated launch identities are never counted twice', () => {
  const workspaces = [{ ...snapshot.workspaces[0], panes: [panes[0], { ...panes[0], handle: 'web' }] }]
  const sample = { ...snapshot, workspaces }
  const ready = assessReadiness(sample, cfg, facts)
  assert.equal(ready.counts.candidate, 1)
  assert.equal(ready.rows[1].reasonCode, 'duplicate')
  const locked = assessReadiness(sample, cfg, { ...facts, acknowledged: new Set(['w::web']) })
  assert.equal(locked.counts.candidate, 0)
  assert.equal(locked.rows[0].state, 'manual')
})

test('PowerShell readiness only counts launchable programs with an identified startup pane', () => {
  const saved = { ...panes[0], worktreePath: process.env.HOME!, cwd: process.env.HOME!, tabId: 'tab', leafId: 'leaf' }
  const check = (pane: SavedPaneRecord) => assessReadiness({
    ...snapshot, workspaces: [{ ...snapshot.workspaces[0], panes: [pane] }]
  }, cfg, { ...facts, powerShellStartup: true }).rows[0]
  assert.equal(check(saved).state, 'candidate')
  assert.ok(check(saved).nextAction.includes('PowerShell 7'))
  assert.equal(check({ ...saved, tabId: undefined }).state, 'blocked')
  assert.equal(check({ ...saved, command: 'npm run api; exit' }).state, 'blocked')
})
