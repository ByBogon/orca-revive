import type { JsonValue } from 'orca'
import { defineCheck } from 'orca/testing'

const NOW = 1798290000000

const BASE_CONFIG = {
  path: '~/.config/orca-revive/config.toml',
  exists: true,
  source: 'file' as const,
  auto_save: true,
  interval_seconds: 900,
  auto_restore: true,
  restore_commands: true,
  resume_agents: true,
  agent_restore_mode: 'fallback',
  match_program_basename: true,
  retention: 10,
  allowed_programs: ['ssh', 'top', 'claude', 'codex', 'omp'],
  agent_launchers: []
}

const BASE_INSTALL = {
  binPath: '/usr/local/bin/orca-revive',
  shells: [
    { shell: 'zsh' as const, rcPath: '~/.zshrc', state: 'installed' as const },
    { shell: 'bash' as const, rcPath: '~/.bashrc', state: 'missing' as const },
    { shell: 'fish' as const, rcPath: '~/.config/fish/config.fish', state: 'missing' as const }
  ]
}

const BASE_WORKSPACES = [
  {
    id: 'repo::/projects/app',
    name: 'app-main',
    path: '/projects/app',
    branch: 'refs/heads/main',
    projectId: 'repo',
    project: 'app',
    kind: 'worktree' as const,
    terminalCount: 3
  },
  {
    id: 'repo::/projects/app-feat',
    name: 'feature-auth',
    path: '/projects/app-feat',
    branch: 'refs/heads/feature/auth',
    projectId: 'repo',
    project: 'app',
    kind: 'worktree' as const,
    terminalCount: 1
  }
]

const READY_PANES = [
  {
    key: 'repo::/projects/app::term_1',
    handle: 'term_1',
    worktreeId: 'repo::/projects/app',
    workspaceName: 'app-main',
    tabTitle: 'Claude',
    cwd: '/projects/app',
    program: 'claude',
    agent: 'claude',
    sessionId: 'sess-claude-001',
    command: 'claude --resume sess-claude-001',
    decision: 'will_resume_agent' as const,
    reason: 'resume claude session sess-claude-',
    targetHandle: 'term_1'
  },
  {
    key: 'repo::/projects/app::term_2',
    handle: 'term_2',
    worktreeId: 'repo::/projects/app',
    workspaceName: 'app-main',
    tabTitle: 'Logs',
    cwd: '/projects/app',
    program: 'ssh',
    command: 'ssh staging',
    decision: 'will_relaunch' as const,
    reason: 'relaunch ssh',
    targetHandle: 'term_2'
  },
  {
    key: 'repo::/projects/app::term_3',
    handle: 'term_3',
    worktreeId: 'repo::/projects/app',
    workspaceName: 'app-main',
    tabTitle: 'Unlisted',
    cwd: '/projects/app',
    program: 'custom-script',
    command: 'custom-script --flag',
    decision: 'not_allowed' as const,
    reason: '"custom-script" is not in allowed_programs'
  }
]

