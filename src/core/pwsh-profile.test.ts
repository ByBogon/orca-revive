import { test, assert } from 'orca/testing'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolateTestHome } from '../../tests/isolated-home'
import { generateHookBlock, inspectHookFile } from './hooks'
import { rcPathForShell, resolvePaths } from './paths'
import { loadPaneHookRecords } from './storage'
import { handleHookEvent } from './engine'

isolateTestHome()

test('a PowerShell profile preserves user code and CRLFs on install, update and removal', async () => {
  const { editPowerShellProfile } = await import('./pwsh-profile')
  const cli = join(process.env.HOME!, "user's dir", 'orca-revive.mjs')
  const block = generateHookBlock('pwsh', cli)
  const original = '\uFEFF# 설정\r\nfunction global:prompt { "hello" }\r\n'
  const installed = editPowerShellProfile(original, block)
  assert.ok(installed.startsWith(original))
  assert.ok(!installed.replaceAll('\r\n', '').includes('\n'))
  assert.equal(editPowerShellProfile(installed, block), installed)
  assert.equal(editPowerShellProfile(installed, null), original)
  const changed = editPowerShellProfile(installed, generateHookBlock('pwsh', cli + '-new'))
  assert.ok(changed !== installed)
  assert.equal(editPowerShellProfile(changed, null), original)
  assert.equal(editPowerShellProfile('', null), '')
  for (const bad of ['# >>> orca-revive >>>\n', '# SIG # Begin signature block', installed + installed, 'a\u0000b']) {
    assert.throws(() => editPowerShellProfile(bad, block))
  }
  const profile = join(process.env.HOME!, 'redirected', 'profile.ps1')
  assert.equal(rcPathForShell('pwsh', { ORCA_REVIVE_PWSH_PROFILE: profile }, process.env.HOME), profile)
})

test('Setup flags a stale PowerShell profile after the plugin folder changes', () => {
  const home = process.env.HOME!
  const env = { ORCA_REVIVE_PWSH_PROFILE: join(home, 'test-profile.ps1') }
  const cli = join(home, 'bin', 'orca-revive.mjs')
  writeFileSync(env.ORCA_REVIVE_PWSH_PROFILE, generateHookBlock('pwsh', cli).replaceAll('\n', '\r\n'))
  assert.equal(inspectHookFile('pwsh', env, home, cli).state, 'installed')
  assert.equal(inspectHookFile('pwsh', env, home, cli + '-new').state, 'update_needed')
})

test('PowerShell start records preserve literal argv but discard raw agent prompts, including Windows shims', () => {
  const paths = resolvePaths()
  const params = { paths, phase: 'start' as const, handle: 't', cwd: process.env.HOME!, worktreeId: 'w', shell: 'pwsh' as const }
  const argv = ['npm', 'run', 'dev', '--', 'C:\\작업 폴더\\local', "can't"]
  handleHookEvent({ ...params, argv })
  assert.deepEqual(loadPaneHookRecords(paths).get('t')?.argv, argv)
  for (const exe of ['codex.exe','CODEX.PS1','codex.cmd']) {
    handleHookEvent({ ...params, argv: [exe, 'resume', 'session-123', 'private prompt'] })
    const record = loadPaneHookRecords(paths).get('t')!
    assert.equal(record.sessionId, 'session-123')
    assert.equal(record.agent, 'codex')
    assert.ok(!JSON.stringify(record).includes('private prompt'))
  }
  handleHookEvent({ ...params, argv: ['npx.cmd', 'codex.ps1', 'resume', 'Claude', 'private prompt'] })
  assert.equal(loadPaneHookRecords(paths).get('t')?.sessionId, 'Claude')
})
