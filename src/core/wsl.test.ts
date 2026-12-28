import { test, assert } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { DEFAULT_CONFIG } from './toml'
import { powerShellCommand, powerShellLaunch } from './pwsh'
import type { SavedPaneRecord, WslContext } from './types'

isolateTestHome()

const guest: WslContext = {
  distro: 'Ubuntu-24.04', uid: '1000', shell: 'bash', installId: 'a'.repeat(32), boot: 'b'.repeat(32)
}

test('WSL maps only local drives and the selected distro, preserving Linux case', async () => {
  const { guestPath, windowsPath, validDistro, validWsl } = await import('./wsl')
  const distro = guest.distro
  assert.ok(validWsl(guest))
  for (const name of ['', '..', 'Ubuntu/etc', '--help', 'a:b', 'a b', 'Distro\n', '\\\\server']) assert.ok(!validDistro(name))
  assert.equal(guestPath('D:\\Work\\폴더', distro), '/mnt/d/Work/폴더')
  assert.equal(guestPath('\\\\wsl.localhost\\ubuntu-24.04\\projects\\Foo', distro), '/projects/Foo')
  assert.equal(guestPath('\\\\wsl$\\Ubuntu-24.04\\projects\\Foo', distro), '/projects/Foo')
  assert.equal(guestPath('/projects/Foo', distro), '/projects/Foo')
  assert.equal(windowsPath('/mnt/d/Work/폴더', distro), 'D:\\Work\\폴더')
  assert.equal(windowsPath('/projects/Foo', distro), '\\\\wsl.localhost\\Ubuntu-24.04\\projects\\Foo')
  for (const bad of ['//server/x', '\\\\wsl$\\Debian\\home', '\\\\other\\path', '/projects/../x', '/mnt/c/a\nb', 'rel', 'C:foo']) {
    assert.equal(guestPath(bad, distro), null)
  }
})

test('WSL identities come from the local Orca deployment record, never a label or SSH target', async () => {
  const { wslEnvironments, isWslTerminal } = await import('./wsl')
  const records = [{ id: 'local id', name: 'work', orcadDeployment: { kind: 'wsl', distro: 'Ubuntu-24.04' } },
    { id: 'cloud', name: 'Ubuntu-24.04', orcadDeployment: { kind: 'ssh' } }]
  const map = wslEnvironments(records)
  assert.equal(map.get('runtime:local%20id'), 'Ubuntu-24.04')
  assert.equal(map.has('runtime:cloud'), false)
  assert.equal(wslEnvironments([...records, records[0]]).size, 0)
  const live = { executionHostId: 'local', worktreePath: 'C:\\work' }
  assert.ok(isWslTerminal(live, guest))
  assert.ok(!isWslTerminal({ ...live, worktreePath: '\\\\wsl$\\Debian\\home' }, guest))
  assert.ok(!isWslTerminal({ ...live, executionHostId: 'ssh:test' }, guest))
  const managed = { executionHostId: 'runtime:host', wslDistro: 'Ubuntu-24.04', worktreePath: '/project' }
  assert.ok(isWslTerminal(managed, guest))
  assert.ok(!isWslTerminal({ ...managed, wslDistro: 'Debian' }, guest))
  assert.ok(!isWslTerminal({ ...managed, wslDistro: undefined }, guest))
})

test('WSL restores only literal arguments and exact agent selectors in a guest shell', async () => {
  const { wslArgv, wslLaunch } = await import('./wsl')
  const argv = ['npm', 'run', 'dev', '--', '한 글', "can't", '']
  assert.deepEqual(wslArgv(`npm run dev -- '한 글' "can't" ''`), argv)
  for (const bad of [' echo secret', 'npm && echo hi', 'echo $(id)', 'node x > y', 'echo "$HOME"', "node 'a", 'a|b',
    'foo;bar', 'cmd.exe /c dir', 'wsl.exe', 'bash -c x', 'a\nb', 'foo &', 'echo *', 'X=x npm run dev',
    'exit 0', 'logout', 'return 1', 'history', 'cd project']) {
    assert.equal(wslArgv(bad), null)
  }
  const pane: SavedPaneRecord = { handle: 'a', capturedAt: 'now', paneIndex: 0, worktreeId: 'w', worktreePath: 'C:\\work',
    cwd: '/mnt/c/work', wsl: guest, isIdleShell: false, argv, executable: 'npm', command: powerShellCommand(argv) }
  assert.deepEqual(wslLaunch(pane, DEFAULT_CONFIG), { cwd: pane.cwd, argv })
  assert.equal(powerShellLaunch(pane, DEFAULT_CONFIG), null)
  assert.equal(wslLaunch({ ...pane, command: 'npm; other' }, DEFAULT_CONFIG), null)
  assert.equal(wslLaunch({ ...pane, wsl: undefined }, DEFAULT_CONFIG), null)
  const raw = ['codex', 'private-text']
  assert.equal(wslLaunch({ ...pane, command: raw.join(' '), argv: raw, executable: 'codex' }, DEFAULT_CONFIG), null)
  const agent = { agent: 'codex', source: 'hook' as const, sessionId: 'thread-123' }
  assert.deepEqual(wslLaunch({ ...pane, agent }, DEFAULT_CONFIG), { cwd: pane.cwd, argv: ['codex','resume','thread-123'] })
})
