import { test, assert } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { resolvePaths } from './paths'

isolateTestHome()

test('WSL profiles are reversible, isolated by shell and preserve installation identity', async () => {
  const { editWslProfile, wslProfile } = await import('./wsl-hooks')
  const source = "# user's 설정\nalias ll='ls -l'"
  for (const shell of ['bash', 'fish', 'zsh'] as const) {
    const params = { distro: 'Ubuntu', shell, uid: '1000', node: '/mnt/c/Program Files/node.exe',
      helper: "/mnt/d/It's Revive/bin/orca-revive-wsl.bash", cli: "D:\\It's Revive\\bin\\orca-revive.mjs",
      paths: resolvePaths(), userData: 'D:\\Orca Data' }
    const block = wslProfile(params, source)
    const installed = editWslProfile(source, block)
    assert.ok(installed.startsWith(source + '\n'))
    assert.ok(installed.includes('ORCA_TERMINAL_HANDLE'))
    assert.ok(!installed.includes('eval '))
    assert.equal(wslProfile(params, installed), block)
    assert.equal(editWslProfile(installed, block), installed)
    assert.equal(editWslProfile(installed, null), source)
    assert.equal(editWslProfile(installed + '# line added later\n', null), source + '\n# line added later\n')
    const withNewline = editWslProfile(source + '\n', block)
    assert.equal(editWslProfile(withNewline + '# extra\n', null), source + '\n# extra\n')
    assert.equal(editWslProfile(editWslProfile('', block) + '# extra\n', null), '# extra\n')
    assert.equal(editWslProfile('', null), '')
    assert.throws(() => editWslProfile('# >>> orca-revive >>>\n# <<< orca-revive <<<', block))
    for (const bad of [installed + installed, installed.slice(0, -6), source + '\u0000', installed.replace('wsl-v1', 'wsl-v2'),
      installed + '# orca-revive-wsl-v1 ' + 'a'.repeat(32), installed.replace('wsl >>>\n', 'wsl >>> trailing text\n')]) {
      assert.throws(() => editWslProfile(bad, null))
    }
  }
})

test('WSL bridge validates the kernel, profile and terminal before accepting literal arguments', async () => {
  const { parseWslInput } = await import('./wsl-hook-event')
  const fields = ['Ubuntu','1000','bash','c'.repeat(32),'6.6.87-microsoft-standard-WSL2',
    'abcdef01-1234-1234-1234-abcdefff1234:42','term','','','','/projects/work','','','','','','','npm run dev','']
  const event = parseWslInput(fields.join('\0'), 'start')!
  assert.deepEqual(event.argv, ['npm','run','dev'])
  assert.equal(event.wsl.boot.length, 32)
  assert.equal(event.handle, 'term')
  for (const [i, value] of [[0,'--distro'], [1,'UID'], [2,'sh'], [3,'unknown'], [4,'Microsoft'], [5,''],
    [6,''], [10,'/projects/../etc'], [17,'echo hi;echo other']] as const) {
    const copy = [...fields]
    copy[i] = value
    assert.equal(parseWslInput(copy.join('\0'), 'start'), null)
  }
  assert.equal(parseWslInput(fields.join('\0'), 'prompt'), null)
  const withCode = (code: string, phase: string) => {
    const data = fields.slice(0, 17)
    data[11] = code
    return parseWslInput([...data, ''].join('\0'), phase)
  }
  assert.equal(withCode('typing', 'skip')?.reason, 'typing')
  assert.equal(withCode('executable', 'skip')?.reason, 'executable')
  assert.equal(withCode('0', 'finished')?.exitCode, 0)
  assert.equal(withCode('1', 'finished')?.exitCode, 1)
  for (const value of ['arbitrary input', '123', 'completed', 'denied', '__proto__', '']) {
    assert.equal(withCode(value, 'skip'), null)
  }
  assert.equal(withCode('typing', 'finished'), null)
  assert.equal(withCode('typing', 'prompt'), null)
  assert.equal(parseWslInput(fields.join('\0'), 'skip'), null)
})
