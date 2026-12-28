import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { buildSupportSummary } from './doctor'
import { localSupport } from './platform'
import type { RecoveryReport } from './types'

isolateTestHome()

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
