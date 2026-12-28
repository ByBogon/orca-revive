import { test, assert } from 'orca/testing'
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
