// Shared panel <-> worker contract read by both src/panel.tsx and src/worker.ts.
import type {
  MigrationReport,
  NamedSpace,
  RestoreMode,
  RestorePreviewResult,
  RestoreResult,
  ReviveStatusResult,
  SupportedShell
} from './core/types'

export type {
  MigrationReport,
  NamedSpace,
  RestoreMode,
  RestorePreviewResult,
  RestoreResult,
  ReviveStatusResult,
  SupportedShell
}

export type InstallSetupOutput = {
  binPath: string
  binAction: 'linked' | 'unchanged' | 'conflict'
  configCreated: boolean
  hooks: Array<{ shell: SupportedShell; rcPath: string; action: string }>
  status: ReviveStatusResult
}

declare module 'orca' {
  interface PluginRequests {
    'revive.status': {
      input: { snapshotId?: string } | undefined
      output: ReviveStatusResult
    }
    'revive.save': {
      output: { status: ReviveStatusResult; snapshotId: string; message: string }
    }
    'revive.snapshot.delete': {
      input: { snapshotId: string }
      output: { deleted: boolean; deletedId: string | null; status: ReviveStatusResult }
    }
    'revive.preview': {
      input: { snapshotId?: string; mode?: RestoreMode; worktreeFilter?: string } | undefined
      output: RestorePreviewResult
    }
    'revive.restore': {
      input: { mode: RestoreMode; snapshotId?: string; worktreeFilter?: string }
      output: { result: RestoreResult; status: ReviveStatusResult }
    }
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
      input: { name: string; targetWorktreeId?: string; newWorktreeName?: string; dryRun?: boolean }
      output: { report: MigrationReport; status: ReviveStatusResult }
    }
    'revive.space.delete': {
      input: { name: string }
      output: { deleted: boolean; status: ReviveStatusResult }
    }
    'revive.clone.plan': {
      input: { sourceWorktreeId?: string; targetWorktreeId?: string; newWorktreeName?: string }
      output: MigrationReport
    }
    'revive.clone.apply': {
      input: { sourceWorktreeId?: string; targetWorktreeId?: string; newWorktreeName?: string }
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
