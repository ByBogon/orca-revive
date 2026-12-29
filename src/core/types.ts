export type SupportedShell = 'zsh' | 'bash' | 'fish' | 'pwsh'

export type SupportedAgent =
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'omp'
  | 'pi'
  | 'opencode'
  | 'opencode2'
  | 'copilot'
  | 'cursor'
  | 'cursor-agent'
  | 'antigravity'

export type SnapshotTrigger = 'manual' | 'autosave' | 'hook' | 'timer'

export type RestoreMode = 'rehydrate' | 'restore' | 'recreate'
export type AgentRestoreMode = 'orca' | 'fallback' | 'manual'

export type AgentLauncherRule = {
  agent: string
  executable: string
  match_env: Record<string, string>
}

export type ReviveConfig = {
  exclude_roots: string[]
  auto_restore: boolean
  restore_commands: boolean
  auto_save: boolean
  debounce_ms: number
  settle_ms: number
  timeout_ms: number
  retention: number
  interval_seconds: number
  allowed_programs: string[]
  match_program_basename: boolean
  resume_agents: boolean
  agent_restore_mode: AgentRestoreMode
  agent_extra_args: Record<string, string[]>
  agent_launchers: AgentLauncherRule[]
}

export type CapturedAgentInfo = {
  agent: string
  sessionId: string
  source: 'orca-live' | 'orca-history' | 'argv' | 'hook' | 'session-file'
  launcherExecutable?: string
  profileDir?: string
  profileExplicit?: boolean
  title?: string
}

export type WslContext = {
  distro: string
  uid: string
  shell: 'bash' | 'zsh' | 'fish'
  installId: string
  boot: string
}

export type SavedPaneRecord = {
  wsl?: WslContext
  handle: string
  ptyId?: string
  incarnationId?: string
  worktreeId: string
  worktreePath: string
  workspaceName?: string
  branch?: string | null
  tabId?: string
  tabTitle?: string
  leafId?: string
  paneIndex: number
  title?: string
  cwd: string
  isIdleShell: boolean
  executable?: string
  argv?: string[]
  command?: string
  agent?: CapturedAgentInfo
  capturedAt: string
  retainedFromPrevious?: boolean
  /** Automatic captures may inherit an acknowledged, unresolved recovery. */
  autoRestoreBlocked?: boolean
}

export type VisualLayoutNode =
  | {
      type: 'group'
      groupId?: string
      activeTabId?: string
      tabs: VisualLayoutTab[]
    }
  | {
      type: 'split'
      direction: 'horizontal' | 'vertical'
      ratio?: number
      first: VisualLayoutNode
      second: VisualLayoutNode
    }
  | {
      type: 'terminal'
      handle?: string
      tabId?: string
      leafId?: string
      title?: string
      connected?: boolean
      active?: boolean
    }

export type VisualLayoutTab = {
  tabId?: string
  title?: string
  activeLeafId?: string
  panes: VisualLayoutNode
}

export type SavedWorkspaceRecord = {
  worktreeId: string
  rawWorktreeId?: string
  worktreePath: string
  name: string
  projectId?: string | null
  project?: string | null
  branch: string | null
  hostId?: string | null
  kind?: 'worktree' | 'folder'
  layout?: VisualLayoutNode | null
  panes: SavedPaneRecord[]
}

export type SnapshotSummary = {
  workspaceCount: number
  paneCount: number
  commandPaneCount: number
  agentPaneCount: number
}

export type ReviveSnapshot = {
  pinned?: boolean
  schemaVersion: 1
  id: string
  createdAt: string
  createdAtMs: number
  runtimeId: string
  trigger: SnapshotTrigger
  workspaces: SavedWorkspaceRecord[]
  summary: SnapshotSummary
}

export type NamedSpace = {
  schemaVersion: 1
  name: string
  slug: string
  savedAt: string
  savedAtMs: number
  sourceWorktreeId: string
  workspace: SavedWorkspaceRecord
}

export type PaneRestoreDecision =
  | 'will_relaunch'
  | 'will_resume_agent'
  | 'manual_only'
  | 'not_allowed'
  | 'pane_busy'
  | 'pane_missing'
  | 'nothing_to_relaunch'

export type LocationState = 'same' | 'branch_changed' | 'path_changed' | 'host_changed' | 'missing' | 'unknown'
export type DirectoryState = 'present' | 'missing' | 'unknown'
export type RecoveryLocation = { hostId: string; path: string; branch: string | null; bootId: string }

