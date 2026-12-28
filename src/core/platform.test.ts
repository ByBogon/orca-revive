import { test, assert } from 'orca/testing'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isolateTestHome } from '../../tests/isolated-home'
import { installCliAndHooks } from './install-cli'
import { previewRestore } from './restore'
import { DEFAULT_CONFIG } from './toml'

isolateTestHome()

test('an unknown login shell never falls back to writing a Bash profile or linking the CLI', () => {
  const home = process.env.HOME!
  for (const SHELL of ['pwsh', 'cmd.exe', '/bin/other', '']) {
    assert.throws(() => installCliAndHooks({ repoRoot: home, env: { HOME: home, SHELL } }), /shell|support/i)
  }
  assert.equal(existsSync(join(home, '.bashrc')), false)
  assert.equal(existsSync(join(home, '.local')), false)
  assert.equal(existsSync(join(home, '.config')), false)
})

test('a remote destination never receives a local shell command', () => {
  const ws = { worktreeId: 'a', worktreePath: '/src', hostId: 'ssh-host' }
  const pane = { ...ws, handle: 'term', cwd: '/src', capturedAt: 'now', paneIndex: 0,
    isIdleShell: false, executable: 'npm', command: 'npm run start', argv: ['npm','run','start'] }
  const { rows } = previewRestore({
    mode: 'restore', config: { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] },
    snapshot: { schemaVersion: 1, id: 'a', createdAtMs: 1, createdAt: 'now', runtimeId: 'r', trigger: 'manual',
      workspaces: [{ ...ws, name: 'a', branch: null, panes: [pane] }],
      summary: { workspaceCount: 1, paneCount: 1, agentPaneCount: 0, commandPaneCount: 1 } },
    runtime: { runtimeId: 'r', terminals: [], visualLayouts: [], historySessions: [], observedAgents: [],
      workspaces: [{ id: 'a', path: '/src', hostId: 'ssh-host', branch: null, kind: 'folder', name: 'a', terminalCount: 0 }] }
  })
  assert.equal(rows[0].decision, 'not_allowed')
  assert.equal(rows[0].command, undefined)
})

test('Windows uses a local PowerShell 7 prompt hook, never direct terminal input or a guessed POSIX shell', async () => {
  const { platformSupport } = await import('./platform')
  for (const shell of ['pwsh', 'C:\\Program Files\\PowerShell\\7\\PWSH.EXE']) {
    const local = platformSupport('win32', shell, 'local')
    assert.equal(local.installHook, true)
    assert.equal(local.powerShellStartup, true)
    assert.equal(local.sendShellCommand, false)
    assert.equal(local.inspectProcesses, false)
  }
  for (const shell of ['bash', 'powershell.exe', 'cmd.exe', 'wsl.exe', '']) {
    const unsupported = platformSupport('win32', shell, 'local')
    assert.equal(unsupported.sendShellCommand, false)
    assert.equal(unsupported.installHook, false)
  }
  assert.equal(platformSupport('win32', 'pwsh', 'remote').installHook, false)
  assert.equal(platformSupport('win32', 'pwsh', 'unknown').installHook, false)
  assert.equal(platformSupport('darwin', 'pwsh', 'local').installHook, false)
  assert.equal(platformSupport('win32', 'pwsh', 'local').offlineSnapshots, true)
  assert.equal(platformSupport('linux', 'bash', 'remote').inspectProcesses, false)
  assert.equal(platformSupport('darwin', '/bin/zsh', 'unknown').sendShellCommand, false)
  assert.equal(platformSupport('linux', '/bin/fish', 'local').sendShellCommand, true)
})
