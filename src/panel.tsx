import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  KeyValue,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Table,
  Tabs,
  Text,
  type PanelContext,
  type TableColumn,
  type TableRow,
  type Tone
} from 'orca'
import type { DiagnosticReport, RecheckResult, RecoveryStage, MigrationReport, ReviveStatusResult, SnapshotComparison, WslChange, WslSetup } from './protocol'

const historyOpen = atom('historyOpen', false)
const activeTab = atom('activeTab', 'restore', { persist: 'plugin' })
const supportText = atom('supportText', '')
const diagnostics = atom<DiagnosticReport | null>('diagnostics', null)
const wslState = atom<WslSetup | null>('wslState', null)
const wslShell = atom('wslShell', '')
const wslLoading = atom('wslLoading', false)
const wslError = atom('wslError', '')
type Observation = { observedAt: string; result: RecheckResult }
const observations = atom<Record<string, Observation>>('observations', {})
const readinessFilter = atom('readinessFilter', '')
const statusAtom = atom<ReviveStatusResult | null>('status', null)
// An empty selection follows the newest snapshot. Only status.latest identifies the displayed plan.
const selectedSnapshotId = atom('selectedSnapshotId', '')
const compareFrom = atom('compareFrom', '')
const comparison = atom<SnapshotComparison | null>('comparison', null)
const selectedPanes = atom<string[] | null>('selectedPanes', null)
const statusRevision = atom('statusRevision', 0)
type RestoreAction = 'rehydrate' | 'restore'
type Pane = ReviveStatusResult['panes'][number]
const loadingAtom = atom<boolean>('loading', false)
const busyActionAtom = atom<string | null>('busyAction', null)
const noticeAtom = atom<{ tone: Tone; text: string } | null>('notice', null)
const errorAtom = atom<string | null>('error', null)
const confirmAction = atom<RestoreAction | null>('confirmAction', null)
const releaseConfirm = atom('releaseConfirm', '')
const snapshotDeleteConfirmAtom = atom<string | null>('snapshotDeleteConfirm', null)

// Spaces tab state
const newSpaceNameAtom = atom<string>('newSpaceName', '')
const spaceWorkspaceAtom = atom<string>('spaceWorkspace', '')
const spacePlan = atom<MigrationReport | null>('spacePlan', null)
const spaceDeleteConfirmAtom = atom<string | null>('spaceDeleteConfirm', null)

// Clone tab state
const cloneSourceAtom = atom<string>('cloneSource', '')
const cloneTargetModeAtom = atom<string>('cloneTargetMode', 'new')
const cloneTargetWsAtom = atom<string>('cloneTargetWs', '')
const cloneNewNameAtom = atom<string>('cloneNewName', '')
const clonePlanAtom = atom<MigrationReport | null>('clonePlan', null)

const PANE_COLUMNS: TableColumn[] = [
  { key: 'program', label: 'Program', width: 'sm' },
  { key: 'cwd', label: 'Folder', width: 'auto', minWidth: 'sm', hideBelow: 'sm' },
  { key: 'decision', label: 'Decision', width: 'md' }
]

const SPACE_COLUMNS: TableColumn[] = [
  { key: 'name', label: 'Name', width: 'auto', minWidth: 'sm' },
  { key: 'panes', label: 'Panes', width: 'xs', align: 'end' },
  { key: 'agents', label: 'Agents', width: 'xs', align: 'end' },
  { key: 'saved', label: 'Saved', width: 'sm' }
]

const CLONE_COLUMNS: TableColumn[] = [
  { key: 'source', label: 'Source', width: 'auto', minWidth: 'sm' },
  { key: 'counts', label: 'Layout', width: 'sm' },
  { key: 'action', label: 'Action', width: 'sm' }
]

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function opensTab(row: Pane): boolean {
  return row.decision === 'pane_missing' || (row.decision === 'manual_only' && !row.targetHandle)
}

function individual(row: Pane): boolean {
  return row.decision === 'manual_only' || Boolean(row.requiresSelection)
}

function priority(row: Pane): number {
  if (row.recoveryState === 'failed') return 0
  if (row.recoveryState === 'queued' || row.recoveryState === 'unverified') return 1
  if (opensTab(row)) return 2
  return canSelect(row) ? 3 : 4
}

function observation(row: Pane): RecheckResult | undefined {
  const item = read(observations)[row.key]
  return item && item.observedAt === row.observedAt ? item.result : undefined
}

const recheckLabels = {
  confirmed: 'Confirmed in target pane', elsewhere: 'Running in another pane', queued: 'Awaiting Enter',
  failed: 'Shell reported failure', stale: 'Attempt changed. Refresh before continuing.', unverified: 'Still unverified'
}