export type PanePreviewRow = {
  observedAt?: string
  location?: RecoveryLocation
  locationState?: LocationState
  destinationUnavailable?: boolean
  autoRestoreBlocked?: boolean
  requiresSelection?: boolean
  recoveryState?: 'running' | 'managed' | 'queued' | 'unverified' | 'failed'
  focusHandle?: string
  key: string
  handle: string
  ptyId?: string
  worktreeId: string
  workspaceName: string
  tabTitle?: string
  cwd: string
  program: string
  agent?: string
  sessionId?: string
  command?: string
  decision: PaneRestoreDecision
  reason: string
  targetHandle?: string
  targetPtyId?: string
}

export type RecoveryStage = { id: string; paneKeys: string[]; mode: 'rehydrate' | 'restore' }
export type StagePlan = { snapshotId: string; stages: RecoveryStage[]; rows: PanePreviewRow[] }

export type ConfirmedPane = Pick<PanePreviewRow, 'key' | 'command' | 'targetHandle' | 'targetPtyId' | 'requiresSelection' | 'location'>

export type RestorePreviewResult = {
  snapshotId: string | null
  createdAt: string | null
  mode: RestoreMode
  rows: PanePreviewRow[]
  counts: {
    total: number
    willRelaunch: number
    willResumeAgent: number
    manualOnly: number
    notAllowed: number
    paneBusy: number
    paneMissing: number
    nothingToRelaunch: number
  }
}

export type JournalTargetOutcome = {
  targetKey: string
  handle?: string
  ptyId?: string
  worktreeId: string
  command?: string
  status: 'planned' | 'sent' | 'created' | 'skipped' | 'failed'
  verification?: 'verified' | 'unverified' | 'failed'
  detail?: string
  updatedAt: string
}

export type PendingRecovery = {
  generation: string
  mode: RestoreMode | 'space-open' | 'clone' | 'hook-rehydrate'
  state: 'in_progress' | 'partial' | 'interrupted'
  startedAt: string
  runtimeId: string
  snapshotId?: string
  targets: JournalTargetOutcome[]
}

export type AcknowledgedRecovery = {
  generation: string
  mode: PendingRecovery['mode']
  state: PendingRecovery['state']
  startedAt: string
  acknowledgedAt: string
  targetCount: number
  snapshotId?: string
  targetKeys?: string[]
}

export type RecheckInput = { snapshotId: string; paneKey: string; observedAt: string }
export type RecheckResult = {
  state: 'confirmed' | 'elsewhere' | 'queued' | 'unverified' | 'failed' | 'stale'
  reasonCode: string
  focusHandle?: string
}

export type LaunchObservation = {
  superseded?: boolean
  snapshotId?: string
  paneKey?: string
  state: 'queued' | 'unverified' | 'verified' | 'failed'
  handle: string
  ptyId?: string
  updatedAt: string
}

export type RecoveryReport = {
  generation: string
  mode: PendingRecovery['mode']
  startedAt: string
  finishedAt: string
  outcome: 'complete' | 'partial' | 'acknowledged'
  verified: number
  unverified: number
  failed: number
  skipped: number
  notAttempted: number
}

export type RecoveryJournal = {
  reports?: RecoveryReport[]
  reportsWarning?: string
  schemaVersion: 1
  pending: PendingRecovery | null
  claims: Record<string, {
    claimedAt: string
    panes: Record<string, string>
    launches?: Record<string, LaunchObservation>
  }>
  acknowledgedHistory: AcknowledgedRecovery[]
}

export type MigrationLedgerEntry = {
  sourceKey: string
  sourceWorktreeId: string
  targetWorktreeId: string
  targetName: string
  fingerprint: string
  layoutFingerprint?: string
  /** Digest per source pane. Null means that a shell opened without a command. */
  launchFingerprints?: (string | null)[]
  copiedAt: string
  tabCount: number
  paneCount: number
  agentCount: number
}

export type MigrationLedger = {
  schemaVersion: 1
  entries: Record<string, MigrationLedgerEntry>
}

export type MigrationPlanRow = {
  id: string
  sourceWorktreeId: string
  sourceName: string
  tabCount: number
  paneCount: number
  agentCount: number
  action: 'create' | 'unchanged' | 'skip'
  reason?: string
  existingTargetId?: string
  changedPanes?: string[]
  selectedPanes?: string[]
  notes: string[]
}

