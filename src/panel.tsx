import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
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
import type { MigrationReport, ReviveStatusResult } from './protocol'

const activeTab = atom('activeTab', 'restore', { persist: 'plugin' })
const statusAtom = atom<ReviveStatusResult | null>('status', null)
const selectedSnapshotId = atom<string>('selectedSnapshotId', '')
const loadingAtom = atom<boolean>('loading', false)
const busyActionAtom = atom<string | null>('busyAction', null)
const noticeAtom = atom<{ tone: Tone; text: string } | null>('notice', null)
const errorAtom = atom<string | null>('error', null)
const confirmRelaunchAtom = atom<boolean>('confirmRelaunch', false)
const snapshotDeleteConfirmAtom = atom<string | null>('snapshotDeleteConfirm', null)

// Spaces tab state
const newSpaceNameAtom = atom<string>('newSpaceName', '')
const spaceWorkspaceAtom = atom<string>('spaceWorkspace', '')
const spaceDeleteConfirmAtom = atom<string | null>('spaceDeleteConfirm', null)

// Clone tab state
const cloneSourceAtom = atom<string>('cloneSource', '')
const cloneTargetModeAtom = atom<string>('cloneTargetMode', 'new')
const cloneTargetWsAtom = atom<string>('cloneTargetWs', '')
const cloneNewNameAtom = atom<string>('cloneNewName', '')
const clonePlanAtom = atom<MigrationReport | null>('clonePlan', null)

const PANE_COLUMNS: TableColumn[] = [
  { key: 'program', label: 'Program', width: 'sm' },
  { key: 'cwd', label: 'Folder', width: 'auto', minWidth: 'sm' },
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

function decisionLabel(decision: string): string {
  if (decision === 'will_relaunch') return 'will relaunch'
  if (decision === 'will_resume_agent') return 'will resume agent'
  if (decision === 'not_allowed') return 'not in allowed_programs'
  if (decision === 'pane_busy') return 'pane is busy'
  if (decision === 'pane_missing') return 'pane is gone'
  return 'nothing to relaunch'
}

function applyStatus(next: ReviveStatusResult): void {
  set(statusAtom, next)
  if (!read(selectedSnapshotId) && next.latest?.id) {
    set(selectedSnapshotId, next.latest.id)
  }
  if (!read(cloneSourceAtom) && next.workspaces.length > 0) {
    set(cloneSourceAtom, next.workspaces[0].id)
  }
  if (!read(cloneTargetWsAtom) && next.workspaces.length > 1) {
    set(cloneTargetWsAtom, next.workspaces[1].id)
  }
  const currentSpaceWs = read(spaceWorkspaceAtom)
  if (!currentSpaceWs || !next.workspaces.some((w) => w.id === currentSpaceWs)) {
    set(spaceWorkspaceAtom, next.focusedWorkspaceId ?? next.workspaces[0]?.id ?? '')
  }
}

async function refreshStatus(snapshotId?: string): Promise<void> {
  set(loadingAtom, true)
  set(errorAtom, null)
  try {
    const res = await plugin.request('revive.status', snapshotId ? { snapshotId } : undefined)
    applyStatus(res)
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(loadingAtom, false)
  }
}

async function handleSaveNow(): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'save')
  set(noticeAtom, null)
  set(errorAtom, null)
  try {
    const res = await plugin.request('revive.save')
    applyStatus(res.status)
    set(selectedSnapshotId, res.snapshotId)
    set(noticeAtom, { tone: 'success', text: res.message })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleDeleteSnapshot(snapshotId: string): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'snapshot-delete')
  set(snapshotDeleteConfirmAtom, null)
  set(errorAtom, null)
  set(noticeAtom, null)
  try {
    const res = await plugin.request('revive.snapshot.delete', { snapshotId })
    set(selectedSnapshotId, res.status.latest?.id ?? '')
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

async function handleRestore(mode: 'rehydrate' | 'restore'): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, mode)
  set(confirmRelaunchAtom, false)
  set(noticeAtom, null)
  set(errorAtom, null)
  try {
    const snapId = read(selectedSnapshotId)
    const res = await plugin.request(
      'revive.restore',
      snapId ? { mode, snapshotId: snapId } : { mode }
    )
    applyStatus(res.status)
    const tone: Tone = res.result.failed > 0 ? 'warning' : 'success'
    set(noticeAtom, {
      tone,
      text: `${mode === 'rehydrate' ? 'Relaunched' : 'Restored'} ${res.result.executed} pane(s), skipped ${res.result.skipped}, failed ${res.result.failed}.`
    })
  } catch (err) {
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

async function handleOpenSpace(name: string): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'space-open')
  set(errorAtom, null)
  set(noticeAtom, null)
  try {
    const status = read(statusAtom)
    const targetWorktreeId =
      read(spaceWorkspaceAtom) || status?.focusedWorkspaceId || status?.workspaces[0]?.id
    const res = await plugin.request(
      'revive.space.open',
      targetWorktreeId ? { name, targetWorktreeId } : { name }
    )
    applyStatus(res.status)
    set(noticeAtom, { tone: 'success', text: `Opened space "${name}".` })
  } catch (err) {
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

async function handlePlanClone(): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'clone-plan')
  set(errorAtom, null)
  set(noticeAtom, null)
  try {
    const mode = read(cloneTargetModeAtom)
    const sourceWorktreeId = read(cloneSourceAtom)
    const targetWorktreeId = mode === 'existing' ? read(cloneTargetWsAtom) : ''
    const newWorktreeName = mode === 'new' ? read(cloneNewNameAtom).trim() : ''
    const payload: {
      sourceWorktreeId?: string
      targetWorktreeId?: string
      newWorktreeName?: string
    } = {}
    if (sourceWorktreeId) payload.sourceWorktreeId = sourceWorktreeId
    if (targetWorktreeId) payload.targetWorktreeId = targetWorktreeId
    if (newWorktreeName) payload.newWorktreeName = newWorktreeName
    const report = await plugin.request('revive.clone.plan', payload)
    set(clonePlanAtom, report)
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleApplyClone(): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, 'clone-apply')
  set(errorAtom, null)
  set(noticeAtom, null)
  try {
    const mode = read(cloneTargetModeAtom)
    const sourceWorktreeId = read(cloneSourceAtom)
    const targetWorktreeId = mode === 'existing' ? read(cloneTargetWsAtom) : ''
    const newWorktreeName = mode === 'new' ? read(cloneNewNameAtom).trim() : ''
    const payload: {
      sourceWorktreeId?: string
      targetWorktreeId?: string
      newWorktreeName?: string
    } = {}
    if (sourceWorktreeId) payload.sourceWorktreeId = sourceWorktreeId
    if (targetWorktreeId) payload.targetWorktreeId = targetWorktreeId
    if (newWorktreeName) payload.newWorktreeName = newWorktreeName
    const res = await plugin.request('revive.clone.apply', payload)
    applyStatus(res.status)
    set(clonePlanAtom, res.report)
    set(noticeAtom, {
      tone: 'success',
      text: `Copied ${res.report.applied ?? 0} of ${res.report.totalToCreate} workspace(s).`
    })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleFocusPane(key: string): Promise<void> {
  const status = read(statusAtom)
  const row = status?.panes.find((p) => p.key === key)
  const terminalId = row?.targetHandle
  if (!terminalId) return
  try {
    await plugin.request('revive.terminal.focus', { terminalId })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  }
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
      text: `CLI ${res.binAction} at ${res.binPath} (${hookSummary}).`
    })
  } catch (err) {
    set(errorAtom, errorMessage(err))
  } finally {
    set(busyActionAtom, null)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('revive.changed', (next) => applyStatus(next)))
  void refreshStatus()
}