async function checkAgain(row: Pane) {
  const snapshotId = read(statusAtom)?.latest?.id
  const bootId = read(statusAtom)?.bootId
  if (!snapshotId || !row.observedAt || read(busyActionAtom)) return
  set(busyActionAtom, 'recheck:' + row.key)
  set(confirmAction, null)
  set(errorAtom, null)
  try {
    const result = await plugin.request('revive.recovery.recheck', {
      snapshotId, paneKey: row.key, observedAt: row.observedAt
    })
    const current = read(statusAtom)
    if (current?.latest?.id !== snapshotId || current.bootId !== bootId ||
        current.panes.find(p => p.key === row.key)?.observedAt !== row.observedAt) return
    set(observations, { ...read(observations), [row.key]: { observedAt: row.observedAt, result } })
    const selected = read(selectedPanes)
    if (selected) selectPanes(selected.filter(k => k !== row.key))
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

function liveState(row: Pane) {
  const state = observation(row)?.state
  if (state === 'confirmed' || state === 'elsewhere') return 'running'
  if (state === 'stale') return 'unverified'
  return state ?? row.recoveryState
}

function decisionLabel(row: Pane): string {
  const checked = observation(row)
  if (checked) return recheckLabels[checked.state]
  if (row.recoveryState === 'failed') return 'Failed'
  if (row.recoveryState === 'queued') return 'Awaiting Enter'
  if (row.recoveryState === 'unverified') return 'Unverified'
  if (row.recoveryState === 'managed') return 'Orca managed'
  if (row.recoveryState === 'running') return 'Running'
  if (row.decision === 'manual_only') return row.targetHandle ? 'Manual only' : 'Manual · new tab'
  if (row.autoRestoreBlocked && canSelect(row)) return 'Manual retry'
  if (row.decision === 'will_relaunch') return 'Relaunch'
  if (row.decision === 'will_resume_agent') return 'Resume agent'
  if (row.decision === 'pane_missing') return 'New tab'
  return row.reason
}

function canSelect(row: Pane): boolean {
  const checked = observation(row)
  if (checked && !['unverified', 'failed'].includes(checked.state)) return false
  return Boolean(row.command) && (
    row.decision === 'manual_only' || row.decision === 'will_relaunch' || row.decision === 'will_resume_agent' || row.decision === 'pane_missing'
  )
}

function selectedRows(status: ReviveStatusResult): Pane[] {
  const keys = read(selectedPanes)
  return status.panes.filter((row) => canSelect(row) && (keys === null ? !row.autoRestoreBlocked && !individual(row) : keys.includes(row.key)))
}

function selectPanes(keys: string[] | null): void {
  set(confirmAction, null)
  set(selectedPanes, keys)
}

type StageEntry = { key: string; slot: number; mode: RestoreAction; label: string }
type StageDraft = {
  snapshotId: string
  entries: StageEntry[]
  number: number
  waiting: string[]
  reviewed?: Pane[]
}
const stageDraft = atom<StageDraft | null>('stageDraft', null)

function startStages(status: ReviveStatusResult, rows: Pane[]) {
  if (!status.latest || !rows.length) return
  set(confirmAction, null)
  set(errorAtom, null)
  set(noticeAtom, null)
  set(stageDraft, {
    snapshotId: status.latest.id, number: 1, waiting: [],
    entries: rows.map((r, i): StageEntry => ({
      key: r.key, slot: Math.min(i + 1, rows.length > 5 ? 4 : 5),
      mode: opensTab(r) ? 'restore' : 'rehydrate',
      label: `${r.workspaceName} · ${r.tabTitle ?? r.handle} · ${r.program}`
    }))
  })
}

function orderedStages(draft: StageDraft): RecoveryStage[] {
  const groups = new Map<string, RecoveryStage>()
  for (const entry of draft.entries) {
    const id = entry.slot + '-' + entry.mode
    if (!groups.has(id)) groups.set(id, { id, paneKeys: [], mode: entry.mode })
    groups.get(id)!.paneKeys.push(entry.key)
  }
  return [...groups.values()].sort((a, b) => a.id.localeCompare(b.id))
}

function waitingForReview(draft: StageDraft, status: ReviveStatusResult) {
  return draft.waiting.filter(key => {
    const row = status.panes.find(p => p.key === key)
    const state = row && observation(row)?.state
    return state !== 'confirmed' && state !== 'elsewhere'
  })
}

function confirmTargets(rows: Pane[]) {
  return rows.map(({ key, command, targetHandle, targetPtyId, requiresSelection, location }) => ({
    key, ...(command !== undefined ? { command } : {}), ...(location ? { location } : {}), ...(requiresSelection ? { requiresSelection } : {}),
    ...(targetHandle ? { targetHandle } : {}), ...(targetPtyId ? { targetPtyId } : {})
  }))
}

async function reviewStage(draft: StageDraft) {
  const status = read(statusAtom)
  if (!status || status.latest?.id !== draft.snapshotId || read(busyActionAtom) ||
      waitingForReview(draft, status).length || status.recovery.pending) return
  const stages = orderedStages(draft)
  set(busyActionAtom, 'stage-review')
  set(errorAtom, null)
  const revision = read(statusRevision)
  try {
    const plan = await plugin.request('revive.stages.plan', { snapshotId: draft.snapshotId, stages })
    if (!read(stageDraft) || plan.snapshotId !== draft.snapshotId || read(statusRevision) !== revision) return
    const reviewed = plan.rows.filter(row => stages[0].paneKeys.includes(row.key))
    if (reviewed.length !== stages[0].paneKeys.length) throw new Error('Refresh recovery and select the stage again.')
    set(stageDraft, { ...draft, waiting: [], reviewed })
  } catch (err) {
    set(stageDraft, null)
    await refreshStatus()
    set(errorAtom, errorMessage(err))
  } finally { set(busyActionAtom, null) }
}

async function runStage(draft: StageDraft) {
  const status = read(statusAtom)
  const rows = draft.reviewed
  if (!rows?.length || !status || status.latest?.id !== draft.snapshotId || status.recovery.pending ||
      status.recovery.error || status.config.error || status.lockBusy || read(busyActionAtom) || read(loadingAtom)) return
  const stage = orderedStages(draft)[0]
  set(busyActionAtom, 'stage-run')
  set(errorAtom, null)
  try {
    const { status: after, result } = await plugin.request('revive.restore', {
      snapshotId: draft.snapshotId, mode: stage.mode, paneKeys: stage.paneKeys, expectedTargets: confirmTargets(rows)
    })
    applyStatus(after)
    const remaining = draft.entries.filter(entry => !stage.paneKeys.includes(entry.key))
    const stop = Boolean(result.failed || after.recovery.pending || !remaining.length || !read(stageDraft))
    const waiting = result.outcomes.filter(o => o.verification === 'unverified').map(o => o.targetKey)
    // No automatic transition to execution. Even fully verified stages need a fresh review.
    set(stageDraft, stop ? null : {
      snapshotId: draft.snapshotId, entries: remaining, number: draft.number + 1,
      waiting: result.unverified && !waiting.length ? stage.paneKeys : waiting
    })
    selectPanes(stop ? [] : remaining.map(entry => entry.key))
    set(noticeAtom, {
      tone: result.failed || result.unverified ? 'warning' : 'success',
      text: `Stage ${draft.number} · ${result.verified} verified · ${result.unverified} unverified · ${result.failed} failed · ${result.skipped} skipped`
    })
  } catch (err) {
    set(stageDraft, null)
    await refreshStatus()
    set(errorAtom, errorMessage(err))
  } finally { set(busyActionAtom, null) }
}

function confirmationLocation(row: Pane) {
  return (
    <Stack gap="xs">
      <Text size="xs">{row.cwd}</Text>
      {row.locationState === 'branch_changed'
        ? <Text size="xs" tone="warning">{row.reason}</Text>
        : row.location?.branch ? <Text size="xs">{row.location.branch}</Text> : null}
    </Stack>
  )
}

function stageCard(draft: StageDraft, status: ReviveStatusResult, blocked: boolean) {
  const stages = orderedStages(draft)
  const outstanding = waitingForReview(draft, status)
  const count = draft.number - 1 + stages.length
  const busy = Boolean(read(busyActionAtom))
  const options = [1, 2, 3, 4, 5].map(n => ({ label: 'Group ' + n, value: String(n) }))
  return (
    <Card title="Run in stages" description="Review each group before starting it. Existing panes and new tabs run separately.">
      <Stack gap="sm">
        <Text size="sm">{`Stage ${draft.number} of ${count} · ${stages[0].mode === 'restore' ? 'New tabs' : 'Existing panes'}`}</Text>
        {draft.number === 1 && !draft.reviewed ? (
          <Stack gap="xs">
            {draft.entries.map(entry => (
              <Select key={entry.key} label={entry.label} options={options} value={String(entry.slot)} disabled={busy}
                onChange={value => set(stageDraft, {
                  ...draft, entries: draft.entries.map(e => e.key === entry.key ? { ...e, slot: Number(value) } : e)
                })}/>
            ))}
          </Stack>
        ) : null}
        {count > 5 ? <Text size="xs">Combine groups to keep the plan within five stages.</Text> : null}
        {outstanding.length ? (
          <Stack gap="xs">
            <Text size="sm">Check the previous launch or explicitly exclude it before continuing.</Text>
            {outstanding.map(key => {
              const row = status.panes.find(p => p.key === key)
              return (
                <Row key={key} wrap gap="xs" align="center">
                  <Text size="xs">{row?.tabTitle ?? row?.handle ?? key}</Text>
                  {row?.observedAt ? <Button size="xs" disabled={busy} onPress={() => void checkAgain(row)}>Check again</Button> : null}
                  {row && focusTarget(row) ? <Button size="xs" disabled={busy} onPress={() => void handleFocusPane(key)}>Focus pane</Button> : null}
                </Row>
              )
            })}
            <Button size="xs" variant="outline" disabled={busy} onPress={() => set(stageDraft, { ...draft, waiting: [] })}>
              Exclude unverified
            </Button>
          </Stack>
        ) : draft.reviewed ? (
          <Stack gap="xs">
            <Text size="xs">{`Snapshot ${draft.snapshotId}`}</Text>
            {draft.reviewed.map(row => (
              <Stack key={row.key} gap="xs">
                <Text size="sm">{row.workspaceName} · {row.targetHandle ?? 'New tab'}</Text>
                {confirmationLocation(row)}
                <Code block>{row.command}</Code>
              </Stack>
            ))}
            <Button size="sm" tone="accent" disabled={blocked} onPress={() => void runStage(draft)}>
              {`Confirm stage ${draft.number}`}
            </Button>
          </Stack>
        ) : (
          <Button size="sm" variant="outline" disabled={blocked || count > 5} onPress={() => void reviewStage(draft)}>
            {`Review stage ${draft.number}`}
          </Button>
        )}
        <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(stageDraft, null)}>Cancel stages</Button>
      </Stack>
    </Card>
  )
}

function applyStatus(next: ReviveStatusResult): void {
  const selection = read(selectedSnapshotId)
  const current = read(statusAtom)
  if (current?.statusSequence !== undefined && next.statusSequence !== undefined &&
      next.statusSequence < current.statusSequence) return
  if (selection && next.latest?.id !== selection) {
    if (next.nextCursor || next.snapshots.some((snapshot) => snapshot.id === selection)) {
      // A push always describes the newest snapshot. Ask for fresh decisions on the selected one.
      if (current?.latest?.id === selection) set(statusAtom, { ...next, latest: current.latest, panes: current.panes, readiness: current.readiness })
      void refreshStatus(selection)
      return
    }
    set(selectedSnapshotId, '')
  }
  set(statusRevision, read(statusRevision) + 1)
  set(loadingAtom, false)
  const changed = current?.latest?.id !== next.latest?.id || current?.bootId !== next.bootId
  const draft = read(stageDraft)
  if (changed || current?.bootId !== next.bootId || next.recovery.pending || next.recovery.error || next.config.error) {
    set(stageDraft, null)
  } else if (draft?.reviewed && JSON.stringify(current?.panes) !== JSON.stringify(next.panes)) {
    const { reviewed: _oldReview, ...remaining } = draft
    set(stageDraft, remaining)
  }
  if (changed || next.latest?.pinned) set(snapshotDeleteConfirmAtom, null)
  if (changed || current?.protection?.protectedId !== next.protection?.protectedId) set(releaseConfirm, '')
  if (changed || !next.snapshots.some((s) => s.id === read(compareFrom))) {
    set(compareFrom, '')
    set(comparison, null)
  }
  if (changed || next.recovery.pending || next.recovery.error || next.config.error || next.lockBusy ||
      JSON.stringify(current?.panes) !== JSON.stringify(next.panes)) {
    set(confirmAction, null)
  }
  if (changed) {
    set(observations, {})
    set(readinessFilter, '')
    set(selectedPanes, null)
  }
  else if (read(selectedPanes) !== null) {
    const previous = new Map(current?.panes.map((row) => [row.key, row]))
    set(selectedPanes, selectedRows(next).filter((row) => {
      const prior = previous.get(row.key)
      return !individual(row) || (prior && individual(prior) && prior.command === row.command &&
        JSON.stringify(prior.location) === JSON.stringify(row.location) &&
        prior.targetHandle === row.targetHandle && prior.targetPtyId === row.targetPtyId && prior.recoveryState === row.recoveryState)
    }).map((row) => row.key))
  }
  set(statusAtom, next)
  if (!read(cloneSourceAtom) && next.workspaces.length > 0) {
    set(cloneSourceAtom, next.workspaces[0].id)
  }
  if (!read(cloneTargetWsAtom) && next.workspaces.length > 1) {
    set(cloneTargetWsAtom, next.workspaces[1].id)
  }
  const currentSpaceWs = read(spaceWorkspaceAtom)
  if (!currentSpaceWs || !next.workspaces.some((w) => w.id === currentSpaceWs)) {
    set(spacePlan, null)
    set(spaceWorkspaceAtom, next.focusedWorkspaceId ?? next.workspaces[0]?.id ?? '')
  }
}

async function loadOlderSnapshots() {
  const current = read(statusAtom)
  if (!current?.nextCursor || read(busyActionAtom)) return
  const revision = read(statusRevision)
  const cursor = current.nextCursor
  set(errorAtom, null)
  set(busyActionAtom, 'history-page')
  try {
    const page = await plugin.request('revive.snapshots.page', { cursor })
    if (read(statusRevision) !== revision || read(statusAtom)?.nextCursor !== cursor) return
    const seen = new Set(current.snapshots.map(s => s.id))
    const snapshots = [...current.snapshots, ...page.items.filter(s => !seen.has(s.id))]
    set(statusAtom, { ...current, snapshots, nextCursor: page.nextCursor })
  } catch (err) {
    if (read(statusRevision) === revision) {
      await refreshStatus()
      set(errorAtom, errorMessage(err))
    }
  } finally { set(busyActionAtom, null) }
}

async function refreshStatus(snapshotId = read(selectedSnapshotId)): Promise<void> {
  const revision = read(statusRevision) + 1
  set(statusRevision, revision)
  set(loadingAtom, true)
  set(errorAtom, null)
  try {
    const res = await plugin.request('revive.status', snapshotId ? { snapshotId } : undefined)
    if (read(statusRevision) !== revision) return
    if (snapshotId && res.latest?.id !== snapshotId) {
      set(selectedSnapshotId, '')
      await refreshStatus()
      return
    }
    applyStatus(res)
  } catch (err) {
    if (read(statusRevision) === revision) {
      set(errorAtom, errorMessage(err))
      set(confirmAction, null)
      set(selectedSnapshotId, read(statusAtom)?.latest?.id ?? '')
    }
  } finally {
    if (read(statusRevision) === revision) set(loadingAtom, false)
  }
}

async function showSupportSummary() {
  if (read(busyActionAtom)) return
  if (read(supportText)) { set(supportText, ''); return }
  set(busyActionAtom, 'share')
  set(errorAtom, null)
  try {
    set(supportText, JSON.stringify(await plugin.request('revive.doctor.share'), null, 2))
  } catch {
    set(errorAtom, 'Could not build a local summary. Run diagnostics to review setup.')
  } finally { set(busyActionAtom, null) }
}

async function handleDiagnostics(): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'doctor')
  set(supportText, '')
  set(diagnostics, null)
  set(errorAtom, null)
  try {
    set(diagnostics, await plugin.request('revive.doctor'))
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

function readinessCard(status: ReviveStatusResult) {
  const report = status.readiness
  if (!report || report.snapshotId !== status.latest?.id || !report.rows.length) return null
  const filter = read(readinessFilter)
  const byKey = new Map(status.panes.map(p => [p.key, p]))
  const selected = report.scope === 'selected'
  const states = ['candidate', 'manual', 'managed', 'blocked'] as const
  return (
    <Card title={selected ? 'Selected snapshot' : 'Next start'}
      description={selected ? 'Review only. The automatic startup snapshot is unchanged.' : 'Estimate for a restart. Select a count to see why.'}>
      <Stack gap="xs">
        <Row gap="xs" wrap align="center">
          {states.map(state => {
            const count = report.counts[state]
            const label = state === 'managed' ? 'Orca managed' : state === 'candidate' && count !== 1 ? 'candidates' : state
            return (
              <Button key={state} size="xs" variant={filter === state ? undefined : 'outline'}
                disabled={!count} onPress={() => set(readinessFilter, filter === state ? '' : state)}>
                {`${count} ${label}`}
              </Button>
            )
          })}
        </Row>
        {report.rows.filter(row => row.state === filter).map(row => {
          const pane = byKey.get(row.key)
          if (!pane) return null
          return (
            <Stack gap="xs" key={row.key}>
              <Text size="sm">{`${pane.workspaceName} · ${pane.tabTitle ?? pane.handle} · ${pane.program}`}</Text>
              <Text size="xs">{row.nextAction}</Text>
              <Collapsible title="View location">
                <Text size="xs">{pane.cwd}</Text>
                {pane.locationState === 'branch_changed' ? <Text size="xs">{pane.reason}</Text> : null}
              </Collapsible>
            </Stack>
          )
        })}
      </Stack>
    </Card>
  )
}

function diagnosticsCard(isBusy: boolean) {
  const report = read(diagnostics)
  return (
    <Card title="Diagnostics" description="Check local settings, shell integration and saved state. No changes are made.">
      <Stack gap="xs">
        <Row gap="xs" wrap align="center">
          <Button size="sm" variant="outline" disabled={isBusy} onPress={() => void handleDiagnostics()}>
            {read(busyActionAtom) === 'doctor' ? 'Checking...' : 'Run diagnostics'}
          </Button>
          <Button size="sm" variant="outline" disabled={isBusy} onPress={() => void showSupportSummary()}>
            {read(supportText) ? 'Hide summary' : 'Shareable summary'}
          </Button>
        </Row>
        {read(supportText) ? (
          <Stack gap="xs">
            <Text size="xs" muted>Review and copy this JSON yourself. Nothing was uploaded or copied.</Text>
            <Code block>{read(supportText)}</Code>
          </Stack>
        ) : null}
        {report ? (
          <Stack gap="xs">
            <Text size="sm">{`${report.counts.ok} OK · ${report.counts.warning} warnings · ${report.counts.error} errors`}</Text>
            {report.checks.filter((check) => check.level !== 'ok').map((check) => (
              <Callout key={check.id} title={check.id} tone={check.level === 'error' ? 'danger' : 'warning'}>
                <Text size="sm">{check.message}</Text>
                {check.hint ? <Text size="xs">{check.hint}</Text> : null}
              </Callout>
            ))}
            <Collapsible title="Passed checks">
              <Stack gap="xs">
                {report.checks.filter((check) => check.level === 'ok').map((check) => (
                  <Text key={check.id} size="xs">{check.id} · {check.message}</Text>
                ))}
              </Stack>
            </Collapsible>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

async function handleSaveNow(): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'save')
  set(noticeAtom, null)
  set(errorAtom, null)
  try {
    const res = await plugin.request('revive.save')
    set(selectedSnapshotId, '')
    applyStatus(res.status)
    set(noticeAtom, { tone: 'success', text: res.message })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleCompare(fromId: string, toId: string): Promise<void> {
  if (read(busyActionAtom) || !fromId || !toId || fromId === toId) return
  set(busyActionAtom, 'compare')
  set(compareFrom, fromId)
  set(comparison, null)
  set(errorAtom, null)
  try {
    const result = await plugin.request('revive.snapshot.diff', { fromId, toId })
    if (read(statusAtom)?.latest?.id === toId && read(compareFrom) === fromId) set(comparison, result)
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handlePinSnapshot(snapshotId: string, pinned: boolean): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'snapshot-pin')
  set(snapshotDeleteConfirmAtom, null)
  set(errorAtom, null)
  set(noticeAtom, null)
  try {
    const res = await plugin.request('revive.snapshot.pin', { snapshotId, pinned })
    applyStatus(res.status)
    set(noticeAtom, {
      tone: 'success',
      text: pinned ? 'Pinned. This snapshot is kept outside the retention limit.' :
        'Unpinned. The retention limit applies on the next save.'
    })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function releaseBaseline(snapshotId: string) {
  if (read(busyActionAtom) || read(releaseConfirm) !== snapshotId) return
  set(busyActionAtom, 'release')
  set(errorAtom, null)
  set(releaseConfirm, '')
  try {
    const res = await plugin.request('revive.snapshot.release', { snapshotId })
    applyStatus(res.status)
    set(noticeAtom, { tone: 'success', text: 'Protection released. Retention applies on the next save.' })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally { set(busyActionAtom, null) }
}

function protectionCard(status: ReviveStatusResult, busy: boolean) {
  if (!status.protection) return null
  const { protectedId, protectionReason, warning } = status.protection
  const id = status.latest?.id
  const diff = read(comparison)
  const comparing = diff && diff.fromId === protectedId && diff.toId === id
  return (
    <Card title="Previous snapshot protected" description={warning ?? (protectionReason === 'empty'
      ? 'A workspace lost all its saved tasks. The previous snapshot is kept for review.'
      : 'A workspace lost at least half its tasks. The previous snapshot is kept for review.')}>
      <Stack gap="xs">
        <Text size="xs">{protectedId}</Text>
        {comparing ? <Text size="sm">{`${diff.counts.removed} removed · ${diff.counts.changed} changed · ${diff.counts.added} added`}</Text> : null}
        <Row gap="xs" wrap align="center">
          {!warning && id && id !== protectedId ? (
            <>
              <Button size="xs" variant="outline" disabled={busy} onPress={() => void handleCompare(protectedId, id)}>Compare protected</Button>
              <Button size="xs" variant="outline" disabled={busy} onPress={() => void handlePinSnapshot(protectedId, true)}>Pin protected</Button>
            </>
          ) : null}
          {read(releaseConfirm) === protectedId ? (
            <>
              <Text size="xs">Allow pruning on the next save?</Text>
              <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(releaseConfirm, '')}>Cancel</Button>
              <Button size="xs" variant="outline" disabled={busy} onPress={() => void releaseBaseline(protectedId)}>Confirm release</Button>
            </>
          ) : (
            <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(releaseConfirm, protectedId)}>Release protection</Button>
          )}
        </Row>
      </Stack>
    </Card>
  )
}

async function handleDeleteSnapshot(snapshotId: string): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'snapshot-delete')
  set(snapshotDeleteConfirmAtom, null)
  set(errorAtom, null)
  set(noticeAtom, null)
  try {
    const res = await plugin.request('revive.snapshot.delete', { snapshotId })
    set(selectedSnapshotId, '')
    applyStatus(res.status)
    set(noticeAtom, {
      tone: res.deleted ? 'neutral' : 'warning',
      text: res.deleted
        ? `Deleted snapshot ${res.deletedId ?? snapshotId}.`
        : `Snapshot ${snapshotId} was already removed.`
    })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleRestore(mode: RestoreAction): Promise<void> {
  const status = read(statusAtom)
  if (!status?.latest || status.recovery.pending || status.recovery.error || status.config.error ||
      status.lockBusy || read(loadingAtom) || read(busyActionAtom)) return
  if (read(confirmAction) !== mode) return
  const rows = selectedRows(status).filter((row) => opensTab(row) === (mode === 'restore'))
  if (!rows.length) return
  set(busyActionAtom, mode)
  set(confirmAction, null)
  set(noticeAtom, null)
  set(errorAtom, null)
  try {
    const res = await plugin.request('revive.restore', {
      mode, snapshotId: status.latest.id,
      paneKeys: rows.map((row) => row.key),
      expectedTargets: confirmTargets(rows)
    })
    // Individual choices authorize one attempt, even if the next observation is still uncertain.
    if (rows.some(individual)) selectPanes(selectedRows(status).filter((row) => !rows.includes(row)).map((row) => row.key))
    applyStatus(res.status)
    const tone: Tone = res.result.failed || res.result.unverified ? 'warning' : res.result.verified ? 'success' : 'neutral'
    set(noticeAtom, {
      tone,
      text: `${res.result.verified} verified · ${res.result.unverified} unverified · ${res.result.failed} failed · ${res.result.skipped} skipped`
    })
  } catch (err) {
    await refreshStatus()
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleAcknowledge(generation: string): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'ack')
  set(errorAtom, null)
  set(noticeAtom, null)
  try {
    const res = await plugin.request('revive.recovery.ack', { generation })
    selectPanes(null)
    applyStatus(res.status)
    set(noticeAtom, { tone: 'success', text: `Acknowledged recovery ${res.acknowledged}.` })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleSaveSpace(): Promise<void> {
  const name = read(newSpaceNameAtom).trim()
  if (!name || read(busyActionAtom)) return
  set(busyActionAtom, 'space-save')
  set(errorAtom, null)
  set(noticeAtom, null)
  try {
    const sourceWs = read(spaceWorkspaceAtom)
    const res = await plugin.request(
      'revive.space.save',
      sourceWs ? { name, worktreeId: sourceWs } : { name }
    )
    applyStatus(res.status)
    set(newSpaceNameAtom, '')
    set(noticeAtom, { tone: 'success', text: `Saved space "${res.space.name}".` })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleOpenSpace(name: string, confirm = false): Promise<void> {
  const targetWorktreeId = read(spaceWorkspaceAtom)
  const plan = read(spacePlan)
  if (read(busyActionAtom) || !targetWorktreeId) return
  if (confirm && (!plan || plan.targetWorktreeId !== targetWorktreeId || plan.rows[0]?.sourceName !== name)) return
  set(busyActionAtom, 'space-open')
  set(errorAtom, null)
  set(noticeAtom, null)
  set(spacePlan, null)
  try {
    const res = await plugin.request('revive.space.open', {
      name, targetWorktreeId, dryRun: !confirm,
      ...(confirm && plan?.planId ? { expectedPlanId: plan.planId } : {})
    })
    if (!confirm) {
      set(spacePlan, res.report)
      return
    }
    applyStatus(res.status)
    const warnings = res.report.warnings
    set(noticeAtom, {
      tone: warnings.length ? 'warning' : 'success',
      text: [`Opened space "${name}".`, ...warnings].join(' ')
    })
  } catch (err) {
    if (confirm) await refreshStatus()
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleDeleteSpace(name: string): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'space-delete')
  set(spaceDeleteConfirmAtom, null)
  set(errorAtom, null)
  try {
    const res = await plugin.request('revive.space.delete', { name })
    applyStatus(res.status)
    set(noticeAtom, { tone: 'neutral', text: `Deleted space "${name}".` })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

function cloneOptions() {
  const existing = read(cloneTargetModeAtom) === 'existing'
  const sourceWorktreeId = read(cloneSourceAtom)
  const targetWorktreeId = existing ? read(cloneTargetWsAtom) : ''
  const newWorktreeName = existing ? '' : read(cloneNewNameAtom).trim()
  return {
    ...(sourceWorktreeId ? { sourceWorktreeId } : {}),
    ...(targetWorktreeId ? { targetWorktreeId } : {}),
    ...(newWorktreeName ? { newWorktreeName } : {})
  }
}

async function handlePlanClone(paneHandles?: string[]): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'clone-plan')
  set(errorAtom, null)
  set(noticeAtom, null)
  set(clonePlanAtom, null)
  try {
    const options = cloneOptions()
    const plan = await plugin.request('revive.clone.plan', { ...options, ...(paneHandles ? { paneHandles } : {}) })
    if (JSON.stringify(options) === JSON.stringify(cloneOptions())) set(clonePlanAtom, plan)
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleApplyClone(): Promise<void> {
  const plan = read(clonePlanAtom)
  if (read(busyActionAtom) || !plan?.dryRun || !plan.totalToCreate) return
  set(busyActionAtom, 'clone-apply')
  set(errorAtom, null)
  set(noticeAtom, null)
  set(clonePlanAtom, null)
  try {
    const res = await plugin.request('revive.clone.apply', {
      ...cloneOptions(), ...(plan.planId ? { expectedPlanId: plan.planId } : {}),
      ...(plan.rows[0]?.selectedPanes ? { paneHandles: plan.rows[0].selectedPanes } : {})
    })
    applyStatus(res.status)
    set(clonePlanAtom, res.report)
    set(noticeAtom, {
      tone: res.report.warnings.length ? 'warning' : 'success',
      text: `Copied ${res.report.applied ?? 0} workspace(s). Created ${res.report.createdTerminals?.length ?? 0} terminal(s).`
    })
  } catch (err) {
    await refreshStatus()
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

function focusTarget(row: Pane): string | undefined {
  const checked = observation(row)
  if (checked) return checked.focusHandle
  return row.focusHandle ?? (row.recoveryState === 'running' ? undefined : row.targetHandle)
}

async function handleFocusPane(key: string): Promise<void> {
  const status = read(statusAtom)
  const row = status?.panes.find((p) => p.key === key)
  const terminalId = row && focusTarget(row)
  if (!terminalId) return
  try {
    await plugin.request('revive.terminal.focus', { terminalId })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  }
}

const guestShellNames = { bash: 'Bash', zsh: 'Zsh', fish: 'Fish' }

function showWsl(data: WslSetup) {
  const keep = data.distro === read(wslState)?.distro ? read(wslShell) : ''
  const choice = data.shells.find(s => s.shell === keep) ?? data.shells.find(s => s.shell === data.loginShell) ??
    data.shells.find(s => s.available) ?? data.shells[0]
  set(wslShell, choice?.shell ?? '')
  set(wslState, data)
}

async function loadWsl(distro?: string, start = false) {
  if (read(wslLoading) || read(busyActionAtom) === 'wsl') return
  set(wslLoading, true)
  set(wslError, '')
  try {
    showWsl(await plugin.request('revive.wsl.inspect', distro ? { distro, start } : {}))
  } catch (err) {
    set(wslState, null)
    set(wslError, errorMessage(err))
  } finally { set(wslLoading, false) }
}

async function changeWsl(action: WslChange['action']) {
  const data = read(wslState)
  const profile = data?.shells.find(s => s.shell === read(wslShell))
  if (!data?.distro || !profile?.revision || read(wslLoading) || read(busyActionAtom)) return
  set(busyActionAtom, 'wsl')
  set(wslError, '')
  set(noticeAtom, null)
  try {
    const { shell, revision } = profile
    const result = await plugin.request('revive.wsl.change', { distro: data.distro, shell, revision, action })
    showWsl(result)
    set(diagnostics, null)
    const verb = action === 'uninstall' ? 'removed' : profile.state === 'update' ? 'updated' : 'installed'
    set(noticeAtom, { tone: 'success', text: `${guestShellNames[shell]} hook ${verb} in ${data.distro}. Open a new guest terminal.` })
  } catch (err) {
    set(wslState, null)
    set(wslError, errorMessage(err))
  } finally { set(busyActionAtom, null) }
}

function wslSetupCard(isBusy: boolean, status: ReviveStatusResult) {
  const data = read(wslState)
  const loading = read(wslLoading)
  const busy = loading || isBusy
  const profile = data?.shells.find(s => s.shell === read(wslShell))
  const shell = profile ? guestShellNames[profile.shell] : ''
  const ready = data?.connection === 'ready'
  const managed = profile?.state === 'installed' || profile?.state === 'update'
  const last = profile?.last
  return (
    <Card title="WSL2 startup">
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Badge tone={ready ? 'success' : 'neutral'}>{ready ? 'Connected' : data?.connection === 'stopped' ? 'Stopped' : 'WSL2'}</Badge>
          <Button size="xs" variant="ghost" icon="refresh" disabled={busy} onPress={() => void loadWsl(data?.distro)}>Refresh WSL</Button>
        </Row>
        {loading ? <Spinner label="Checking WSL2" /> : null}
        {read(wslError) ? <Callout tone="warning" title="Check WSL2 setup"><Text size="sm">{read(wslError)}</Text></Callout> : null}
        {data?.distro ? (
          <Select
            label="Distribution"
            value={data.distro}
            disabled={busy}
            options={data.distros.map(d => ({ value: d.name, label: `${d.name} · ${d.running ? 'Running' : 'Stopped'}${d.isDefault ? ' · Default' : ''}` }))}
            onChange={value => void loadWsl(value)}
          />
        ) : null}
        {data ? <Text size="sm">{data.message}</Text> : null}
        {data?.connection === 'stopped' ? (
          <Button size="sm" variant="outline" disabled={busy} onPress={() => void loadWsl(data.distro, true)}>Start and inspect</Button>
        ) : null}
        {profile && data ? (
          <Stack gap="xs">
            <Select
              label="Guest shell"
              value={profile.shell}
              disabled={busy}
              options={data.shells.map(p => ({
                value: p.shell,
                label: `${guestShellNames[p.shell]}${p.shell === data.loginShell ? ' · Login shell' : ''}${!p.available ? ' · Missing shell' : p.state === 'installed' ? ' · Installed' : p.state === 'update' ? ' · Update available' : ''}`
              }))}
              onChange={value => set(wslShell, value)}
            />
            <Text size="xs" muted>{`Linux UID ${data.uid} · ${profile.rcPath || 'Profile unavailable'}`}</Text>
            {profile.state === 'blocked' ? (
              <Text size="sm">Cannot edit this profile. Check its ownership, symlinks and existing Revive blocks.</Text>
            ) : (
              <Stack gap="xs">
                <Text size="xs">{managed ? 'Removal leaves saved sessions intact.' : 'Installation adds one marked block to this profile.'}</Text>
                <Row gap="xs" align="center">
                  {profile.state !== 'installed' && profile.available ? (
                    <Button size="sm" variant="solid" disabled={busy || !ready} onPress={() => void changeWsl('install')}>
                      {`${profile.state === 'update' ? 'Update' : 'Install'} ${shell} hook`}
                    </Button>
                  ) : null}
                  {managed ? (
                    <Button size="sm" variant="outline" disabled={busy} onPress={() => void changeWsl('uninstall')}>
                      {`Remove ${shell} hook`}
                    </Button>
                  ) : null}
                </Row>
              </Stack>
            )}
            {last ? (
              <Callout title={`Last ${shell} startup`} tone={last.code === 'completed' || last.code === 'authorized' ? 'neutral' : 'warning'}>
                <Text size="sm">{last.message}</Text>
                <Text size="xs"><RelativeTime at={last.at} format="long" /></Text>
              </Callout>
            ) : null}
            <Text size="xs" muted>{!status.config.auto_restore ? 'Auto restore is off. Enable it in Revive settings.' :
              !status.config.allowed_programs.length ? 'Allow a trusted program in Revive settings.' :
                !status.config.restore_commands ? 'CLI command replay is off. Agent recovery follows your agent settings.' :
                'Save a running program in a new guest pane. Recovery waits for the same shell to reopen.'}</Text>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

async function handleInstallCli(): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'install')
  set(errorAtom, null)
  set(noticeAtom, null)
  try {
    const res = await plugin.request('revive.install.setup')
    applyStatus(res.status)
    const hookSummary = res.hooks.map((h) => `${h.shell}: ${h.action}`).join(', ')
    set(noticeAtom, {
      tone: res.binAction === 'conflict' ? 'warning' : 'success',
      text: res.binAction === 'direct'
        ? 'PowerShell 7 hook installed. Open a new local Orca terminal.'
        : `CLI ${res.binAction} at ${res.binPath} (${hookSummary}).`
    })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('revive.changed', (next) => applyStatus(next)))
  void refreshStatus().then(() => {
    if (read(activeTab) === 'setup' && read(statusAtom)?.install.support?.powerShellStartup) void loadWsl()
  })
}

function paneDetails(rows: Pane[], isBusy: boolean) {
  return (
    <Stack gap="sm">
      {rows.map((row) => (
        <Stack key={row.key} gap="xs">
          <Text size="xs" muted>{row.workspaceName} · {row.tabTitle ?? row.handle} · {row.program}</Text>
          <Text size="sm">{row.reason}</Text>
          {canSelect(row) ? <Code block>{row.command}</Code> : null}
          {(!canSelect(row) || individual(row)) && focusTarget(row) ? (
            <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => void handleFocusPane(row.key)}>
              Focus pane
            </Button>
          ) : null}
        </Stack>
      ))}
    </Stack>
  )
}

function recoveryGroup(rows: Pane[], label: string, checked: Pane[], isBusy: boolean) {
  const individualRows = rows.filter((r) => individual(r) && canSelect(r))
  const table = rows.filter((r) => !individualRows.includes(r))
  const tableRows: TableRow[] = table.map((row) => ({
    key: row.key,
    disabled: !canSelect(row) || isBusy,
    cells: { program: row.program, cwd: row.cwd, decision: decisionLabel(row) }
  }))
  const checkedKeys = checked.map((r) => r.key)
  return (
    <Stack key={rows[0].worktreeId} gap="xs">
      <Row justify="between" align="center" wrap>
        <Text weight="medium">{rows[0].workspaceName}</Text>
        <Text muted size="xs">{`${rows.filter(canSelect).length} eligible · ${rows.filter(opensTab).length} missing`}</Text>
      </Row>
      {tableRows.length ? (
        <Table
          label={label}
          columns={PANE_COLUMNS}
          rows={tableRows}
          maxHeight="sm"
          selectionMode="multiple"
          selected={checked.filter((r) => table.includes(r)).map((r) => r.key)}
          onSelectionChange={({ keys }) => selectPanes([
            ...checked.filter((r) => !table.includes(r)).map((r) => r.key),
            ...table.filter((r) => canSelect(r) && keys.includes(r.key)).map((r) => r.key)
          ])}
          onRowAction={({ key }) => void handleFocusPane(key)}
        />
      ) : null}
      {individualRows.map((row) => (
        <Row key={row.key} gap="xs" align="center" justify="between" wrap>
          <Badge tone={row.recoveryState === 'failed' ? 'danger' : 'warning'}>{decisionLabel(row)}</Badge>
          <Button
            size="xs"
            variant="outline"
            disabled={isBusy}
            onPress={() => selectPanes(checked.includes(row) ? checkedKeys.filter((k) => k !== row.key) : [...checkedKeys, row.key])}
          >
            {`${checked.includes(row) ? 'Deselect' : 'Select'} ${row.program} · ${row.tabTitle ?? row.handle}`}
          </Button>
        </Row>
      ))}
      {rows.filter(r => r.observedAt && ['queued', 'failed', 'unverified'].includes(r.recoveryState ?? '')).map(row => (
        <Stack key={row.key} gap="xs">
          <Text size="xs">{`${row.tabTitle ?? row.handle} · ${observation(row) ? recheckLabels[observation(row)!.state] : decisionLabel(row)}`}</Text>
          <Row gap="xs" wrap align="center">
            <Button size="xs" variant="outline" disabled={isBusy} onPress={() => void checkAgain(row)}>Check again</Button>
            {focusTarget(row) ? (
              <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => void handleFocusPane(row.key)}>Focus pane</Button>
            ) : null}
          </Row>
        </Stack>
      ))}
      {rows.filter((r) => !r.observedAt && (r.recoveryState === 'queued' || r.recoveryState === 'unverified' || r.recoveryState === 'failed') &&
        (r.focusHandle || r.targetHandle)).map((row) => (
        <Button key={row.key} size="xs" variant="ghost" disabled={isBusy} onPress={() => void handleFocusPane(row.key)}>
          {`Check ${row.program} · ${row.focusHandle ?? row.targetHandle}`}
        </Button>
      ))}
    </Stack>
  )
}

export default function Panel() {
  const status = read(statusAtom)
  const loading = read(loadingAtom)
  const busy = read(busyActionAtom)
  const notice = read(noticeAtom)
  const error = read(errorAtom)
  const tab = read(activeTab)
  const confirming = read(confirmAction)
  const draft = read(stageDraft)
  const isBusy = loading || busy !== null

  if (!status && loading) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label="Reading session state" />
          <Text muted>Reading Revive status...</Text>
        </Row>
      </Stack>
    )
  }

  if (!status) {
    return (
      <Stack gap="md">
        <Heading level={2}>Revive</Heading>
        {error ? (
          <Callout tone="danger" title="Could not read status" icon="error">
            <Text size="sm">{error}</Text>
          </Callout>
        ) : null}
        <EmptyState
          title="Status unavailable"
          description="Refresh to load snapshots, recovery state, and shell hook status."
          icon="refresh"
        >
          <Button icon="refresh" onPress={() => void refreshStatus()}>
            Refresh
          </Button>
        </EmptyState>
        {diagnosticsCard(isBusy)}
      </Stack>
    )
  }

  const blocked = isBusy || Boolean(status.recovery.pending || status.recovery.error || status.config.error) || status.lockBusy
  const eligible = status.panes.filter(canSelect)
  const checked = selectedRows(status)
  const missing = checked.filter(opensTab)
  const idle = checked.filter((row) => !opensTab(row))
  const confirmingRows = confirming === 'restore' ? missing : idle
  const bulk = eligible.filter((row) => !individual(row))
  const bulkSelected = bulk.every((row) => checked.includes(row))
  const running = status.panes.filter((row) => liveState(row) === 'running')
  // Keep a just-checked row mounted so keyboard focus and its buttons survive
  // rechecks. A subsequent host refresh can place it with the other running rows.
  const settled = running.filter(row => row.recoveryState === 'running')
  const managed = status.panes.filter((row) => row.recoveryState === 'managed')
  const resting = status.panes.filter((row) => row.decision === 'nothing_to_relaunch')
  const attention = status.panes.filter((row) => !['running', 'managed'].includes(row.recoveryState ?? '') &&
    row.decision !== 'nothing_to_relaunch').sort((a, b) => priority(a) - priority(b))
  const failed = attention.filter(row => liveState(row) === 'failed')
  const queued = attention.filter(row => liveState(row) === 'queued')
  const unverified = attention.filter(row => liveState(row) === 'unverified')
  const missingCount = attention.filter(row => liveState(row) !== 'running' && opensTab(row)).length
  const groups = new Map<string, Pane[]>()
  for (const row of attention) {
    if (!groups.has(row.worktreeId)) groups.set(row.worktreeId, [])
    groups.get(row.worktreeId)!.push(row)
  }

  const spaceRows: TableRow[] = status.spaces.map((space) => ({
    key: space.slug,
    cells: {
      name: space.name,
      panes: space.paneCount,
      agents: space.agentPaneCount,
      saved: { type: 'relative', at: space.savedAtMs, format: 'short' }
    }
  }))

  const copy = read(spacePlan)
  const clonePlan = read(clonePlanAtom)
  const cloneRows: TableRow[] = (clonePlan?.rows ?? []).map((row) => ({
    key: row.id,
    cells: {
      source: row.sourceName,
      counts: `${row.tabCount}t / ${row.paneCount}p / ${row.agentCount}a`,
      action: row.reason ? `${row.action}: ${row.reason}` : row.action
    }
  }))

  const history = [...status.snapshots]
  if (status.latest && !history.some(s => s.id === status.latest?.id)) {
    history.push({ ...status.latest, ...status.latest.summary })
  }
  const snapshotOptions = history.map((s, index) => ({
    value: s.id,
    label: `${s.pinned ? 'Pinned · ' : status.protection?.protectedId === s.id ? 'Protected · ' : ''}${index === 0 ? (status.snapshotWarning ? 'Last valid · ' : 'Latest · ') : ''}${s.createdAt.slice(0, 19).replace('T', ' ')}Z · ${s.id.slice(-6)} (${s.commandPaneCount}/${s.paneCount} cmd)`
  }))

  const currentSnapshotId = status.latest?.id ?? ''
  const compareOptions = snapshotOptions.filter((option) => option.value !== currentSnapshotId)
  const baseline = read(compareFrom) || compareOptions[0]?.value || ''
  if (baseline && !compareOptions.some(s => s.value === baseline)) {
    compareOptions.push({ value: baseline, label: 'Selected · ' + baseline })
  }
  const diff = read(comparison)

  const nameCounts = new Map<string, number>()
  for (const ws of status.workspaces) nameCounts.set(ws.name, (nameCounts.get(ws.name) ?? 0) + 1)
  const workspaceOptions = status.workspaces.map((w) => ({
    value: w.id,
    label: nameCounts.get(w.name) === 1 ? w.name : [w.name, w.path, w.id].filter(Boolean).join(' · ')
  }))

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Revive</Heading>
          {status.recovery.pending ? (
            <Badge tone="danger">Recovery Pending</Badge>
          ) : status.latest ? (
            <Badge tone="accent">{status.latest.summary.commandPaneCount} cmd</Badge>
          ) : (
            <Badge tone="neutral">Idle</Badge>
          )}
        </Row>
        <Button
          size="xs"
          variant="ghost"
          icon="refresh"
          disabled={isBusy}
          onPress={() => void refreshStatus()}
        >
          Refresh
        </Button>
      </Row>

      {status.lockBusy ? (
        <Callout tone="warning" title="Operation in progress" icon="warning">
          <Text size="sm">Another orca-revive operation holds the session lock. Refresh in a moment.</Text>
        </Callout>
      ) : null}

      {status.snapshotWarning ? (
        <Callout tone="warning" title="Snapshot history needs attention" icon="warning">
          <Text size="sm">{status.snapshotWarning}</Text>
        </Callout>
      ) : null}

      {status.recovery.error ? (
        <Callout tone="danger" title="Recovery journal needs attention" icon="error">
          <Text size="sm">{status.recovery.error}</Text>
        </Callout>
      ) : null}

      {status.config.error ? (
        <Callout tone="danger" title="Configuration needs attention" icon="error">
          <Text size="sm">Automatic actions are off. Fix config.toml, then refresh.</Text>
          <Text size="xs">{status.config.error}</Text>
        </Callout>
      ) : null}

      {error ? (
        <Callout tone="danger" title="Action failed" icon="error">
          <Text size="sm">{error}</Text>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone={notice.tone} title={notice.tone === 'success' ? 'Done' : 'Notice'}>
          <Text size="sm">{notice.text}</Text>
        </Callout>
      ) : null}

      {status.recovery.pending ? (
        <Callout tone="danger" title={status.lockBusy ? 'Recovery in progress' : 'Interrupted recovery'} icon="warning">
          <Stack gap="xs">
            <Text size="sm">
              {status.lockBusy
                ? 'An operation is still in progress. Wait for it to finish before reviewing recovery.'
                : 'Check the affected workspace and terminals before acknowledging. This will not retry the operation.'}
            </Text>
            <Code>{status.recovery.pending.generation}</Code>
            <Text size="xs">{`${status.recovery.pending.mode} · ${status.recovery.pending.state}`}</Text>
            {status.recovery.pending.targets.map((target) => (
              <Text key={target.targetKey} size="xs">
                {[target.worktreeId, target.handle, target.verification ?? target.status, target.detail].filter(Boolean).join(' · ')}
              </Text>
            ))}
            <Row gap="xs">
              <Button
                size="sm"
                tone="danger"
                disabled={isBusy || status.lockBusy}
                onPress={() => void handleAcknowledge(status.recovery.pending!.generation)}
              >
                Acknowledge without retry
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      <Tabs
        label="Revive sections"
        value={tab}
        onChange={(value) => {
          if (value !== 'restore') {
            set(stageDraft, null)
            set(confirmAction, null)
          }
          set(activeTab, value)
          if (value === 'setup' && status.install.support?.powerShellStartup) void loadWsl()
        }}
      >
        <Tab value="restore" label="Restore" icon="refresh">
          <Stack gap="sm">
            {status.panes.length ? (
              <Stack gap="sm">
                {readinessCard(status)}
                <Card title="Recovery" description={read(selectedSnapshotId) ? 'Selected snapshot' : status.snapshotWarning ? 'Last valid snapshot' : 'Latest snapshot'}>
                  <Stack gap="xs">
                    <Row gap="xs" wrap align="center">
                      <Badge tone={failed.length ? 'danger' : 'neutral'}>{failed.length} failed</Badge>
                      <Badge tone={missingCount ? 'warning' : 'neutral'}>{missingCount} missing</Badge>
                      <Badge tone={running.length ? 'success' : 'neutral'}>{running.length} running</Badge>
                      {queued.length ? <Badge tone="warning">{queued.length} awaiting Enter</Badge> : null}
                      {unverified.length ? <Badge tone="warning">{unverified.length} unverified</Badge> : null}
                      {managed.length ? <Badge tone="neutral">{managed.length} Orca managed</Badge> : null}
                    </Row>
                    {queued.length ? <Text size="xs">Check the queued input in its terminal. Press Enter to run it or clear the line.</Text> : null}
                    {unverified.length ? <Text size="xs">Check unverified panes before selecting a retry.</Text> : null}
                    {!attention.length ? <Text size="sm">No panes need recovery.</Text> : null}
                  </Stack>
                </Card>
              </Stack>
            ) : null}
            {protectionCard(status, isBusy || status.lockBusy)}
            {snapshotOptions.length > 1 ? (
              <Select
                label="Snapshot history"
                value={currentSnapshotId}
                options={snapshotOptions}
                disabled={isBusy}
                onChange={(value) => {
                  set(snapshotDeleteConfirmAtom, null)
                  set(stageDraft, null)
                  selectPanes(null)
                  set(selectedSnapshotId, value === status.snapshots[0]?.id ? '' : value)
                  void refreshStatus()
                }}
              />
            ) : null}

            {status.nextCursor ? (
              <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => void loadOlderSnapshots()}>
                {busy === 'history-page' ? 'Loading history...' : 'Load older snapshots'}
              </Button>
            ) : null}
            {draft ? stageCard(draft, status, blocked) : attention.length ? (
              <Stack gap="sm">
                {eligible.length ? (
                  <Row justify="between" align="center" wrap>
                    <Text size="xs" muted>{`${checked.length} of ${eligible.length} eligible panes selected`}</Text>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={isBusy || (!bulk.length && !checked.length)}
                      onPress={() => selectPanes(bulkSelected ? [] : eligible.filter((row) =>
                        !individual(row) || checked.includes(row)).map((row) => row.key))}
                    >
                      {bulkSelected ? 'Clear selection' : bulk.length < eligible.length ? 'Select ready' : 'Select all'}
                    </Button>
                  </Row>
                ) : null}
                {eligible.some((row) => row.autoRestoreBlocked) ? (
                  <Text size="xs" muted>Manual retry only for acknowledged interruptions. Select a pane to include it.</Text>
                ) : null}
                {Array.from(groups.values()).map((rows) => recoveryGroup(rows,
                  groups.size === 1 ? 'Recovery decisions' : `Recovery · ${rows[0].worktreeId}`, checked, isBusy))}
                {!confirming ? (
                  <Collapsible title="Commands and reasons">
                    {paneDetails(attention, isBusy)}
                  </Collapsible>
                ) : null}
              </Stack>
            ) : !status.panes.length ? (
              <EmptyState title="No panes in snapshot" description="Save a snapshot to preview recovery." icon="terminal" />
            ) : null}

            {draft ? null : confirming ? (
              <Callout tone="warning" title={confirming === 'restore' ? 'Confirm restore' : 'Confirm relaunch'} icon="warning">
                <Stack gap="xs">
                  <Text size="xs" muted>{`Snapshot ${currentSnapshotId}`}</Text>
                  <Text size="sm">
                    {confirming === 'restore'
                      ? `Open ${missing.length} missing pane(s) in new tabs. Existing panes will stay untouched.`
                      : `Send commands to ${idle.length} idle pane(s). Check for unsent text at each prompt first.`}
                  </Text>
                  {confirmingRows.map((row) => (
                    <Stack key={row.key} gap="xs">
                      <Text size="xs">{row.workspaceName} · {row.targetHandle ?? row.handle}</Text>
                      {confirmationLocation(row)}
                      {row.autoRestoreBlocked ? <Badge tone="warning">Manual retry</Badge> : null}
                      <Code block>{row.command}</Code>
                    </Stack>
                  ))}
                  <Row gap="xs" justify="end">
                    <Button size="sm" variant="outline" onPress={() => set(confirmAction, null)}>
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="solid"
                      tone="accent"
                      disabled={blocked || !confirmingRows.length}
                      onPress={() => void handleRestore(confirming)}
                    >
                      {confirming === 'restore' ? 'Confirm Restore' : 'Confirm Relaunch'}
                    </Button>
                  </Row>
                </Stack>
              </Callout>
            ) : (
              <Row gap="xs" justify="end" wrap>
                {checked.length > 1 ? (
                  <Button size="sm" variant="outline" disabled={blocked} onPress={() => startStages(status, checked)}>Run in stages</Button>
                ) : null}
                <Button size="sm" variant="outline" disabled={blocked} onPress={() => void handleSaveNow()}>
                  {busy === 'save' ? 'Saving...' : 'Save now'}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={blocked || missing.length === 0}
                  onPress={() => set(confirmAction, 'restore')}
                >
                  {busy === 'restore' ? 'Restoring...' : 'Restore missing'}
                </Button>
                <Button
                  size="sm"
                  variant="solid"
                  disabled={blocked || idle.length === 0}
                  onPress={() => set(confirmAction, 'rehydrate')}
                >
                  Relaunch idle panes
                </Button>
              </Row>
            )}

            {settled.length || managed.length || resting.length ? (
              <Collapsible title={`No action needed (${settled.length + managed.length + resting.length})`}>
                {paneDetails([...settled, ...managed, ...resting], isBusy)}
              </Collapsible>
            ) : null}

            <Card
              title={read(selectedSnapshotId) ? 'Selected snapshot' : status.snapshotWarning ? 'Last valid snapshot' : 'Last snapshot'}
              description={
                status.latest
                  ? `${status.latest.summary.commandPaneCount} of ${status.latest.summary.paneCount} panes with a command (${status.latest.summary.agentPaneCount} agent)`
                  : 'No snapshot yet. Run an allowed program or press Save now.'
              }
            >
              <Stack gap="xs">
                {status.latest ? (
                  <Row justify="between" align="center">
                    <Text size="xs" muted>
                      Saved <RelativeTime at={status.latest.createdAtMs} format="long" />
                    </Text>
                    <Badge tone="neutral">{status.latest.trigger}</Badge>
                  </Row>
                ) : null}

                {baseline && currentSnapshotId ? (
                  <Collapsible title="Compare snapshots">
                    <Stack gap="xs">
                      <Select
                        label="Compare from"
                        options={compareOptions}
                        value={baseline}
                        disabled={isBusy}
                        onChange={(value) => {
                          set(compareFrom, value)
                          set(comparison, null)
                        }}
                      />
                      <Text size="xs" muted>{`${baseline} → ${currentSnapshotId}`}</Text>
                      <Button size="xs" variant="outline" disabled={isBusy} onPress={() => void handleCompare(baseline, currentSnapshotId)}>
                        {busy === 'compare' ? 'Comparing...' : 'Compare'}
                      </Button>
                      {diff && diff.fromId === baseline && diff.toId === currentSnapshotId ? (
                        <Stack gap="xs">
                          <Text size="sm">{`${diff.counts.added} added · ${diff.counts.removed} removed · ${diff.counts.changed} changed · ${diff.counts.unchanged} unchanged`}</Text>
                          {diff.warnings.map((warning, i) => <Text key={i} size="xs">{warning}</Text>)}
                          {diff.workspaces.map((ws) => (
                            <Text key={ws.worktreeId} size="xs">
                              {[`Workspace ${ws.workspaceName}`, ws.change, ws.fields.join(', ')].filter(Boolean).join(' · ')}
                            </Text>
                          ))}
                          {diff.panes.map((pane, i) => (
                            <Text key={i} size="xs">
                              {[pane.workspaceName, pane.handle, pane.change, pane.fields.join(', ')].filter(Boolean).join(' · ')}
                            </Text>
                          ))}
                        </Stack>
                      ) : null}
                    </Stack>
                  </Collapsible>
                ) : null}

                {status.latest && currentSnapshotId ? (
                  <Row justify="end" gap="xs" align="center" wrap>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={isBusy || status.lockBusy}
                      onPress={() => void handlePinSnapshot(currentSnapshotId, !status.latest?.pinned)}
                    >
                      {status.latest.pinned ? 'Unpin snapshot' : 'Pin snapshot'}
                    </Button>
                    {status.protection?.protectedId === currentSnapshotId ? (
                      <Badge tone="accent">Protected</Badge>
                    ) : status.latest.pinned ? (
                      <Badge tone="accent">Pinned</Badge>
                    ) : read(snapshotDeleteConfirmAtom) === currentSnapshotId ? (
                      <>
                        <Text size="xs">{`Delete ${currentSnapshotId}?`}</Text>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={isBusy}
                          onPress={() => set(snapshotDeleteConfirmAtom, null)}
                        >
                          Cancel
                        </Button>
                        <Button
                          size="xs"
                          tone="danger"
                          disabled={isBusy}
                          onPress={() => void handleDeleteSnapshot(currentSnapshotId)}
                        >
                          Confirm delete snapshot
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="xs"
                        variant="ghost"
                        tone="danger"
                        disabled={isBusy}
                        onPress={() => set(snapshotDeleteConfirmAtom, currentSnapshotId)}
                      >
                        Delete snapshot
                      </Button>
                    )}
                  </Row>
                ) : null}
              </Stack>
            </Card>
            {status.recovery.reportsWarning ? (
              <Text size="xs">{status.recovery.reportsWarning}</Text>
            ) : null}
            {status.recovery.reports?.length ? (
              <Collapsible title="Recent recoveries" open={read(historyOpen)} onChange={open => set(historyOpen, open)}>
                {read(historyOpen) ? <Stack gap="sm">
                  <Text size="xs" muted>Results at the end of each attempt. Later checks leave these counts unchanged.</Text>
                  {status.recovery.reports.map(r => (
                    <Stack key={r.generation} gap="xs">
                      <Text size="sm">{`${r.mode} · ${r.outcome} · ${r.finishedAt.slice(0, 19).replace('T', ' ')}Z`}</Text>
                      <Text size="xs">{`${r.verified} verified · ${r.unverified} unverified · ${r.failed} failed · ${r.skipped} skipped · ${r.notAttempted} not attempted`}</Text>
                    </Stack>
                  ))}
                </Stack> : null}
              </Collapsible>
            ) : null}
          </Stack>
        </Tab>

        <Tab value="spaces" label="Spaces" icon="layers">
          <Stack gap="sm">
            {workspaceOptions.length > 1 ? (
              <Select
                label="Workspace"
                value={read(spaceWorkspaceAtom)}
                options={workspaceOptions}
                disabled={isBusy}
                onChange={(value) => {
                  set(spaceWorkspaceAtom, value)
                  set(spacePlan, null)
                }}
              />
            ) : null}
            <Row gap="xs" align="end">
              <Box grow>
                <Input
                  label="Save current workspace as space"
                  placeholder="e.g. backend-dev"
                  value={read(newSpaceNameAtom)}
                  disabled={isBusy}
                  onChange={(value) => set(newSpaceNameAtom, value)}
                  onSubmit={() => void handleSaveSpace()}
                />
              </Box>
              <Button
                size="sm"
                variant="solid"
                disabled={isBusy || !read(newSpaceNameAtom).trim()}
                onPress={() => void handleSaveSpace()}
              >
                Save space
              </Button>
            </Row>

            {spaceRows.length > 0 ? (
              <Stack gap="xs">
                <Table
                  label="Saved named spaces"
                  columns={SPACE_COLUMNS}
                  rows={spaceRows}
                  maxHeight="sm"
                />
                {status.spaces.map((space) => (
                  <Box key={space.slug} border radius="sm" padding="xs">
                    <Row justify="between" align="center" gap="xs">
                      <Text size="sm" weight="medium" truncate>
                        {space.name}
                      </Text>
                      <Row gap="xs">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={blocked || !read(spaceWorkspaceAtom)}
                          onPress={() => void handleOpenSpace(space.name)}
                        >
                          Open copy
                        </Button>
                        {read(spaceDeleteConfirmAtom) === space.name ? (
                          <Button
                            size="xs"
                            tone="danger"
                            disabled={isBusy}
                            onPress={() => void handleDeleteSpace(space.name)}
                          >
                            Confirm delete
                          </Button>
                        ) : (
                          <Button
                            size="xs"
                            variant="ghost"
                            tone="danger"
                            disabled={isBusy}
                            onPress={() => set(spaceDeleteConfirmAtom, space.name)}
                          >
                            Delete
                          </Button>
                        )}
                      </Row>
                    </Row>
                    {copy && copy.rows[0]?.sourceName === space.name ? (
                      <Stack gap="xs">
                        <Text size="xs" muted>
                          {copy.rows[0].reason ?? `Open ${copy.rows[0].paneCount} panes in ${copy.targetName ?? copy.targetWorktreeId}`}
                        </Text>
                        {copy.rows[0].notes.map((note, index) => <Code key={index} block>{note}</Code>)}
                        <Row justify="end" gap="xs">
                          <Button size="xs" variant="outline" onPress={() => set(spacePlan, null)}>Cancel</Button>
                          <Button
                            size="xs"
                            disabled={blocked || !copy.totalToCreate}
                            onPress={() => void handleOpenSpace(space.name, true)}
                          >
                            Confirm open
                          </Button>
                        </Row>
                      </Stack>
                    ) : null}
                  </Box>
                ))}
              </Stack>
            ) : (
              <EmptyState
                title="No named spaces yet"
                description="Save a workspace's tabs, commands, and resumed agents to reopen copies anytime."
                icon="layers"
              />
            )}
          </Stack>
        </Tab>

        <Tab value="clone" label="Clone" icon="copy">
          <Stack gap="sm">
            {workspaceOptions.length > 0 ? (
              <Select
                label="Source workspace"
                value={read(cloneSourceAtom)}
                options={workspaceOptions}
                disabled={isBusy}
                onChange={(value) => {
                  set(cloneSourceAtom, value)
                  set(clonePlanAtom, null)
                }}
              />
            ) : (
              <Text size="sm" muted>
                No open workspaces reported.
              </Text>
            )}

            <Select
              label="Target"
              value={read(cloneTargetModeAtom)}
              options={[
                { value: 'new', label: 'New worktree' },
                { value: 'existing', label: 'Existing workspace' }
              ]}
              disabled={isBusy}
              onChange={(value) => {
                set(cloneTargetModeAtom, value)
                set(clonePlanAtom, null)
              }}
            />

            {read(cloneTargetModeAtom) === 'new' ? (
              <Input
                label="New worktree name"
                placeholder="e.g. experiment-copy"
                value={read(cloneNewNameAtom)}
                disabled={isBusy}
                onChange={(value) => {
                  set(cloneNewNameAtom, value)
                  set(clonePlanAtom, null)
                }}
              />
            ) : workspaceOptions.length > 0 ? (
              <Select
                label="Target workspace"
                value={read(cloneTargetWsAtom)}
                options={workspaceOptions}
                disabled={isBusy}
                onChange={(value) => {
                  set(cloneTargetWsAtom, value)
                  set(clonePlanAtom, null)
                }}
              />
            ) : null}

            <Row gap="xs" justify="end">
              <Button
                size="sm"
                variant="outline"
                disabled={isBusy}
                onPress={() => void handlePlanClone()}
              >
                {busy === 'clone-plan' ? 'Planning...' : 'Plan copy'}
              </Button>
              <Button
                size="sm"
                variant="solid"
                disabled={blocked || !clonePlan?.dryRun || !clonePlan.totalToCreate}
                onPress={() => void handleApplyClone()}
              >
                {busy === 'clone-apply'
                  ? 'Copying...'
                  : clonePlan && !clonePlan.dryRun
                    ? 'Copied'
                    : clonePlan
                    ? clonePlan.totalToCreate > 0
                      ? `Copy ${clonePlan.totalToCreate}`
                      : 'Nothing to copy'
                    : 'Copy'}
              </Button>
            </Row>

            {clonePlan ? (
              <Stack gap="xs">
                <Table
                  label="Clone plan"
                  columns={CLONE_COLUMNS}
                  rows={cloneRows}
                  maxHeight="sm"
                />
                {clonePlan.dryRun && !clonePlan.totalToCreate ? (clonePlan.rows[0]?.changedPanes ?? []).map((handle) => (
                  <Button key={handle} disabled={blocked} onPress={() => void handlePlanClone([handle])}>
                    {`Review ${handle}`}
                  </Button>
                )) : null}
                {[...clonePlan.rows.flatMap((r) => r.notes), ...clonePlan.warnings].map((note, idx) => (
                  <Text key={idx} size="xs" muted>
                    {note}
                  </Text>
                ))}
              </Stack>
            ) : null}
          </Stack>
        </Tab>

        <Tab value="setup" label="Setup" icon="settings">
          <Stack gap="sm">
            {diagnosticsCard(isBusy)}
            {status.install.support?.powerShellStartup ? (
              <Callout tone="neutral" title="PowerShell 7 startup">
                <Text size="sm">{status.install.support.reason}</Text>
                <Text size="xs">Install the hook, enable Auto restore and list trusted programs. Ordinary programs also require Restore CLI commands. Save from a new PowerShell 7 pane.</Text>
                <Text size="xs">{status.install.shells[0]?.rcPath}</Text>
              </Callout>
            ) : null}
            {status.install.support?.powerShellStartup ? wslSetupCard(isBusy, status) : null}
            {status.install.support && !status.install.support.installHook ? (
              <Callout tone="warning" title="Offline snapshots available">
                <Text size="sm">{status.install.support.reason}</Text>
                <Text size="xs">List, compare, pin and preview saved snapshots.</Text>
              </Callout>
            ) : null}
            <Card title="Shell hooks">
              <Stack gap="xs">
                <KeyValue
                  items={status.install.shells.map((s) => ({
                    label: s.shell,
                    value: s.state,
                    tone: s.state === 'installed' ? 'success' : s.state === 'missing' ? 'warning' : 'danger'
                  }))}
                />
                {status.install.shells.some((s) => s.state !== 'installed') ? (
                  <Stack gap="xs">
                    <Row gap="xs" align="center">
                      <Button
                        size="sm"
                        variant="solid"
                        disabled={isBusy || status.install.support?.installHook === false}
                        onPress={() => void handleInstallCli()}
                      >
                        {busy === 'install' ? 'Installing...' : status.install.support?.powerShellStartup
                          ? 'Install PowerShell 7 hook' : 'Install CLI & hook'}
                      </Button>
                    </Row>
                    {status.install.support?.installHook === false ? null : status.install.support?.powerShellStartup
                      ? <Code block>{'node .\\bin\\orca-revive.mjs install --shell pwsh --dry-run'}</Code>
                      : <Code block>orca-revive install</Code>}
                  </Stack>
                ) : null}
              </Stack>
            </Card>

            <Separator />

            <Card title="Configuration" description={status.config.path}>
              <Stack gap="xs">
                <KeyValue
                  items={[
                    { label: 'Source', value: status.config.exists && status.config.settingsKeys?.length
                      ? 'config.toml + Orca Settings' : status.config.source },
                    {
                      label: 'auto_save',
                      value: status.config.auto_save
                        ? status.config.interval_seconds ? `on · every ${status.config.interval_seconds}s` : 'on'
                        : 'off',
                      tone: status.config.auto_save ? 'success' : 'neutral'
                    },
                    {
                      label: 'auto_restore',
                      value: status.config.auto_restore ? 'on' : 'off',
                      tone: status.config.auto_restore ? 'success' : 'neutral'
                    },
                    {
                      label: 'Agent recovery',
                      value: !status.config.resume_agents || status.config.agent_restore_mode === 'orca' ? 'Orca managed' :
                        status.config.agent_restore_mode === 'manual' ? 'Manual only' : 'Fallback'
                    },
                    { label: 'retention', value: status.config.retention }
                  ]}
                />
                <Text size="sm">{status.config.restore_commands ? 'CLI command replay is on' : 'CLI command replay is off'}</Text>
                <Text size="xs" muted>{status.config.fileKeys?.includes('restore_commands')
                  ? 'Set restore_commands in config.toml. This overrides the Orca setting.'
                  : 'Change Restore CLI commands in Orca Settings → Revive. Agent recovery is separate.'}</Text>
                {status.config.restore_commands ? (
                  <Text size="xs">Saved commands can run project scripts and change files. Allow only trusted executables.</Text>
                ) : null}
                <Text size="sm">Capture exclusions</Text>
                <Text size="xs">{`${status.config.excludedRootCount ?? 0} roots · ${status.config.excludedPaneCount ?? 0} excluded · ${status.config.unknownPaneCount ?? 0} unverified`}</Text>
                <Text size="xs" muted>Set exclude_roots in your own config.toml. Old snapshots remain on disk. Review them in History before deleting.</Text>
                {status.config.fileKeys?.length ? (
                  <Text size="xs" muted>{`Set in config.toml · ${status.config.fileKeys.join(', ')}`}</Text>
                ) : null}
                {status.config.settingsKeys?.length ? (
                  <Text size="xs" muted>{`From Orca Settings · ${status.config.settingsKeys.join(', ')}`}</Text>
                ) : null}
                <Text size="xs" muted>
                  allowed_programs
                </Text>
                <Row gap="xs" wrap>
                  {status.config.allowed_programs.length > 0 ? (
                    status.config.allowed_programs.map((prog) => (
                      <Badge key={prog} tone="accent">
                        {prog}
                      </Badge>
                    ))
                  ) : (
                    <Badge tone="warning">none</Badge>
                  )}
                </Row>
              </Stack>
            </Card>
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
