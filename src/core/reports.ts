import type { PendingRecovery, RecoveryJournal, RecoveryReport } from './types'

const LIMIT = 20
const counts = ['verified', 'unverified', 'failed', 'skipped', 'notAttempted'] as const
const keys = new Set<string>(['generation', 'mode', 'startedAt', 'finishedAt', 'outcome', ...counts])

export function summarizeRecovery(
  pending: PendingRecovery, finishedAt: string, outcome: RecoveryReport['outcome']
): RecoveryReport {
  const report: RecoveryReport = {
    generation: pending.generation, mode: pending.mode, startedAt: pending.startedAt, finishedAt, outcome,
    verified: 0, unverified: 0, failed: 0, skipped: 0, notAttempted: 0
  }
  for (const item of pending.targets) {
    if (item.status === 'planned') report.notAttempted++
    else if (item.status === 'skipped') report.skipped++
    else if (item.status === 'failed' || item.verification === 'failed') report.failed++
    else if (item.verification === 'verified') report.verified++
    else report.unverified++
  }
  return report
}

function instant(value: unknown) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function validReport(r: RecoveryReport): boolean {
  return Boolean(r && typeof r === 'object' && Object.keys(r).every(key => keys.has(key)) &&
    typeof r.generation === 'string' && /^gen-[0-9T-]+Z-[a-f0-9]{6}$/.test(r.generation) &&
    ['restore', 'rehydrate', 'recreate', 'clone', 'space-open', 'hook-rehydrate'].includes(r.mode) &&
    ['complete', 'partial', 'acknowledged'].includes(r.outcome) && instant(r.startedAt) && instant(r.finishedAt) &&
    counts.every(key => Number.isSafeInteger(r[key]) && r[key] >= 0))
}

export function readReports(value: unknown): Pick<RecoveryJournal, 'reports' | 'reportsWarning'> {
  if (value === undefined) return {}
  if (!Array.isArray(value) || value.length > LIMIT || !value.every(validReport) ||
      new Set(value.map(r => r.generation)).size !== value.length) {
    return { reportsWarning: 'Recovery history is unreadable. The pending operation is tracked separately.' }
  }
  return { reports: value }
}

export function recordReport(journal: RecoveryJournal, outcome: RecoveryReport['outcome']) {
  if (!journal.pending?.targets.length) return
  const report = summarizeRecovery(journal.pending, new Date().toISOString(), outcome)
  const others = (journal.reports ?? []).filter(r => r.generation !== report.generation)
  // A pre-existing journal can contain generation labels from an earlier release.
  if (validReport(report)) journal.reports = [report, ...others].slice(0, LIMIT)
  delete journal.reportsWarning
}