export default function Panel() {
  const status = read(statusAtom)
  const loading = read(loadingAtom)
  const busy = read(busyActionAtom)
  const notice = read(noticeAtom)
  const error = read(errorAtom)
  const tab = read(activeTab)
  const confirmRelaunch = read(confirmRelaunchAtom)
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
      </Stack>
    )
  }

  const actionableCount = status.panes.filter(
    (p) => p.decision === 'will_relaunch' || p.decision === 'will_resume_agent'
  ).length

  const paneRows: TableRow[] = status.panes.map((row) => ({
    key: row.key,
    cells: {
      program: row.agent ? `${row.program} (${row.agent})` : row.program,
      cwd: row.cwd,
      decision: decisionLabel(row.decision)
    }
  }))

  const spaceRows: TableRow[] = status.spaces.map((space) => ({
    key: space.slug,
    cells: {
      name: space.name,
      panes: space.paneCount,
      agents: space.agentPaneCount,
      saved: { type: 'relative', at: space.savedAtMs, format: 'short' }
    }
  }))

  const clonePlan = read(clonePlanAtom)
  const cloneRows: TableRow[] = (clonePlan?.rows ?? []).map((row) => ({
    key: row.id,
    cells: {
      source: row.sourceName,
      counts: `${row.tabCount}t / ${row.paneCount}p / ${row.agentCount}a`,
      action: row.reason ? `${row.action}: ${row.reason}` : row.action
    }
  }))

  const snapshotOptions = status.snapshots.map((s) => ({
    value: s.id,
    label: `${s.id.slice(0, 20)} (${s.commandPaneCount}/${s.paneCount} cmd)`
  }))

  const currentSnapshotId = read(selectedSnapshotId) || status.latest?.id || ''

  const workspaceOptions = status.workspaces.map((w) => ({
    value: w.id,
    label: w.name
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
          onPress={() => void refreshStatus(read(selectedSnapshotId) || undefined)}
        >
          Refresh
        </Button>
      </Row>

      {status.lockBusy ? (
        <Callout tone="warning" title="Operation in progress" icon="warning">
          <Text size="sm">Another orca-revive operation holds the session lock. Refresh in a moment.</Text>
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
        <Callout tone="danger" title="Interrupted recovery" icon="warning">
          <Stack gap="xs">
            <Text size="sm">
              A relaunch stopped in state "{status.recovery.pending.state}". Saves and restores wait until it is
              acknowledged.
            </Text>
            <Code>{status.recovery.pending.generation}</Code>
            <Row gap="xs">
              <Button
                size="sm"
                tone="danger"
                disabled={isBusy}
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
        onChange={(value) => set(activeTab, value)}
      >
        <Tab value="restore" label="Restore" icon="refresh">
          <Stack gap="sm">
            <Card
              title="Last snapshot"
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

                {snapshotOptions.length > 1 ? (
                  <Select
                    label="Snapshot history"
                    value={read(selectedSnapshotId)}
                    options={snapshotOptions}
                    disabled={isBusy}
                    onChange={(value) => {
                      set(snapshotDeleteConfirmAtom, null)
                      set(selectedSnapshotId, value)
                      void refreshStatus(value)
                    }}
                  />
                ) : null}

                {status.latest && currentSnapshotId ? (
                  <Row justify="end" gap="xs" align="center">
                    {read(snapshotDeleteConfirmAtom) === currentSnapshotId ? (
                      <>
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

            {paneRows.length > 0 ? (
              <Table
                label="Next start decisions"
                columns={PANE_COLUMNS}
                rows={paneRows}
                maxHeight="sm"
                onRowAction={({ key }) => void handleFocusPane(key)}
              />
            ) : (
              <EmptyState
                title="No panes in snapshot"
                description="Save a snapshot to preview which programs and agent conversations will revive."
                icon="terminal"
              />
            )}

            {confirmRelaunch ? (
              <Callout tone="warning" title="Confirm relaunch" icon="warning">
                <Stack gap="xs">
                  <Text size="sm">
                    {actionableCount} pane(s) will receive their relaunch command in their shell prompt. Make sure
                    those prompts have no unsent text.
                  </Text>
                  <Row gap="xs" justify="end">
                    <Button
                      size="sm"
                      variant="outline"
                      onPress={() => set(confirmRelaunchAtom, false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="solid"
                      tone="accent"
                      disabled={isBusy || actionableCount === 0}
                      onPress={() => void handleRestore('rehydrate')}
                    >
                      Confirm Relaunch
                    </Button>
                  </Row>
                </Stack>
              </Callout>
            ) : (
              <Row gap="xs" justify="end" wrap>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isBusy || Boolean(status.recovery.pending)}
                  onPress={() => void handleSaveNow()}
                >
                  {busy === 'save' ? 'Saving...' : 'Save now'}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isBusy || Boolean(status.recovery.pending) || paneRows.length === 0}
                  onPress={() => void handleRestore('restore')}
                >
                  {busy === 'restore' ? 'Restoring...' : 'Restore missing'}
                </Button>
                <Button
                  size="sm"
                  variant="solid"
                  disabled={isBusy || Boolean(status.recovery.pending) || actionableCount === 0}
                  onPress={() => set(confirmRelaunchAtom, true)}
                >
                  Relaunch idle panes
                </Button>
              </Row>
            )}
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
                onChange={(value) => set(spaceWorkspaceAtom, value)}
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
                          disabled={isBusy}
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
                onChange={(value) => set(cloneNewNameAtom, value)}
              />
            ) : workspaceOptions.length > 0 ? (
              <Select
                label="Target workspace"
                value={read(cloneTargetWsAtom)}
                options={workspaceOptions}
                disabled={isBusy}
                onChange={(value) => set(cloneTargetWsAtom, value)}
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
                disabled={isBusy || !clonePlan || clonePlan.totalToCreate === 0}
                onPress={() => void handleApplyClone()}
              >
                {busy === 'clone-apply'
                  ? 'Copying...'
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
                {clonePlan.rows.flatMap((r) => r.notes).map((note, idx) => (
                  <Text key={idx} size="xs" muted>
                    Note: {note}
                  </Text>
                ))}
              </Stack>
            ) : null}
          </Stack>
        </Tab>

        <Tab value="setup" label="Setup" icon="settings">
          <Stack gap="sm">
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
                        disabled={isBusy}
                        onPress={() => void handleInstallCli()}
                      >
                        {busy === 'install' ? 'Installing...' : 'Install CLI & hook'}
                      </Button>
                    </Row>
                    <Code block>orca-revive install</Code>
                  </Stack>
                ) : null}
              </Stack>
            </Card>

            <Separator />

            <Card title="Configuration" description={status.config.path}>
              <Stack gap="xs">
                <KeyValue
                  items={[
                    { label: 'Source', value: status.config.source },
                    {
                      label: 'auto_save',
                      value: status.config.auto_save ? 'on' : 'off',
                      tone: status.config.auto_save ? 'success' : 'neutral'
                    },
                    {
                      label: 'auto_restore',
                      value: status.config.auto_restore ? 'on' : 'off',
                      tone: status.config.auto_restore ? 'success' : 'neutral'
                    },
                    {
                      label: 'resume_agents',
                      value: status.config.resume_agents ? 'on' : 'off'
                    },
                    { label: 'retention', value: status.config.retention }
                  ]}
                />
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
