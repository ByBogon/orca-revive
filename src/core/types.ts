export type SupportedShell = 'zsh' | 'bash' | 'fish'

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

export type AgentLauncherRule = {
  agent: string
  executable: string
  match_env: Record<string, string>
}

export type ReviveConfig = {
  auto_restore: boolean
  auto_save: boolean
  debounce_ms: number
  settle_ms: number
  timeout_ms: number
  retention: number
  interval_seconds: number
  allowed_programs: string[]
  match_program_basename: boolean
  resume_agents: boolean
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

export type SavedPaneRecord = {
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
  | 'not_allowed'
  | 'pane_busy'
  | 'pane_missing'
  | 'nothing_to_relaunch'

export type PanePreviewRow = {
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

export type RestorePreviewResult = {
  snapshotId: string | null
  createdAt: string | null
  mode: RestoreMode
  rows: PanePreviewRow[]
  counts: {
    total: number
    willRelaunch: number
    willResumeAgent: number
    notAllowed: number
    paneBusy: number
    paneMissing: number
    nothingToRelaunch: number
  }
}

export type JournalTargetOutcome = {
  targetKey: string
  handle?: string
  worktreeId: string
  command?: string
  status: 'planned' | 'sent' | 'created' | 'skipped' | 'failed'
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
}

export type RecoveryJournal = {
  schemaVersion: 1
  pending: PendingRecovery | null
  claims: Record<string, { claimedAt: string; panes: Record<string, string> }>
  acknowledgedHistory: AcknowledgedRecovery[]
}

export type MigrationLedgerEntry = {
  sourceKey: string
  sourceWorktreeId: string
  targetWorktreeId: string
  targetName: string
  fingerprint: string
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
  notes: string[]
}

export type MigrationReport = {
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

export type HookInstallStatus = {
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
}

export type PaneHookRecord = {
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
  path: string
  exists: boolean
  source: 'file' | 'defaults' | 'settings'
  auto_save: boolean
  auto_restore: boolean
  resume_agents: boolean
  match_program_basename: boolean
  retention: number
  allowed_programs: string[]
  agent_launchers: AgentLauncherRule[]
}

export type LiveWorkspaceSummary = {
  id: string
  name: string
  path: string
  branch: string | null
  projectId?: string | null
  project?: string | null
  hostId?: string | null
  kind: 'worktree' | 'folder'
  terminalCount: number
}

export type ReviveStatusResult = {
  latest: {
    id: string
    createdAt: string
    createdAtMs: number
    runtimeId: string
    trigger: SnapshotTrigger
    summary: SnapshotSummary
  } | null
  snapshots: {
    id: string
    createdAt: string
    createdAtMs: number
    trigger: SnapshotTrigger
    paneCount: number
    commandPaneCount: number
    agentPaneCount: number
  }[]
  panes: PanePreviewRow[]
  recovery: {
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
  runtimeId: string
  daemonGenerationId?: string
  liveProcesses?: DetectedLiveProcess[]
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
  executed: number
  skipped: number
  failed: number
  outcomes: JournalTargetOutcome[]
}
