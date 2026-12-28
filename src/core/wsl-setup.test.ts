import { assert, test } from 'orca/testing'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolateTestHome } from '../../tests/isolated-home'
import { resolvePaths } from './paths'
import { wslScope } from './wsl'

isolateTestHome()

test('WSL discovery uses exact installed names, running list and version despite localized output', async () => {
  const { parseWslList } = await import('./wsl-setup')
  const names = 'Ubuntu-24.04\r\nOld\r\nDebian\r\nBad Name\r\n'
  const verbose = '\ufeff  이름      상태 버전\r\n* Ubuntu-24.04    중지됨     2\r\n  Old   실행 중   1\r\n  Debian  실행 중 2\r\n  Bad Name   Running 2'
  const parsed = parseWslList(names, verbose.split('').join('\0'), 'DEBIAN\nOld\n')
  assert.deepEqual(parsed, [
    { name: 'Ubuntu-24.04', running: false, isDefault: true },
    { name: 'Debian', running: true, isDefault: false }
  ])
  assert.deepEqual(parseWslList(names, 'Ubuntu-24.04 Running 2\nUbuntu-24.04 Running 2', 'Ubuntu-24.04'), [])
  assert.deepEqual(parseWslList('foo\n', 'foobar Running 2', 'foo'), [])
  assert.deepEqual(parseWslList('foo\nfoo bar\n', 'foo bar Running 2', 'foo bar'), [])
})

test('WSL Setup probes only the chosen live distribution and requires an explicit start for stopped guests', async () => {
  const { selectWslGuest } = await import('./wsl-setup')
  const distros = [{ name: 'Ubuntu', running: false, isDefault: true }, { name: 'Debian', running: true, isDefault: false }]
  assert.equal(selectWslGuest(distros, {}).name, 'Debian')
  assert.equal(selectWslGuest(distros, { distro: 'Ubuntu' }).probe, false)
  assert.equal(selectWslGuest(distros, { distro: 'Ubuntu', start: true }).probe, true)
  assert.equal(selectWslGuest(distros.slice(0, 1), {}).probe, false)
  assert.throws(() => selectWslGuest(distros, { start: true }))
  for (const distro of ['--help', 'Alpine', 'ubuntu', 'Ubuntu\n', 'Ubuntu; echo hi']) {
    assert.throws(() => selectWslGuest(distros, { distro, start: true }))
  }
})

test('WSL inspection reports interop, node and tty problems without exposing profile contents', async () => {
  const { parseGuestReport } = await import('./wsl-setup')
  const paths = resolvePaths()
  const hash = 'b'.repeat(64)
  const data = (state: string) => ['Ubuntu', '1000', 'bash', state, '/mnt/c/node.exe', '/mnt/c/Re vive/helper',
    'bash', '1', '/tmp/test/.bashrc', 'missing', hash, '', '',
    'zsh', '1', '/tmp/test/.zshrc', 'blocked', '', '', '',
    'fish', '0', '/tmp/test/.config/fish/config.fish', 'missing', hash, '', '', ''].join('\0')
  for (const state of ['ready', 'interop', 'missing_node', 'old_node', 'no_stty']) {
    const result = parseGuestReport(paths, 'Ubuntu', data(state))
    assert.equal(result.connection, state)
    assert.equal(result.loginShell, 'bash')
    assert.deepEqual(result.shells.map(p => [p.shell, p.state]), [['bash', 'missing'], ['zsh', 'blocked']])
    assert.equal(result.shells[1].revision, '')
    assert.ok(!JSON.stringify(result).includes(hash))
  }
  assert.throws(() => parseGuestReport(paths, 'Other', data('ready')))
  assert.throws(() => parseGuestReport(paths, 'Ubuntu', data('__proto__')))
  assert.throws(() => parseGuestReport(paths, 'Ubuntu', data('ready') + 'extra'))
  assert.throws(() => parseGuestReport(paths, 'Ubuntu', data('ready').replace('1000', 'name')))
})

test('WSL Setup never accepts a caller-supplied path or an unreviewed or stale profile revision', async () => {
  const { assertWslChange } = await import('./wsl-setup')
  const revision = 'a'.repeat(64)
  const profile = { shell: 'bash' as const, available: true, state: 'missing' as const, rcPath: '/tmp/work/.bashrc', revision }
  const request = { shell: 'bash', action: 'install', distro: 'Ubuntu', revision }
  assertWslChange(request, profile)
  for (const bad of [{ shell: 'zsh' }, { shell: 'pwsh' }, { action: 'uninstall' }, { revision: undefined },
    { revision: 'b'.repeat(64) }, { action: 'exec' }, { rcPath: '/some/other' }, { distro: '--help' }]) {
    assert.throws(() => assertWslChange({ ...request, ...bad }, profile))
  }
  assert.throws(() => assertWslChange(request, { ...profile, state: 'blocked' }))
  assert.throws(() => assertWslChange(request, { ...profile, available: false }))
  assertWslChange({ ...request, action: 'uninstall' }, { ...profile, state: 'installed', available: false })
})

test('WSL diagnostics store bounded codes per installation and never raw commands, paths or distro names', async () => {
  const { recordWslOutcome, lastWslOutcome } = await import('./wsl-outcome')
  const guest = { distro: 'TestLinux', uid: '1207', shell: 'bash' as const, installId: 'f'.repeat(32), boot: 'e'.repeat(32) }
  const paths = resolvePaths()
  assert.equal(lastWslOutcome(paths), undefined)
  recordWslOutcome(paths, guest, 'wrong_pane')
  const scope = wslScope(guest)
  assert.equal(lastWslOutcome(paths, scope)?.code, 'wrong_pane')
  assert.equal(lastWslOutcome(paths, wslScope({ ...guest, shell: 'fish' })), undefined)
  recordWslOutcome(paths, guest, 'typing')
  assert.equal(lastWslOutcome(paths)?.code, 'typing')
  const dir = join(paths.stateDir, 'wsl')
  assert.equal(readdirSync(dir).length, 1)
  const file = join(dir, readdirSync(dir)[0])
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(saved).sort(), ['at', 'code'])
  assert.ok(!file.includes(guest.distro))
  writeFileSync(file, JSON.stringify({ at: saved.at, code: 'private data' }), 'utf8')
  assert.equal(lastWslOutcome(paths, scope), undefined)
  for (let i = 0; i < 35; i++) recordWslOutcome(paths, { ...guest, uid: String(i) }, 'disabled')
  assert.equal(readdirSync(dir).length, 32)
  assert.equal(lastWslOutcome(paths)?.code, 'disabled')
})