export type MigrationReport = {
  planId?: string
  sourceWorktreeId: string
  targetWorktreeId?: string
  targetName?: string
  newWorktree?: boolean
  dryRun: boolean
  rows: MigrationPlanRow[]
  warnings: string[]
  applied: number | null
  totalToCreate: number
  createdWorktreeId?: string
  createdTerminals?: string[]
}

export type HookFileStatus = {
  shell: SupportedShell
  rcPath: string
  state: 'installed' | 'missing' | 'update_needed' | 'unreadable'
  detail?: string
}

export type PlatformSupport = {
  /** The shell itself can request a launch before reading its first line. */
  powerShellStartup?: boolean
  offlineSnapshots: boolean
  inspectProcesses: boolean
  installHook: boolean
  sendShellCommand: boolean
  reason: string
}

export type HookInstallStatus = {
  support?: PlatformSupport
  shells: HookFileStatus[]
  binPath: string | null
}

export type ObservedAgentSession = {
  terminalId: string
  workspaceId: string | null
  agent?: string | null
  sessionId?: string | null
  title?: string | null
  state?: string | null
  updatedAt: number
  /** Set only while combining local state with a fresh runtime observation. */
  cached?: boolean
}

export type PaneHookRecord = {
  shell?: 'pwsh'
  wsl?: WslContext
  handle: string
  paneKey?: string
  ptyId?: string
  shellPid?: number
  worktreeId?: string
  cwd: string
  state: 'running' | 'idle'
  executable?: string
  argv?: string[]
  command?: string
  agent?: string
  sessionId?: string
  envHints?: Record<string, string>
  exitCode?: number | null
  startedAt?: string
  updatedAt: string
  runtimeId?: string
}

export type ReviveConfigSummary = {
  excludedRootCount?: number
  excludedPaneCount?: number
  unknownPaneCount?: number
  path: string
  exists: boolean
  source: 'file' | 'defaults' | 'settings'
  fileKeys?: string[]
  settingsKeys?: string[]
  error?: string
  auto_save: boolean
  interval_seconds?: number
  auto_restore: boolean
  restore_commands: boolean
  resume_agents: boolean
  agent_restore_mode?: AgentRestoreMode
  match_program_basename: boolean
  retention: number
  allowed_programs: string[]
  agent_launchers: AgentLauncherRule[]
}

export type LiveWorkspaceSummary = {
  id: string
  rawId?: string
  name: string
  path: string
  branch: string | null
  projectId?: string | null
  project?: string | null
  hostId?: string | null
  kind: 'worktree' | 'folder'
  terminalCount: number
}

export type ReadinessState = 'candidate' | 'manual' | 'managed' | 'blocked'
export type PolicyReason = 'allowed' | 'idle' | 'invalid_session' | 'invalid_profile' | 'managed' |
  'agents_disabled' | 'commands_disabled' | 'not_allowed' | 'raw_agent' | 'unsafe_input'
export type ReadinessReason = PolicyReason | 'config' | 'pending' | 'unsupported' | 'missing' | 'host_changed' |
  'path_changed' | 'unknown' | 'branch_changed' | 'new_tab' | 'selected' | 'manual_agent' | 'auto_off' |
  'acknowledged' | 'duplicate' | 'destination_unavailable'
export type ReadinessReport = {
  snapshotId: string
  scope: 'latest' | 'selected'
  rows: Array<{ key: string; state: ReadinessState; reasonCode: ReadinessReason; nextAction: string }>
  counts: Record<ReadinessState, number>
}

export type SnapshotProtection = { protectedId: string; protectionReason: 'empty' | 'large_drop'; warning?: string }

export type SnapshotListItem = {
  pinned?: boolean
  id: string
  createdAt: string
  createdAtMs: number
  trigger: SnapshotTrigger
  paneCount: number
  commandPaneCount: number
  agentPaneCount: number
}
export type SnapshotPage = { items: SnapshotListItem[]; nextCursor: string | null }

