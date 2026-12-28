// Exercise the CLI on native paths without a running Orca instance or a shell.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const cli = resolve('bin/orca-revive.mjs')
const root = mkdtempSync(join(tmpdir(), 'revive snapshot '))
const state = join(root, 'state')
const worktreePath = join(root, '작업 폴더')
const env = {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  ZDOTDIR: root,
  XDG_CONFIG_HOME: join(root, 'config'),
  XDG_STATE_HOME: state,
  ORCA_REVIVE_CONFIG_DIR: join(root, 'config', 'revive'),
  ORCA_REVIVE_STATE_DIR: state,
  ORCA_USER_DATA_PATH: join(root, 'orca')
}

function run(...args) {
  return execFileSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8', timeout: 20000 })
}

function result(...args) {
  return JSON.parse(run('--orca-bin', join(root, 'no-orca'), '--json', ...args)).result
}

function snapshot(id, createdAtMs, task) {
  const createdAt = new Date(createdAtMs).toISOString()
  const pane = {
    worktreeId: 'work', worktreePath, cwd: worktreePath, handle: 'term_1', ptyId: 'pty-1', paneIndex: 0,
    isIdleShell: false, executable: 'npm', command: 'npm run ' + task, argv: ['npm', 'run', task], capturedAt: createdAt
  }
  writeFileSync(join(state, 'snapshots', id + '.json'), JSON.stringify({
    schemaVersion: 1, id, createdAt, createdAtMs, runtimeId: 'fixture', trigger: 'manual',
    workspaces: [{ worktreeId: 'work', worktreePath, name: 'work', branch: 'main', panes: [pane] }],
    summary: { workspaceCount: 1, paneCount: 1, commandPaneCount: 1, agentPaneCount: 0 }
  }))
}

try {
  assert.equal(run('--version').trim(), JSON.parse(readFileSync('orca-plugin.json', 'utf8')).version)
  assert.match(run('--help'), /orca-revive/)
  const { config } = result('status')
  assert.equal(config.auto_save, false)
  assert.equal(config.auto_restore, false)
  assert.deepEqual(config.allowed_programs, [])
  assert.equal(config.agent_restore_mode, 'fallback')

  mkdirSync(worktreePath)
  mkdirSync(env.ORCA_REVIVE_CONFIG_DIR, { recursive: true })
  writeFileSync(join(env.ORCA_REVIVE_CONFIG_DIR, 'config.toml'), 'allowed_programs = ["npm"]\n')
  mkdirSync(join(state, 'snapshots'), { recursive: true })
  snapshot('first', 1000, 'dev')
  snapshot('second', 2000, 'build')
  writeFileSync(join(state, 'latest.json'), JSON.stringify({ id: 'second' }))
  assert.deepEqual(result('list').snapshots.map(s => s.id), ['second', 'first'])
  assert.equal(result('diff', 'first', 'second').counts.changed, 1)
  assert.equal(result('pin', 'second').pinned, true)
  assert.equal(result('status').latest.pinned, true)
  assert.equal(result('delete', 'second', '--dry-run').pinned, true)
  assert.equal(result('unpin', 'second').pinned, false)
  const { rows } = result('preview', '--snapshot', 'second', '--pane', 'term_1')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].cwd, worktreePath)
  assert.equal(rows[0].decision, 'not_allowed')
  assert.match(rows[0].reason, /Orca unavailable/)
  assert.ok(!result('recovery', 'inspect').pending)
  console.log('Offline snapshot checks passed on', process.platform, process.version)
} finally {
  rmSync(root, { recursive: true, force: true })
}
