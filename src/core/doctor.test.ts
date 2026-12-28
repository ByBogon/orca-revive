import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { buildSupportSummary } from './doctor'
import { localSupport } from './platform'
import type { RecoveryReport } from './types'

isolateTestHome()

test('Windows diagnostics distinguish stopped guests from startup skips and share only levels', async () => {
  const { wslDiagnostics } = await import('./doctor')
  const { resolvePaths } = await import('./paths')
  const { recordWslOutcome } = await import('./wsl-outcome')
  const paths = resolvePaths()
  const guest = { distro: 'PrivateDistro', uid: '1000', shell: 'zsh' as const, installId: '9'.repeat(32), boot: 'e'.repeat(32) }
  const stopped = [{ name: guest.distro, running: false, isDefault: true }]
  assert.equal(wslDiagnostics(paths, stopped)[0].level, 'warning')
  assert.equal(wslDiagnostics(paths, stopped).length, 1)
  recordWslOutcome(paths, guest, 'denied')
  const checks = wslDiagnostics(paths, [{ ...stopped[0], running: true }])
  assert.equal(checks[0].level, 'ok')
  assert.ok(checks[1].message.includes('Allowed programs'))
  assert.ok(!JSON.stringify(checks).includes(guest.distro))
  const share = buildSupportSummary({ checks, counts: { ok: 1, warning: 1, error: 0 } }, localSupport(), '1.2.3')
  assert.deepEqual(share.checks, [{ id: 'wsl', level: 'ok' }, { id: 'wsl-startup', level: 'warning' }])
  assert.equal(wslDiagnostics(paths, null)[0].level, 'warning')
  recordWslOutcome(paths, guest, 'completed')
  assert.equal(wslDiagnostics(paths, stopped)[1].level, 'ok')
})

test('only allowlisted scalar values leave the local diagnostic report', () => {
  const marker = 'EXAMPLE-SENSITIVE-TEXT'
  const attempt: RecoveryReport = { mode: 'rehydrate', generation: marker, startedAt: marker, finishedAt: marker,
    verified: 3, unverified: 1, skipped: 1, failed: 0, notAttempted: 1, outcome: 'complete' }
  const report = { counts: { ok: 0, warning: 1, error: 1 }, path: marker, checks: [
    { id: 'config', level: 'error' as const, message: marker, hint: marker, user: marker },
    { id: marker, level: 'warning' as const, message: marker }
  ] }
  const result = buildSupportSummary(report, { ...localSupport(), reason: marker }, '1.2.3', attempt)
  assert.equal(JSON.stringify(result).includes(marker), false)
  assert.deepEqual(Object.keys(result).sort(), ['checks', 'latest', 'nodeMajor', 'os', 'support', 'version'])
  assert.deepEqual(Object.keys(result.support).sort(), ['inspectProcesses', 'installHook', 'offlineSnapshots', 'sendShellCommand'])
  assert.deepEqual(result.checks, [{ id: 'config', level: 'error' }])
  assert.deepEqual(result.latest, { verified: 3, unverified: 1, skipped: 1, failed: 0, notAttempted: 1 })
  report.checks[0].id = marker
  assert.equal(result.checks[0].id, 'config')
})
