import type { PanePreviewRow, RecoveryStage, StagePlan } from './types'

/** A plan describes a selection only. Every dispatch still goes through normal confirmation and recovery. */
export function planStages(snapshotId: string, stages: RecoveryStage[], rows: PanePreviewRow[]): StagePlan {
  if (!snapshotId || !Array.isArray(stages) || !stages.length || stages.length > 5) {
    throw new Error('Choose between one and five stages for this snapshot.')
  }
  const ids = new Set<string>()
  const keys = new Set<string>()
  const targets = new Set<string>()
  const byKey = new Map(rows.map(r => [r.key, r]))
  const selected: PanePreviewRow[] = []
  for (const stage of stages) {
    if (!stage.id?.trim() || ids.has(stage.id) || !Array.isArray(stage.paneKeys) || !stage.paneKeys.length ||
        (stage.mode !== 'rehydrate' && stage.mode !== 'restore')) throw new Error('Invalid or empty recovery stage.')
    ids.add(stage.id)
    for (const key of stage.paneKeys) {
      if (keys.has(key)) throw new Error('Select each pane only once across all stages.')
      keys.add(key)
      const row = byKey.get(key)
      const missing = row?.decision === 'pane_missing' || (row?.decision === 'manual_only' && !row.targetHandle)
      if (!row?.command || !['will_resume_agent', 'will_relaunch', 'manual_only', 'pane_missing'].includes(row.decision) ||
          missing !== (stage.mode === 'restore') || missing === Boolean(row.targetHandle) ||
          row.destinationUnavailable || (row.locationState && !['same', 'branch_changed'].includes(row.locationState))) {
        throw new Error('A stage target changed or is no longer eligible. Review the latest recovery decisions.')
      }
      for (const target of [row.targetHandle && 'handle:' + row.targetHandle, row.targetPtyId && 'pty:' + row.targetPtyId]) {
        if (!target) continue
        if (targets.has(target)) throw new Error('A terminal can be selected only once.')
        targets.add(target)
      }
      selected.push(row)
    }
  }
  return { snapshotId, stages: stages.map(s => ({ id: s.id, mode: s.mode, paneKeys: [...s.paneKeys] })), rows: selected }
}