export type ReviveStatusResult = {
  statusSequence?: number
  bootId?: string
  protection?: SnapshotProtection
  readiness?: ReadinessReport
  snapshotWarning?: string
  latest: {
    pinned?: boolean
    id: string
    createdAt: string
    createdAtMs: number
    runtimeId: string
    trigger: SnapshotTrigger
    summary: SnapshotSummary
  } | null
  snapshots: SnapshotListItem[]
  nextCursor?: string | null
  panes: PanePreviewRow[]
  recovery: {
    reports?: RecoveryReport[]
    reportsWarning?: string
    error?: string
    pending: PendingRecovery | null
    acknowledgedCount: number
  }
  config: ReviveConfigSummary
  install: HookInstallStatus
  spaces: {
    name: string
    slug: string
    savedAt: string
    savedAtMs: number
    sourceWorktreeId: string
    paneCount: number
    commandPaneCount: number
    agentPaneCount: number
  }[]
  workspaces: LiveWorkspaceSummary[]
  focusedWorkspaceId?: string | null
  runtimeId: string | null
  lockBusy: boolean
}

export type LockBusyResponse = {
  status: 'operation_in_progress'
  holder?: {
    pid: number
    startedAt: string
    operation: string
  }
}

export type LiveTerminalRecord = {
  /** Distro verified from Orca's public environment metadata for a managed WSL host. */
  wslDistro?: string
  /** The shell/CLI may use the raw worktree id where the plugin uses identity:<key>. */
  rawWorktreeId?: string
  handle: string
  ptyId?: string
  incarnationId?: string
  orphaned?: boolean
  worktreeId: string
  worktreePath: string
  branch?: string | null
  tabId?: string
  leafId?: string
  title?: string
  connected?: boolean
  writable?: boolean
  agentIdentity?: string | null
  verdict?: string
  executionHostId?: string | null
}

export type ProcessTableEntry = {
  pid: number
  ppid: number
  pgid: number
  tpgid: number
  tty: string
  stat: string
  comm: string
  args: string
  cwd?: string
}

export type DetectedLiveProcess = {
  handle?: string
  paneKey?: string
  ptyId?: string
  worktreeId?: string
  tty: string
  shellPid: number
  shellPgid: number
  tpgid: number
  isIdle: boolean
  isStartup: boolean
  foregroundPid?: number
  foregroundStartedAtMs?: number
  executable?: string
  argv?: string[]
  command?: string
  cwd?: string
  envHints?: Record<string, string>
}

export type RuntimeStateSnapshot = {
  /** Optional local filesystem adapter for runtimes backed by a virtual filesystem. */
  inspectDirectory?: (path: string) => DirectoryState
  runtimeId: string
  daemonGenerationId?: string
  liveProcesses?: DetectedLiveProcess[]
  agentListIncomplete?: boolean
  /** Duplicate suppression only. These are never attached to a saved terminal. */
  detachedAgents?: Array<{ agent: string | null; sessionId: string }>
  workspaces: LiveWorkspaceSummary[]
  terminals: LiveTerminalRecord[]
  visualLayouts: Array<{
    worktreeId: string
    worktreePath: string
    root: VisualLayoutNode
  }>
  observedAgents: ObservedAgentSession[]
  historySessions: Array<{
    sessionId: string
    agent: string
    title: string
    workspaceId: string | null
    branch: string | null
    updatedAt: number
    running: boolean
  }>
}

export type RestoreResult = {
  mode: RestoreMode
  generation: string
  snapshotId: string
  /** Accepted sends and tab creations, retained for older JSON clients. */
  executed: number
  verified: number
  unverified: number
  skipped: number
  failed: number
  outcomes: JournalTargetOutcome[]
}

export type SnapshotChange = {
  worktreeId: string
  workspaceName: string
  change: 'added' | 'removed' | 'changed'
  fields: string[]
}

export type SnapshotComparison = {
  fromId: string
  toId: string
  counts: { added: number; removed: number; changed: number; unchanged: number }
  workspaces: SnapshotChange[]
  panes: (SnapshotChange & { handle: string })[]
  warnings: string[]
}

export type DiagnosticCheck = {
  id: string
  level: 'ok' | 'warning' | 'error'
  message: string
  hint?: string
}

export type DiagnosticReport = {
  checks: DiagnosticCheck[]
  counts: Record<DiagnosticCheck['level'], number>
}

export type SupportSummary = {
  version: string
  os: string
  nodeMajor: number
  support: Omit<PlatformSupport, 'reason'>
  checks: Pick<DiagnosticCheck, 'id' | 'level'>[]
  latest?: Pick<RecoveryReport, 'verified' | 'unverified' | 'skipped' | 'failed' | 'notAttempted'>
}