export default defineCheck({
  empty: {
    theme: 'dark',
    storage: {
      __check_fixture__: {
        status: {
          latest: null,
          snapshots: [],
          panes: [],
          recovery: { pending: null, acknowledgedCount: 0 },
          config: { ...BASE_CONFIG, exists: false, source: 'defaults', auto_save: false, auto_restore: false, restore_commands: false, allowed_programs: [] },
          install: {
            binPath: null,
            shells: BASE_INSTALL.shells.map((s) => ({ ...s, state: 'missing' }))
          },
          spaces: [],
          workspaces: BASE_WORKSPACES,
          runtimeId: 'rt-check',
          lockBusy: false
        }
      }
    }
  },
  readyWithSnapshot: {
    theme: 'dark',
    storage: {
      __check_fixture__: {
        status: {
          latest: {
            id: 'snap-2026-12-27-001', pinned: true,
            createdAt: new Date(NOW - 300_000).toISOString(),
            createdAtMs: NOW - 300_000,
            runtimeId: 'rt-check',
            trigger: 'manual',
            summary: {
              workspaceCount: 2,
              paneCount: 3,
              commandPaneCount: 3,
              agentPaneCount: 1
            }
          },
          readiness: {
            snapshotId: 'snap-2026-12-27-001', scope: 'latest',
            counts: { candidate: 2, manual: 1, managed: 0, blocked: 0 },
            rows: READY_PANES.map((pane, i) => ({
              key: i === 2 ? BASE_WORKSPACES[1].id + '::term_3' : pane.key,
              state: i === 2 ? 'manual' : 'candidate', reasonCode: i === 2 ? 'new_tab' : 'allowed',
              nextAction: i === 2 ? 'Use Restore missing to open a tab after restart.' : 'Eligible if this pane returns idle.'
            }))
          },
          snapshots: [
            {
              id: 'snap-2026-12-27-001', pinned: true,
              createdAt: new Date(NOW - 300_000).toISOString(),
              createdAtMs: NOW - 300_000,
              trigger: 'manual',
              paneCount: 3,
              commandPaneCount: 3,
              agentPaneCount: 1
            },
            {
              id: 'snap-2026-12-26-000',
              createdAt: new Date(NOW - 86_400_000).toISOString(),
              createdAtMs: NOW - 86_400_000,
              trigger: 'timer',
              paneCount: 2,
              commandPaneCount: 1,
              agentPaneCount: 0
            }
          ],
          panes: [
            { ...READY_PANES[0], decision: 'pane_busy', recoveryState: 'running', reason: 'agent session already running in Orca' },
            { ...READY_PANES[1], decision: 'manual_only', recoveryState: 'unverified', requiresSelection: true, observedAt: new Date(NOW).toISOString(),
              reason: 'Check this terminal before retrying.' },
            { ...READY_PANES[2], worktreeId: BASE_WORKSPACES[1].id, workspaceName: BASE_WORKSPACES[1].name,
              cwd: BASE_WORKSPACES[1].path, key: BASE_WORKSPACES[1].id + '::term_3',
              program: 'top', command: 'top', decision: 'pane_missing', reason: 'pane is gone' }
          ],
          recovery: { pending: null, acknowledgedCount: 1 },
          config: BASE_CONFIG,
          install: BASE_INSTALL,
          spaces: [
            {
              name: 'backend-dev',
              slug: 'backend-dev',
              savedAt: new Date(NOW - 3_600_000).toISOString(),
              savedAtMs: NOW - 3_600_000,
              sourceWorktreeId: 'repo::/projects/app',
              paneCount: 3,
              commandPaneCount: 2,
              agentPaneCount: 1
            }
          ],
          workspaces: BASE_WORKSPACES,
          runtimeId: 'rt-check',
          lockBusy: false
        }
      } as unknown as JsonValue
    }
  },
  pendingRecovery: {
    theme: 'light',
    storage: {
      __check_fixture__: {
        status: {
          latest: {
            id: 'snap-2026-12-27-001',
            createdAt: new Date(NOW - 600_000).toISOString(),
            createdAtMs: NOW - 600_000,
            runtimeId: 'rt-check',
            trigger: 'autosave',
            summary: {
              workspaceCount: 2,
              paneCount: 3,
              commandPaneCount: 3,
              agentPaneCount: 1
            }
          },
          snapshots: [],
          panes: [READY_PANES[0], { ...READY_PANES[1], recoveryState: 'failed' }, READY_PANES[2]],
          recovery: {
            pending: {
              generation: 'gen-2026-12-27-abc123',
              mode: 'rehydrate',
              state: 'partial',
              startedAt: new Date(NOW - 120_000).toISOString(),
              runtimeId: 'rt-check',
              targets: [
                { targetKey: 'repo::/projects/app::term_1', handle: 'term_1', worktreeId: 'repo::/projects/app',
                  status: 'sent', verification: 'verified', updatedAt: new Date(NOW - 119_000).toISOString() },
                { targetKey: 'repo::/projects/app::term_2', handle: 'term_2', worktreeId: 'repo::/projects/app',
                  status: 'failed', updatedAt: new Date(NOW - 118_000).toISOString() }
              ]
            },
            acknowledgedCount: 0
          },
          config: BASE_CONFIG,
          install: BASE_INSTALL,
          spaces: [],
          workspaces: BASE_WORKSPACES,
          runtimeId: 'rt-check',
          lockBusy: false
        }
      } as unknown as JsonValue
    }
  },
  setupDiagnostics: {
    theme: 'dark',
    persisted: { plugin: { activeTab: 'setup' } },
    storage: {
      __check_fixture__: {
        wsl: {
          distros: [{ name: 'Ubuntu', running: true, isDefault: true }, { name: 'Debian', running: false, isDefault: false }],
          distro: 'Ubuntu', uid: '1000', connection: 'ready', message: 'Connected to Windows Node.js through WSL2.',
          loginShell: 'bash', shells: [
            { shell: 'bash', available: true, state: 'installed', rcPath: '/tmp/fixture/.bashrc', revision: 'a'.repeat(64),
              last: { code: 'typing', at: 1798000000000, message: 'Pending keyboard input was preserved. The program was not started.' } },
            { shell: 'zsh', available: true, state: 'missing', rcPath: '/tmp/fixture/.zshrc', revision: 'b'.repeat(64) }
          ]
        },
        status: {
          latest: null,
          snapshots: [],
          panes: [],
          snapshotWarning: 'Latest snapshot is damaged. Automatic actions are paused.',
          recovery: { pending: null, acknowledgedCount: 0 },
          config: {
            ...BASE_CONFIG, auto_restore: false, restore_commands: false, allowed_programs: [],
            fileKeys: ['auto_restore', 'allowed_programs'], settingsKeys: ['auto_save']
          },
          install: {
            ...BASE_INSTALL,
            binPath: 'D:\\Revive Project\\bin\\orca-revive.mjs',
            shells: [{ shell: 'pwsh', state: 'missing', rcPath: 'Documents/PowerShell/Microsoft.PowerShell_profile.ps1' }],
            support: { offlineSnapshots: true, installHook: true, inspectProcesses: false, sendShellCommand: false,
              powerShellStartup: true, reason: 'Windows uses the PowerShell 7 hook at the first prompt.' }
          },
          spaces: [],
          workspaces: BASE_WORKSPACES,
          runtimeId: 'rt-check',
          lockBusy: false
        }
      } as unknown as JsonValue
    }
  },
  cloneAndSpaces: {
    theme: 'light',
    persisted: { plugin: { activeTab: 'spaces' } },
    storage: {
      __check_fixture__: {
        status: {
          latest: null,
          snapshots: [],
          panes: READY_PANES,
          recovery: { pending: null, acknowledgedCount: 0 },
          config: BASE_CONFIG,
          install: BASE_INSTALL,
          spaces: [
            {
              name: 'api-stack',
              slug: 'api-stack',
              savedAt: new Date(NOW - 1_800_000).toISOString(),
              savedAtMs: NOW - 1_800_000,
              sourceWorktreeId: 'repo::/projects/app',
              paneCount: 4,
              commandPaneCount: 3,
              agentPaneCount: 2
            }
          ],
          workspaces: BASE_WORKSPACES,
          runtimeId: 'rt-check',
          lockBusy: false
        }
      } as unknown as JsonValue
    }
  }
})
