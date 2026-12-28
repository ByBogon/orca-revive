import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { checkLocation, inspectDirectory } from './location'
import { resolvePaths } from './paths'

isolateTestHome()

test('local identity, folder, missing directory and branch evidence stay distinct', () => {
  const saved = { worktreeId: 'w', name: 'w', hostId: 'local', worktreePath: '/app', branch: 'main', panes: [] }
  const pane = { ...saved, handle: 'h', paneIndex: 0, cwd: '/app', isIdleShell: false, capturedAt: '' }
  const live = { id: 'w', name: 'w', path: '/app', hostId: 'local', branch: 'main', kind: 'worktree' as const, terminalCount: 1 }
  assert.equal(checkLocation(saved, live, pane, 'present'), 'same')
  assert.equal(checkLocation(saved, { ...live, branch: 'feature' }, pane, 'present'), 'branch_changed')
  assert.equal(checkLocation(saved, { ...live, path: '/other' }, pane, 'present'), 'path_changed')
  assert.equal(checkLocation(saved, { ...live, hostId: 'ssh:h' }, pane, 'unknown'), 'host_changed')
  assert.equal(checkLocation(saved, { ...live, hostId: null }, pane, 'present'), 'unknown')
  assert.equal(checkLocation({ ...saved, hostId: undefined }, live, pane, 'present'), 'unknown')
  assert.equal(checkLocation(saved, undefined, pane, 'present'), 'unknown')
  assert.equal(checkLocation(saved, live, pane, 'missing'), 'missing')
  assert.equal(checkLocation(saved, live, pane, 'unknown'), 'unknown')
  assert.equal(checkLocation({ ...saved, branch: null }, { ...live, branch: null, kind: 'folder' }, pane, 'present'), 'same')
  assert.equal(inspectDirectory(resolvePaths().configFile), 'missing')
})
