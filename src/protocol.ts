// Shared panel <-> worker contract read by both src/panel.tsx and src/worker.ts.
import type { WslChange, WslInspect, WslSetup } from './core/wsl-setup'
export type { WslChange, WslInspect, WslSetup }
import type {
  ConfirmedPane,
  DiagnosticReport,
  MigrationReport,
  NamedSpace,
  RestoreMode,
  RestorePreviewResult,
  RestoreResult,
  SnapshotComparison,
  SnapshotPage,
  ReadinessReport,
  RecheckInput,
  RecheckResult,
  RecoveryStage,
  StagePlan,
  ReviveStatusResult,
  SupportSummary,
  SupportedShell
} from './core/types'

export type {
  ConfirmedPane,
  DiagnosticReport,
  MigrationReport,
  NamedSpace,
  RestoreMode,
  RestorePreviewResult,
  RestoreResult,
  SnapshotComparison,
  SnapshotPage,
  ReadinessReport,
  RecheckInput,
  RecheckResult,
  RecoveryStage,
  StagePlan,
  ReviveStatusResult,
  SupportSummary,
  SupportedShell
}

export type InstallSetupOutput = {
  binPath: string
  binAction: 'linked' | 'unchanged' | 'conflict' | 'direct'
  configCreated: boolean
  hooks: Array<{ shell: SupportedShell; rcPath: string; action: string }>
  status: ReviveStatusResult
}

declare module 'orca' {
  interface PluginRequests {
    'revive.wsl.inspect': { input: WslInspect; output: WslSetup }
    'revive.wsl.change': { input: WslChange; output: WslSetup }
    'revive.doctor.share': { output: SupportSummary }
    'revive.doctor': {
      output: DiagnosticReport
    }
    'revive.snapshots.page': {
      input: { cursor: string }
      output: SnapshotPage
    }
    'revive.status': {
      input: { snapshotId?: string } | undefined
      output: ReviveStatusResult
    }
    'revive.save': {
      output: { status: ReviveStatusResult; snapshotId: string; message: string }
    }
    'revive.snapshot.diff': {
      input: { fromId: string; toId: string }
      output: SnapshotComparison
    }
    'revive.snapshot.release': {
      input: { snapshotId: string }
      output: { status: ReviveStatusResult; released: string }
    }
    'revive.snapshot.pin': {
      input: { snapshotId: string; pinned: boolean }
      output: { snapshotId: string; pinned: boolean; status: ReviveStatusResult }
    }
    'revive.snapshot.delete': {
      input: { snapshotId: string }
      output: { deleted: boolean; deletedId: string | null; status: ReviveStatusResult }
    }
    'revive.preview': {
      input: { snapshotId?: string; mode?: RestoreMode; worktreeFilter?: string; paneKeys?: string[] } | undefined
      output: RestorePreviewResult
    }
    'revive.stages.plan': {
      input: { snapshotId: string; stages: RecoveryStage[] }
      output: StagePlan
    }
    'revive.restore': {
      input: {
        mode: RestoreMode
        snapshotId?: string
        worktreeFilter?: string
        paneKeys?: string[]
        expectedTargets?: ConfirmedPane[]
      }
      output: { result: RestoreResult; status: ReviveStatusResult }
    }
    'revive.recovery.recheck': { input: RecheckInput; output: RecheckResult }
    'revive.recovery.ack': {
      input: { generation: string }
      output: { status: ReviveStatusResult; acknowledged: string }
    }
    'revive.space.save': {
      input: { name: string; worktreeId?: string }
      output: { space: NamedSpace; status: ReviveStatusResult }
    }
    'revive.space.preview': {
      input: { name: string }
      output: RestorePreviewResult
    }
    'revive.space.open': {
      input: { name: string; targetWorktreeId?: string; newWorktreeName?: string; dryRun?: boolean; expectedPlanId?: string }
      output: { report: MigrationReport; status: ReviveStatusResult }
    }
    'revive.space.delete': {
      input: { name: string }
      output: { deleted: boolean; status: ReviveStatusResult }
    }
    'revive.clone.plan': {
      input: { paneHandles?: string[]; sourceWorktreeId?: string; targetWorktreeId?: string; newWorktreeName?: string }
      output: MigrationReport
    }
    'revive.clone.apply': {
      input: { paneHandles?: string[]; sourceWorktreeId?: string; targetWorktreeId?: string; newWorktreeName?: string; expectedPlanId?: string }
      output: { report: MigrationReport; status: ReviveStatusResult }
    }
    'revive.terminal.focus': {
      input: { terminalId: string }
      output: { focused: boolean }
    }
    'revive.install.setup': {
      input: { shell?: SupportedShell } | undefined
      output: InstallSetupOutput
    }
  }

  interface PluginPanelEvents {
    'revive.changed': ReviveStatusResult
  }
}
