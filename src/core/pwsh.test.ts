import { test, assert } from 'orca/testing'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isolateTestHome } from '../../tests/isolated-home'
import { DEFAULT_CONFIG } from './toml'

isolateTestHome()

test('PowerShell input is a selected single program with literal arguments, never a command chain', async () => {
  const { powerShellInput } = await import('./pwsh')
  const config = { ...DEFAULT_CONFIG, allowed_programs: ['npm'] }
  const cwd = process.env.HOME!
  const pane = { handle: 'a', worktreeId: 'w', worktreePath: cwd, cwd, paneIndex: 0, capturedAt: 'now',
    isIdleShell: false, executable: 'npm', command: 'npm run "a b" "can\'t" ""', argv: ['npm','run','a b',"can't",''] }
  assert.equal(powerShellInput(pane, config, cwd), "& 'npm' 'run' 'a b' 'can''t' ''")
  for (const override of [{ cwd: '/' }, { command: 'npm run one && npm run two' }, { argv: ['sh', '-c', 'anything'] },
    { autoRestoreBlocked: true }, { argv: ['npm', 'one\ntwo'] }]) {
    assert.throws(() => powerShellInput({ ...pane, ...override }, config, cwd))
  }
  assert.throws(() => powerShellInput(pane, DEFAULT_CONFIG, cwd))
})

test('PowerShell input accepts alternate folder spellings only for the same directory', async () => {
  const { powerShellInput } = await import('./pwsh')
  const config = { ...DEFAULT_CONFIG, allowed_programs: ['npm'] }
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
