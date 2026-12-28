import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'
import { planStages } from './stages'
import type { PanePreviewRow, RecoveryStage } from './types'

isolateTestHome()

const rows: PanePreviewRow[] = ['api', 'web'].map((handle, index) => ({
  handle, key: 'w::' + handle, program: 'npm', cwd: '/work', workspaceName: 'work', worktreeId: 'w',
  command: 'npm run ' + handle, decision: index ? 'pane_missing' : 'will_relaunch', reason: '',
  ...(!index ? { targetHandle: handle } : {})
}))
const stages: RecoveryStage[] = [
  { id: 'api', paneKeys: ['w::api'], mode: 'rehydrate' },
  { id: 'web', paneKeys: ['w::web'], mode: 'restore' }
]

test('one to five ordered stages separate existing panes and new tabs', () => {
  const plan = planStages('saved', stages, rows)
  assert.equal(plan.snapshotId, 'saved')
  assert.deepEqual(plan.stages, stages)
  assert.deepEqual(plan.rows.map(row => row.key), ['w::api', 'w::web'])
  assert.throws(() => planStages('saved', [stages[0], { ...stages[0], id: 'another' }], rows), /once/)
  assert.throws(() => planStages('saved', Array(6).fill(stages[0]), rows), /five/)
  assert.throws(() => planStages('saved', [{ ...stages[0], paneKeys: [] }], rows))
  assert.throws(() => planStages('saved', [{ ...stages[0], mode: 'restore' }], rows), /changed/)
  assert.throws(() => planStages('saved', stages, [{ ...rows[0], decision: 'pane_busy' }, rows[1]]), /changed/)
  assert.throws(() => planStages('saved', stages, [rows[0]]))
  assert.throws(() => planStages('saved', stages, [rows[0], { ...rows[1], targetHandle: 'new' }]))
  assert.throws(() => planStages('saved', [{ ...stages[0], mode: 'recreate' as 'restore' }], rows))
})
