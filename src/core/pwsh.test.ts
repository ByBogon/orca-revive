import { test, assert } from 'orca/testing'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isolateTestHome } from '../../tests/isolated-home'
import { DEFAULT_CONFIG } from './toml'

isolateTestHome()

test('startup rebuilds argument arrays, refuses raw agent text and preserves literal Windows paths', async () => {
  const { powerShellLaunch, powerShellCommand } = await import('./pwsh')
  const cwd = process.env.HOME!
  const argv = ['npm', 'run', 'dev', '--', 'C:\\my app\\경로', "can't"]
  const pane = { handle: 'a', worktreeId: 'w', worktreePath: cwd, cwd, paneIndex: 0, capturedAt: 'now',
    isIdleShell: false, executable: 'npm', command: powerShellCommand(argv), argv }
  assert.deepEqual(powerShellLaunch(pane, DEFAULT_CONFIG), { cwd, argv })
  for (const bad of [
    { command: 'npm run dev; other' }, { argv: ['npm', 'other'] }, { cwd: 'relative' }, { cwd: '\\\\server\\share' },
    { argv: undefined }, { executable: 'node' }, { autoRestoreBlocked: true }
  ]) assert.equal(powerShellLaunch({ ...pane, ...bad }, DEFAULT_CONFIG), null)
  for (const executable of ['codex.exe', 'CLAUDE.CMD', 'codex.ps1', 'pwsh', 'cmd.exe', 'wsl.exe', 'powershell.exe']) {
    const words = [executable, 'some-text']
    assert.equal(powerShellLaunch({ ...pane, executable, command: words.join(' '), argv: words }, DEFAULT_CONFIG), null)
  }
  const agent = { agent: 'codex', sessionId: 'thread-123', source: 'orca-live' as const }
  assert.deepEqual(powerShellLaunch({ ...pane, agent }, DEFAULT_CONFIG), { cwd, argv: ['codex','resume','thread-123'] })
  assert.equal(powerShellLaunch({ ...pane, agent: { ...agent, sessionId: 'thread;echo' } }, DEFAULT_CONFIG), null)
})

test('PowerShell input is a selected single program with literal arguments, never a command chain', async () => {
  const { powerShellInput } = await import('./pwsh')
  const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
  const cwd = process.env.HOME!
  const pane = { handle: 'a', worktreeId: 'w', worktreePath: cwd, cwd, paneIndex: 0, capturedAt: 'now',
    isIdleShell: false, executable: 'npm', command: 'npm run "a b" "can\'t" ""', argv: ['npm','run','a b',"can't",''] }
  assert.equal(powerShellInput(pane, config, cwd), "& 'npm' 'run' 'a b' 'can''t' ''")
  assert.throws(() => powerShellInput(pane, { ...DEFAULT_CONFIG, allowed_programs: ['*'] }, cwd), /restore_commands/)
  for (const override of [{ cwd: '/' }, { command: 'npm run one && npm run two' }, { argv: ['sh', '-c', 'anything'] },
    { autoRestoreBlocked: true }, { argv: ['npm', 'one\ntwo'] }]) {
    assert.throws(() => powerShellInput({ ...pane, ...override }, config, cwd))
  }
  assert.throws(() => powerShellInput(pane, DEFAULT_CONFIG, cwd))
})

test('PowerShell input accepts alternate folder spellings only for the same directory', async () => {
  const { powerShellInput } = await import('./pwsh')
  const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
  const root = process.env.HOME!
  const cwd = join(root, '작업 폴더')
  mkdirSync(cwd)
  const pane = { handle: 'a', worktreeId: 'w', worktreePath: root, cwd, paneIndex: 0, capturedAt: 'now',
    isIdleShell: false, executable: 'npm', command: 'npm run build', argv: ['npm', 'run', 'build'] }
  const alternate = join(root, '작업 폴더'.normalize('NFD'))
  // This fixture contains just one folder. Some filesystems match both spellings.
  if (existsSync(alternate)) {
    assert.equal(powerShellInput(pane, config, alternate), "& 'npm' 'run' 'build'")
  } else {
    mkdirSync(alternate)
    assert.throws(() => powerShellInput(pane, config, alternate))
  }
  assert.throws(() => powerShellInput(pane, config, root))
  assert.throws(() => powerShellInput(pane, { ...config, exclude_roots: [cwd] }, cwd))
})
