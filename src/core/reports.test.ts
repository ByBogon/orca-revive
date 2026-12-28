import { readFileSync, writeFileSync } from 'node:fs'
import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { resolvePaths } from './paths'
import { summarizeRecovery } from './reports'
import { acknowledgeRecovery, beginMutation, completeMutation, loadJournal, recordTargetProgress } from './storage'

isolateTestHome()

const secret = 'private-folder-and-command'
const targets = [0, 1, 2, 3, 4].map(i => ({ targetKey: secret + i, worktreeId: '/work/' + secret, command: secret }))
const boot = 'test-boot'

test('reports count verification separately from delivery and copy no target details', () => {
  const paths = resolvePaths()
  const pending = beginMutation(paths, 'restore', boot, targets)
  const [a, b, c, d] = pending.targets
  a.status = 'sent'
  a.verification = 'verified'
  b.status = 'created'
  c.status = 'failed'
  c.detail = secret
  d.status = 'skipped'
  const report = summarizeRecovery(pending, pending.startedAt, 'partial')
  assert.deepEqual(report, {
    generation: pending.generation, mode: 'restore', startedAt: pending.startedAt, finishedAt: pending.startedAt,
    outcome: 'partial', verified: 1, unverified: 1, failed: 1, skipped: 1, notAttempted: 1
  })
  assert.equal(JSON.stringify(report).includes(secret), false)
})

test('only the newest twenty attempts remain, partial and acknowledgement share one generation', () => {
  const paths = resolvePaths()
  const ids: string[] = []
  for (let i = 0; i < 21; i++) {
    const { generation } = beginMutation(paths, 'restore', boot, targets.slice(0, 1))
    ids.push(generation)
    recordTargetProgress(paths, generation, targets[0].targetKey, 'sent', secret)
    completeMutation(paths, generation, boot)
  }
  assert.deepEqual(loadJournal(paths).reports?.map(r => r.generation), ids.slice(1).reverse())
  const { generation } = beginMutation(paths, 'rehydrate', boot, targets.slice(0, 2))
  recordTargetProgress(paths, generation, targets[0].targetKey, 'failed', secret)
  completeMutation(paths, generation, boot)
  assert.equal(loadJournal(paths).reports?.[0].outcome, 'partial')
  const reports = acknowledgeRecovery(paths, generation).reports!
  assert.equal(reports.length, 20)
  assert.equal(reports.filter(r => r.generation === generation).length, 1)
  assert.equal(reports[0].outcome, 'acknowledged')
  assert.equal(reports[0].failed, 1)
  assert.equal(reports[0].notAttempted, 1)
  assert.equal(JSON.stringify(reports).includes(secret), false)
})

test('damaged optional history never hides a valid interruption or changes legacy files on read', () => {
  const paths = resolvePaths()
  const { generation } = beginMutation(paths, 'clone', boot, targets.slice(0, 1))
  const old = readFileSync(paths.journalFile, 'utf8')
  assert.equal(loadJournal(paths).reports, undefined)
  assert.equal(readFileSync(paths.journalFile, 'utf8'), old)
  const invalid = JSON.stringify({ ...JSON.parse(old), reports: [{ detail: secret, failed: -1 }] })
  writeFileSync(paths.journalFile, invalid)
  const journal = loadJournal(paths)
  assert.equal(journal.pending?.generation, generation)
  assert.ok(journal.reportsWarning)
  assert.equal(journal.reports, undefined)
  assert.equal(readFileSync(paths.journalFile, 'utf8'), invalid)
  assert.throws(() => beginMutation(paths, 'restore', boot, []))
  const report = acknowledgeRecovery(paths, generation).reports![0]
  assert.equal(report.notAttempted, 1)
  assert.equal(report.outcome, 'acknowledged')
})
