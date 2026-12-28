// Exercise the CLI on native paths without a running Orca instance or a shell.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

if (!process.features?.typescript && !process.execArgv.includes('--experimental-strip-types')) {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit' })
  process.exit(result.status ?? 1)
}

const cli = resolve('bin/orca-revive.mjs')
const root = mkdtempSync(join(tmpdir(), 'revive snapshot '))
const state = join(root, 'state')
const worktreePath = join(root, '작업 폴더')
const env = {
  ...process.env,
  HOME: root,
  SHELL: process.platform === 'win32' ? 'pwsh' : '/bin/bash',
  USERPROFILE: root,
  APPDATA: join(root, 'AppData', 'Roaming'),
  ORCA_REVIVE_PWSH_PROFILE: join(root, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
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
    workspaces: [{ worktreeId: 'work', worktreePath, hostId: 'local', name: 'work', branch: 'main', panes: [pane] }],
    summary: { workspaceCount: 1, paneCount: 1, commandPaneCount: 1, agentPaneCount: 0 }
  }))
}

try {
  assert.equal(run('--version').trim(), JSON.parse(readFileSync('orca-plugin.json', 'utf8')).version)
  assert.match(run('--help'), /orca-revive/)
  const { config } = result('status')
  assert.equal(config.auto_save, false)
  assert.equal(config.auto_restore, false)
  assert.equal(config.restore_commands, false)
  const unsupported = spawnSync(process.execPath, [cli, 'install', '--yes'], {
    cwd: root, env: { ...env, SHELL: 'pwsh' }, encoding: 'utf8'
  })
  assert.notEqual(unsupported.status, 0)
  assert.equal(existsSync(join(root, '.bashrc')), false)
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
  const preview = () => result('preview', '--snapshot', 'second', '--pane', 'term_1')
  const disabled = preview().rows[0]
  assert.equal(disabled.decision, 'not_allowed')
  assert.equal(disabled.command, undefined)
  if (process.platform !== 'win32') assert.match(disabled.reason, /Restore CLI commands/)
  assert.deepEqual(result('status').config.allowed_programs, ['npm'])
  const inputArgs = [cli, 'pwsh-input', '--snapshot', 'second', '--pane', 'term_1']
  const blocked = spawnSync(process.execPath, inputArgs, { cwd: worktreePath, env, encoding: 'utf8', timeout: 20000 })
  assert.equal(blocked.status, 1)
  assert.equal(blocked.stdout, '')
  assert.match(blocked.stderr, /restore_commands/)
  writeFileSync(join(env.ORCA_REVIVE_CONFIG_DIR, 'config.toml'), 'restore_commands = true\nallowed_programs = ["npm"]\n')
  assert.equal(result('status').config.restore_commands, true)
  const { rows } = preview()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].cwd, worktreePath)
  assert.equal(rows[0].decision, 'not_allowed')
  const outside = spawnSync(process.execPath, inputArgs, { cwd: root, env, encoding: 'utf8', timeout: 20000 })
  assert.equal(outside.status, 1)
  assert.equal(outside.stdout, '')
  assert.match(outside.stderr, /original directory/)
  const inside = execFileSync(process.execPath, inputArgs, { cwd: worktreePath, env, encoding: 'utf8', timeout: 20000 })
  assert.equal(inside.trim(), "& 'npm' 'run' 'build'")
  if (process.platform === 'win32') {
    const { resolveOrcaBinary } = await import('../../src/core/paths.ts')
    const search = { HOME: root, PATH: root + ';' + worktreePath }
    writeFileSync(join(root, 'orca.cmd'), 'exit 1')
    assert.equal(resolveOrcaBinary(undefined, search), null)
    const exe = join(worktreePath, 'orca.exe')
    copyFileSync(process.execPath, exe)
    assert.equal(resolveOrcaBinary(undefined, search), exe)
    assert.match(rows[0].reason, /Windows/)
    const { support, shells } = result('status').install
    assert.equal(support.installHook, true)
    assert.equal(support.powerShellStartup, true)
    assert.equal(support.sendShellCommand, false)
    assert.deepEqual(shells.map(shell => shell.shell), ['pwsh'])
  } else {
    assert.match(rows[0].reason, /Orca unavailable/)
  }
  if (process.platform === 'win32' || process.env.REVIVE_TEST_PWSH) {
    const init = join(root, 'temporary profile.ps1')
    writeFileSync(init, run('init', 'pwsh'))
    const observed = execFileSync(process.env.REVIVE_TEST_PWSH || 'pwsh', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      '. $env:REVIVE_INIT', '. $env:REVIVE_INIT',
      "if (-not (Get-Command Set-ReviveInput)) { throw 'missing command' }",
      "& $env:REVIVE_NODE $env:REVIVE_CLI pwsh-input --snapshot second --pane term_1"
    ].join('; ')], { cwd: worktreePath, encoding: 'utf8', env: {
      ...env, REVIVE_NODE: process.execPath, REVIVE_INIT: init, REVIVE_CLI: cli, POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off'
    } })
    assert.equal(observed.trim(), "& 'npm' 'run' 'build'")
  }
  assert.ok(!result('recovery', 'inspect').pending)
  console.log('Offline snapshot checks passed on', process.platform, process.version)
} finally {
  rmSync(root, { recursive: true, force: true })
}
