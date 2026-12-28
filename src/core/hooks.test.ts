import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  generateShellInit,
  HOOK_BLOCK_END,
  HOOK_BLOCK_START,
  inspectHookStatus,
  installHooks,
  uninstallHooks
} from './hooks'

test('generates zsh, bash, and fish init scripts with shutdown guards', () => {
  for (const shell of ['zsh', 'bash', 'fish'] as const) {
    const script = generateShellInit(shell, '/usr/local/bin/orca-revive')
    assert.match(script, /ORCA_TERMINAL_HANDLE/)
    assert.ok(script.includes('hook-rehydrate --shell ' + shell))
    assert.match(script, /hook-event/)
    assert.match(script, /129/)
    assert.match(script, /137/)
    assert.match(script, /143/)
  }
})

test('installs, reports, stays idempotent, and uninstalls hooks without clobbering user content', () => {
  const home = mkdtempSync(join(tmpdir(), 'orca-revive-hooks-'))
  try {
    const zshrc = join(home, '.zshrc')
    writeFileSync(zshrc, 'export FOO=bar\n', 'utf8')
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config') }

    const before = inspectHookStatus('/usr/local/bin/orca-revive', env, home)
    assert.equal(before.shells.find((s) => s.shell === 'zsh')?.state, 'missing')

    const dry = installHooks({ shells: ['zsh', 'fish'], binPath: '/usr/local/bin/orca-revive', env, homeDir: home, dryRun: true })
    assert.equal(dry[0].action, 'install')
    assert.equal(readFileSync(zshrc, 'utf8'), 'export FOO=bar\n')

    const first = installHooks({ shells: ['zsh', 'bash', 'fish'], binPath: '/usr/local/bin/orca-revive', env, homeDir: home })
    assert.equal(first.every((r) => r.action === 'install'), true)

    const second = installHooks({ shells: ['zsh', 'bash', 'fish'], binPath: '/usr/local/bin/orca-revive', env, homeDir: home })
    assert.equal(second.every((r) => r.action === 'unchanged'), true)

    const installed = inspectHookStatus('/usr/local/bin/orca-revive', env, home)
    assert.equal(installed.shells.every((s) => s.state === 'installed'), true)

    const content = readFileSync(zshrc, 'utf8')
    assert.match(content, /export FOO=bar/)
    assert.ok(content.includes(HOOK_BLOCK_START))
    assert.ok(content.includes(HOOK_BLOCK_END))

    const removed = uninstallHooks({ shells: ['zsh'], env, homeDir: home })
    assert.equal(removed[0].removed, true)
    const afterRemove = readFileSync(zshrc, 'utf8')
    assert.match(afterRemove, /export FOO=bar/)
    assert.equal(afterRemove.includes(HOOK_BLOCK_START), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
