import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  buildAgentResumeCommand,
  extractAgentSessionFromArgv,
  extractSessionIdFromOpenFiles,
  findUniqueSessionFromFiles,
  isAgentAllowed,
  isProgramAllowed,
  matchAgentLauncher,
  normalizeAgentName,
  resolveCapturedAgent
} from './agents'
import { analyzeProcessTree, buildSnapshotFromInputs, parsePsEwwBatchOutput, parsePsLstartBatchOutput } from './capture'
import {
  getReviveStatus,
  handleHookEvent,
  handleHookRehydrate,
  performAcknowledgeRecovery,
  performApplyClone,
  performDeleteSpace,
  performOpenSpace,
  performPlanClone,
  performRestore,
  performSave,
  performSaveSpace
} from './engine'
import { compareSnapshots } from './compare'
import { installCliAndHooks } from './install-cli'
import { resolveDaemonGenerationId, resolvePaths } from './paths'
import { previewRestore, type RestoreExecutor } from './restore'
import {
  beginMutation,
  listSnapshots,
  loadJournal,
  loadLatestSnapshot,
  loadNamedSpace,
  loadPaneHookRecords,
  markBootPaneClaimed,
  MAX_JOURNAL_CLAIM_GENERATIONS,
  pruneJournal,
  prunePaneHookRecords,
  RecoveryPendingError,
  savePaneHookRecord,
  withOperationLock
} from './storage'
import { DEFAULT_CONFIG } from './toml'
import type { PaneHookRecord, ProcessTableEntry, ReviveConfig, RuntimeStateSnapshot } from './types'
import { isolateTestHome } from '../../tests/isolated-home'

isolateTestHome()

function tempPaths() {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-engine-'))
  const paths = resolvePaths({
    configDir: join(root, 'config'),
    stateDir: join(root, 'state')
  })
  return { root, paths }
}

function makeRuntime(overrides: Partial<RuntimeStateSnapshot> = {}): RuntimeStateSnapshot {
  return {
    runtimeId: 'rt-1', inspectDirectory: () => 'present',
    workspaces: [
      {
        id: 'repo::/ws/main',
        name: 'main', hostId: 'local',
        path: '/ws/main',
        branch: 'refs/heads/main',
        projectId: 'repo',
        project: 'demo',
        kind: 'worktree',
        terminalCount: 2
      },
      {
        id: 'repo::/ws/other',
        name: 'other', hostId: 'local',
        path: '/ws/other',
        branch: 'refs/heads/other',
        projectId: 'repo',
        project: 'demo',
        kind: 'worktree',
        terminalCount: 0
      }
    ],
    terminals: [
      {
        handle: 'term_1',
        worktreeId: 'repo::/ws/main',
        worktreePath: '/ws/main',
        branch: 'refs/heads/main',
        tabId: 'tab_1',
        title: 'Claude'
      },
      {
        handle: 'term_2',
        worktreeId: 'repo::/ws/main',
        worktreePath: '/ws/main',
        branch: 'refs/heads/main',
        tabId: 'tab_2',
        title: 'SSH'
      }
    ],
    visualLayouts: [
      {
        worktreeId: 'repo::/ws/main',
        worktreePath: '/ws/main',
        root: {
          type: 'group',
          tabs: [
            {
              tabId: 'tab_1',
              title: 'Claude',
              panes: { type: 'terminal', handle: 'term_1', tabId: 'tab_1' }
            },
            {
              tabId: 'tab_2',
              title: 'SSH',
              panes: { type: 'terminal', handle: 'term_2', tabId: 'tab_2' }
            }
          ]
        }
      }
    ],
    observedAgents: [
      {
        terminalId: 'term_1',
        workspaceId: 'repo::/ws/main',
        agent: 'claude',
        sessionId: 'sess-claude-123456',
        state: 'done',
        updatedAt: 1000
      }
    ],
    historySessions: [],
    ...overrides
  }
}

test('extracts agent session IDs, matches wrappers, and enforces allowlist', () => {
  assert.deepEqual(extractAgentSessionFromArgv(['claude', '--resume', 'sess-123456']), {
    agent: 'claude',
    sessionId: 'sess-123456'
  })
  assert.deepEqual(extractAgentSessionFromArgv(['codex', 'resume', 'codex-abcdef']), {
    agent: 'codex',
    sessionId: 'codex-abcdef'
  })
  assert.deepEqual(extractAgentSessionFromArgv(['omp', '--session=omp-987654']), {
    agent: 'omp',
    sessionId: 'omp-987654'
  })
  assert.deepEqual(extractAgentSessionFromArgv(['droid', '--resume', 'droid-112233']), {
    agent: 'droid',
    sessionId: 'droid-112233'
  })
  assert.deepEqual(extractAgentSessionFromArgv(['kiro', 'resume', 'kiro-445566']), {
    agent: 'kiro',
    sessionId: 'kiro-445566'
  })
  assert.deepEqual(extractAgentSessionFromArgv(['qwen', '--session', 'qwen-778899']), {
    agent: 'qwen-code',
    sessionId: 'qwen-778899'
  })
  assert.deepEqual(extractAgentSessionFromArgv(['hermes', '--chat-id=hermes-990011']), {
    agent: 'hermes',
    sessionId: 'hermes-990011'
  })

  const cfg: ReviveConfig = {
    ...DEFAULT_CONFIG,
    allowed_programs: ['/usr/bin/ssh', 'claude-local'],
    match_program_basename: true,
    agent_extra_args: { claude: ['--model', 'sonnet'] },
    agent_launchers: [
      {
        agent: 'claude',
        executable: 'claude-local',
        match_env: { CLAUDE_CONFIG_DIR: '/opt/claude-local' }
      }
    ]
  }
  assert.equal(isProgramAllowed('ssh', cfg), true)
  assert.equal(isProgramAllowed('curl', cfg), false)

  const launcher = matchAgentLauncher('claude', { CLAUDE_CONFIG_DIR: '/opt/claude-local' }, cfg.agent_launchers)
  assert.equal(launcher?.executable, 'claude-local')

  const cmd = buildAgentResumeCommand(
    {
      agent: 'claude',
      sessionId: 'sess-123456',
      source: 'orca-live',
      launcherExecutable: 'claude-local',
      profileDir: '/opt/claude-local',
      profileExplicit: true
    },
    cfg
  )
  assert.equal(cmd, 'claude-local --resume sess-123456 --model sonnet')
})

test('autosave retains exact agent session temporarily at shell prompt while manual save clears it', () => {
  const cfg: ReviveConfig = {
    ...DEFAULT_CONFIG,
    allowed_programs: ['claude'],
    auto_save: true,
    auto_restore: false
  }
  const rtWithAgent = makeRuntime()
  const first = buildSnapshotFromInputs({
    runtime: rtWithAgent,
    config: cfg,
    trigger: 'manual',
    nowMs: 1000
  })
  assert.equal(first.summary.agentPaneCount, 1)

  const idleHooks = new Map<string, PaneHookRecord>([
    [
      'term_1',
      {
        handle: 'term_1',
        cwd: '/ws/main',
        state: 'idle',
        updatedAt: new Date(2000).toISOString(),
        runtimeId: 'rt-1'
      }
    ]
  ])
  const rtShell = makeRuntime({ observedAgents: [] })

  const autoSnap = buildSnapshotFromInputs({
    runtime: rtShell,
    config: cfg,
    trigger: 'autosave',
    previousSnapshot: first,
    hookRecords: idleHooks,
    nowMs: 10_000
  })
  const pane1Auto = autoSnap.workspaces[0].panes.find((p) => p.handle === 'term_1')
  assert.equal(pane1Auto?.agent?.sessionId, 'sess-claude-123456')
  assert.equal(pane1Auto?.retainedFromPrevious, true)

  const manualSnap = buildSnapshotFromInputs({
    runtime: rtShell,
    config: cfg,
    trigger: 'manual',
    previousSnapshot: autoSnap,
    hookRecords: idleHooks,
    nowMs: 20_000
  })
  const pane1Manual = manualSnap.workspaces[0].panes.find((p) => p.handle === 'term_1')
  assert.equal(pane1Manual?.agent, undefined)
  assert.equal(pane1Manual?.isIdleShell, true)
})

test('snapshot retention, operation lock, recovery journal blocking, and acknowledge', async () => {
  const { root, paths } = tempPaths()
  try {
    const cfg: ReviveConfig = {
      ...DEFAULT_CONFIG,
      retention: 2,
      restore_commands: true,
      allowed_programs: ['claude', 'ssh'],
      debounce_ms: 0
    }
    const rt = makeRuntime()

    // Retention prunes down to 2
    await performSave({ paths, runtime: rt, config: cfg, trigger: 'manual', nowMs: 1000 })
    await performSave({ paths, runtime: rt, config: cfg, trigger: 'manual', nowMs: 2000 })
    await performSave({ paths, runtime: rt, config: cfg, trigger: 'manual', nowMs: 3000 })
    assert.equal(listSnapshots(paths).length, 2)

    // Nested operation lock detects active holder
    const lockRes = await withOperationLock(paths, 'outer', async () => {
      const inner = await withOperationLock(paths, 'inner', () => 'nope')
      assert.equal(inner.locked, false)
      return 'ok'
    })
    assert.equal(lockRes.locked, true)

    // Interrupted recovery blocks save & restore until acknowledged
    const pending = beginMutation(paths, 'rehydrate', 'rt-1', [
      { targetKey: 'k1', handle: 'term_1', worktreeId: 'repo::/ws/main', command: 'claude --resume sess-claude-123456' }
    ])
    await assert.rejects(
      () => performSave({ paths, runtime: rt, config: cfg, trigger: 'manual' }),
      (err: unknown) => err instanceof RecoveryPendingError
    )
    const afterAck = performAcknowledgeRecovery(paths, pending.generation)
    assert.equal(afterAck.pending, null)
    assert.equal(afterAck.acknowledgedHistory.length, 1)

    // Failure during restore leaves journal pending in partial state
    const failingExecutor: RestoreExecutor = {
      async sendText() {
        throw new Error('terminal disconnected')
      },
      async createTerminal() {
        return { terminalId: 'term_new' }
      }
    }
    const restoreRes = await performRestore({
      paths,
      runtime: rt,
      config: cfg,
      mode: 'rehydrate',
      executor: failingExecutor
    })
    assert.equal(restoreRes.ok, true)
    if (restoreRes.ok) {
      assert.equal(restoreRes.result.failed, 1)
    }
    assert.equal(loadJournal(paths).pending?.state, 'partial')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('previewRestore classifies decisions and named spaces + clone stay idempotent', async () => {
  const { root, paths } = tempPaths()
  try {
    const cfg: ReviveConfig = {
      ...DEFAULT_CONFIG,
      allowed_programs: ['claude']
    }
    const rt = makeRuntime()
    const saved = await performSave({ paths, runtime: rt, config: cfg, trigger: 'manual', nowMs: 5000 })
    assert.equal(saved.ok, true)
    if (!saved.ok) return

    const preview = previewRestore({ snapshot: saved.snapshot, runtime: rt, config: cfg, mode: 'rehydrate' })
    const claudeRow = preview.rows.find((r) => r.handle === 'term_1')
    assert.equal(claudeRow?.decision, 'will_resume_agent')

    const createdTerminals: string[] = []
    const executor: RestoreExecutor = {
      async sendText() {},
      async createTerminal(params) {
        const id = `created_${createdTerminals.length + 1}`
        createdTerminals.push(`${params.workspaceId}:${id}:${params.command ?? ''}`)
        return { terminalId: id }
      },
      async resumeAgent(params) {
        const id = `resumed_${createdTerminals.length + 1}`
        createdTerminals.push(`resume:${params.workspaceId}:${params.agent}:${params.sessionId}`)
        return { terminalId: id, started: true }
      },
      async createWorkspace(params) {
        return { workspaceId: `${params.projectId}::/ws/${params.name}` }
      }
    }

    // Named Space lifecycle
    const space = await performSaveSpace({ paths, runtime: rt, config: cfg, name: 'Backend Dev', worktreeSelector: 'main' })
    assert.equal(space.slug, 'backend-dev')
    assert.ok(loadNamedSpace(paths, 'Backend Dev'))
    const opened = await performOpenSpace({
      paths,
      runtime: rt,
      config: cfg,
      executor,
      name: 'Backend Dev',
      targetWorktreeId: 'repo::/ws/other'
    })
    assert.equal(opened.ok, true)
    assert.ok(createdTerminals.some((t) => t.includes('resume:repo::/ws/other:claude:sess-claude-123456')))
    assert.equal(performDeleteSpace(paths, 'Backend Dev'), true)

    // Clone/Migrate idempotency
    const plan1 = performPlanClone({
      paths,
      runtime: rt,
      config: cfg,
      sourceSelector: 'main',
      targetWorktreeId: 'repo::/ws/other'
    })
    assert.equal(plan1.rows[0].action, 'create')
    const applied = await performApplyClone({
      paths,
      runtime: rt,
      config: cfg,
      executor,
      sourceSelector: 'main',
      targetWorktreeId: 'repo::/ws/other'
    })
    assert.equal(applied.ok, true)
    if (applied.ok) assert.equal(applied.report.applied, 1)

    const plan2 = performPlanClone({
      paths,
      runtime: rt,
      config: cfg,
      sourceSelector: 'main',
      targetWorktreeId: 'repo::/ws/other'
    })
    assert.equal(plan2.rows[0].action, 'unchanged')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('analyzeProcessTree captures hookless foreground processes, idle shells, and startup shells', () => {
  const entries: ProcessTableEntry[] = [
    { pid: 100, ppid: 1, pgid: 100, tpgid: 0, tty: '??', stat: 'Ss', comm: 'orca-terminal-host', args: '/opt/orca/orca-terminal-host --listen sock' },
    // Terminal 1: macOS login wrapper -> zsh -> foreground ssh
    { pid: 200, ppid: 100, pgid: 200, tpgid: 300, tty: 'ttys001', stat: 'Ss', comm: '/usr/bin/login', args: '/usr/bin/login -flpq user /bin/zsh -l' },
    { pid: 201, ppid: 200, pgid: 201, tpgid: 300, tty: 'ttys001', stat: 'S', comm: '-/bin/zsh', args: '-/bin/zsh -l' },
    { pid: 300, ppid: 201, pgid: 300, tpgid: 300, tty: 'ttys001', stat: 'S+', comm: 'ssh', args: 'ssh staging.example.internal' },
    // Terminal 2: idle zsh
    { pid: 210, ppid: 100, pgid: 210, tpgid: 210, tty: 'ttys002', stat: 'Ss', comm: '-/bin/zsh', args: '-/bin/zsh -l' },
    // Terminal 3: startup zsh running rc child in same pgid
    { pid: 220, ppid: 100, pgid: 220, tpgid: 220, tty: 'ttys003', stat: 'Ss', comm: '-/bin/zsh', args: '-/bin/zsh -l' },
    { pid: 221, ppid: 220, pgid: 220, tpgid: 220, tty: 'ttys003', stat: 'R+', comm: 'brew', args: 'brew --prefix' }
  ]

  const detected = analyzeProcessTree(entries, {
    cwds: new Map([[300, '/ws/ops'], [210, '/ws/idle'], [220, '/ws/boot']]),
    readEnvHints: (pid): Record<string, string> =>
      pid === 300
        ? { ORCA_TERMINAL_HANDLE: 'term_ssh', ORCA_PANE_KEY: 'tab_a:leaf_a' }
        : pid === 210
          ? { ORCA_TERMINAL_HANDLE: 'term_idle' }
          : { ORCA_TERMINAL_HANDLE: 'term_boot' }
  })

  assert.equal(detected.length, 3)
  const ssh = detected.find((d) => d.handle === 'term_ssh')
  assert.equal(ssh?.isIdle, false)
  assert.equal(ssh?.isStartup, false)
  assert.equal(ssh?.executable, 'ssh')
  assert.equal(ssh?.command, 'ssh staging.example.internal')
  assert.equal(ssh?.cwd, '/ws/ops')

  const idle = detected.find((d) => d.handle === 'term_idle')
  assert.equal(idle?.isIdle, true)
  assert.equal(idle?.isStartup, false)

  const boot = detected.find((d) => d.handle === 'term_boot')
  assert.equal(boot?.isIdle, false)
  assert.equal(boot?.isStartup, true)
})

test('ptyId-first matching survives daemon handle rotation, guards duplicate agents, and rejects control chars', async () => {
  const { root, paths } = tempPaths()
  try {
    const cfg: ReviveConfig = {
      ...DEFAULT_CONFIG,
      auto_restore: true,
      restore_commands: true,
      allowed_programs: ['claude', 'ssh', 'badcmd']
    }
    const beforeCrash = makeRuntime({
      terminals: [
        {
          handle: 'term_old_1',
          ptyId: 'repo::/ws/main@@a1b2c3d4',
          worktreeId: 'repo::/ws/main',
          worktreePath: '/ws/main',
          tabId: 'tab_1',
          leafId: 'leaf_1'
        },
        {
          handle: 'term_old_2',
          ptyId: 'repo::/ws/main@@e5f6a7b8',
          worktreeId: 'repo::/ws/main',
          worktreePath: '/ws/main',
          tabId: 'tab_2',
          leafId: 'leaf_2'
        }
      ],
      observedAgents: [
        {
          terminalId: 'term_old_1',
          workspaceId: 'repo::/ws/main',
          agent: 'claude',
          sessionId: 'sess-pty-999999',
          state: 'done',
          updatedAt: 1000
        }
      ],
      liveProcesses: [
        {
          handle: 'term_old_2',
          ptyId: 'repo::/ws/main@@e5f6a7b8',
          tty: 'ttys009',
          shellPid: 500,
          shellPgid: 500,
          tpgid: 501,
          isIdle: false,
          isStartup: false,
          executable: 'badcmd',
          argv: ['badcmd', 'ok'],
          command: 'badcmd ok\nrm -rf /',
          cwd: '/ws/main'
        }
      ]
    })

    const saved = await performSave({ paths, runtime: beforeCrash, config: cfg, trigger: 'manual', nowMs: 1000 })
    assert.equal(saved.ok, true)
    if (!saved.ok) return

    // After daemon crash: handles change, ptyIds remain the same.
    const afterCrash = makeRuntime({
      runtimeId: 'rt-2',
      terminals: [
        {
          handle: 'term_new_1',
          ptyId: 'repo::/ws/main@@a1b2c3d4',
          worktreeId: 'repo::/ws/main',
          worktreePath: '/ws/main',
          tabId: 'tab_1',
          leafId: 'leaf_1'
        },
        {
          handle: 'term_new_2',
          ptyId: 'repo::/ws/main@@e5f6a7b8',
          worktreeId: 'repo::/ws/main',
          worktreePath: '/ws/main',
          tabId: 'tab_2',
          leafId: 'leaf_2'
        }
      ],
      observedAgents: [],
      historySessions: [
        {
          sessionId: 'sess-pty-999999',
          agent: 'claude',
          title: 'Active session',
          workspaceId: 'repo::/ws/main',
          branch: 'refs/heads/main',
          updatedAt: 2000,
          running: true
        }
      ]
    })

    // Duplicate running agent is suppressed as pane_busy; control-char command is refused as not_allowed.
    const dupPreview = previewRestore({ snapshot: saved.snapshot, runtime: afterCrash, config: cfg, mode: 'rehydrate' })
    const agentRow = dupPreview.rows.find((r) => r.handle === 'term_old_1')
    assert.equal(agentRow?.targetHandle, 'term_new_1')
    assert.equal(agentRow?.decision, 'pane_busy')
    assert.match(agentRow?.reason ?? '', /already running/)

    const badRow = dupPreview.rows.find((r) => r.handle === 'term_old_2')
    assert.equal(badRow?.decision, 'not_allowed')
    assert.match(badRow?.reason ?? '', /control characters/)

    // The hook defers to the settled worker, including after a handle rotation.
    const cmd = handleHookRehydrate({
        runtime: makeRuntime(),
      paths,
      config: cfg,
      handle: 'term_rotated_999',
      ptyId: 'repo::/ws/main@@a1b2c3d4',
      runtimeId: 'daemon-v1:testboot',
      cwd: '/ws/main'
    })
    assert.equal(cmd, null)
    assert.equal(loadJournal(paths).claims['daemon-v1:testboot'], undefined)
    const settled = previewRestore({
      snapshot: saved.snapshot, runtime: { ...afterCrash, historySessions: [] }, config: cfg, onlyUnclaimedForBoot: true
    })
    assert.equal(settled.rows.find((row) => row.handle === 'term_old_1')?.command, 'claude --resume sess-pty-999999')
    assert.equal(settled.counts.willResumeAgent, 1)
    assert.equal(
      handleHookRehydrate({
        runtime: makeRuntime(),
        paths,
        config: cfg,
        handle: 'term_rotated_999',
        ptyId: 'repo::/ws/main@@a1b2c3d4',
        runtimeId: 'daemon-v1:testboot',
        cwd: '/ws/main'
      }),
      null
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolveCapturedAgent uses unique running orca-history match and daemon generation tracks pid changes', () => {
  const { root } = tempPaths()
  try {
    const unique = resolveCapturedAgent({
      terminalHandle: 'term_h1',
      worktreeId: 'repo::/ws/main',
      cwd: '/ws/main',
      executable: 'omp',
      historySessions: [
        {
          sessionId: 'omp-sess-unique-1',
          agent: 'omp',
          title: 'Fix login bug',
          workspaceId: 'repo::/ws/main',
          branch: 'main',
          updatedAt: 100,
          running: true
        }
      ],
      launchers: []
    })
    assert.equal(unique?.source, 'orca-history')
    assert.equal(unique?.sessionId, 'omp-sess-unique-1')

    const ambiguous = resolveCapturedAgent({
      terminalHandle: 'term_h2',
      worktreeId: 'repo::/ws/main',
      cwd: '/ws/main',
      executable: 'omp',
      historySessions: [
        { sessionId: 'omp-sess-a111', agent: 'omp', title: 'A', workspaceId: 'repo::/ws/main', branch: 'main', updatedAt: 1, running: true },
        { sessionId: 'omp-sess-b222', agent: 'omp', title: 'B', workspaceId: 'repo::/ws/main', branch: 'main', updatedAt: 2, running: true }
      ],
      launchers: []
    })
    assert.equal(ambiguous, undefined)

    const pidFile = join(root, 'pty-host-v2.pid')
    writeFileSync(pidFile, JSON.stringify({ pid: 1111, startedAtMs: 100 }), 'utf8')
    const gen1 = resolveDaemonGenerationId({ ptyHostPidFile: pidFile, bootId: 'boot-a' })
    const gen1Repeat = resolveDaemonGenerationId({ ptyHostPidFile: pidFile, bootId: 'boot-a' })
    assert.equal(gen1, gen1Repeat)

    writeFileSync(pidFile, JSON.stringify({ pid: 2222, startedAtMs: 200 }), 'utf8')
    const gen2 = resolveDaemonGenerationId({ ptyHostPidFile: pidFile, bootId: 'boot-a' })
    assert.notEqual(gen1, gen2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installCliAndHooks links binary, writes default config once, and installs shell hook idempotently', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-inst-'))
  try {
    const repoRoot = join(root, 'repo')
    const homeDir = join(root, 'home')
    const binDir = join(homeDir, '.local', 'bin')
    const configDir = join(homeDir, '.config', 'orca-revive')
    const env = { HOME: homeDir, SHELL: '/bin/zsh', XDG_CONFIG_HOME: join(homeDir, '.config') }

    const first = installCliAndHooks({ repoRoot, binDir, configDir, env, homeDir })
    assert.equal(first.binAction, 'linked')
    assert.equal(first.configCreated, true)
    assert.equal(first.hooks[0].action, 'install')
    assert.equal(lstatSync(first.binPath).isSymbolicLink(), true)
    assert.match(readlinkSync(first.binPath), /bin\/orca-revive\.mjs$/)
    assert.equal(existsSync(first.configPath), true)
    assert.match(readFileSync(first.configPath, 'utf8'), /auto_save = false/)

    const second = installCliAndHooks({ repoRoot, binDir, configDir, env, homeDir })
    assert.equal(second.binAction, 'unchanged')
    assert.equal(second.configCreated, false)
    assert.equal(second.hooks[0].action, 'unchanged')

    const absent = join(root, 'unrelated.toml')
    rmSync(first.configPath)
    symlinkSync(absent, first.configPath)
    const third = installCliAndHooks({ repoRoot, binDir, configDir, env, homeDir })
    assert.equal(third.configCreated, false)
    assert.equal(existsSync(absent), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runRestore records dual handle and ptyId claims under daemonGenerationId and blocks repeats in same boot', async () => {
  const { root, paths } = tempPaths()
  try {
    const cfg: ReviveConfig = {
      ...DEFAULT_CONFIG,
      auto_restore: true,
      allowed_programs: ['claude']
    }
    const beforeCrash = makeRuntime({
      runtimeId: 'rt-before',
      terminals: [
        {
          handle: 'term_old_1',
          ptyId: 'repo::/ws/main@@dual1111',
          worktreeId: 'repo::/ws/main',
          worktreePath: '/ws/main',
          tabId: 'tab_1',
          leafId: 'leaf_1'
        }
      ],
      observedAgents: [
        {
          terminalId: 'term_old_1',
          workspaceId: 'repo::/ws/main',
          agent: 'claude',
          sessionId: 'sess-dual-123456',
          state: 'done',
          updatedAt: 1000
        }
      ]
    })
    const saved = await performSave({ paths, runtime: beforeCrash, config: cfg, trigger: 'manual', nowMs: 1000 })
    assert.equal(saved.ok, true)
    if (!saved.ok) return

    const afterCrash = makeRuntime({
      runtimeId: 'orca-worker',
      daemonGenerationId: 'daemon-v1:boot-dual-1',
      terminals: [
        {
          handle: 'term_new_1',
          ptyId: 'repo::/ws/main@@dual1111',
          worktreeId: 'repo::/ws/main',
          worktreePath: '/ws/main',
          tabId: 'tab_1',
          leafId: 'leaf_1'
        }
      ],
      observedAgents: []
    })

    const sent: string[] = []
    const executor: RestoreExecutor = {
      async sendText(terminalId, text) {
        sent.push(`${terminalId}:${text}`)
      },
      async createTerminal() {
        return { terminalId: 'unused' }
      }
    }

    const first = await performRestore({
      paths,
      runtime: afterCrash,
      config: cfg,
      mode: 'rehydrate',
      executor,
      onlyUnclaimedForBoot: true
    })
    assert.equal(first.ok, true)
    if (first.ok) {
      assert.equal(first.result.executed, 1)
    }
    assert.equal(sent.length, 1)

    const claims = loadJournal(paths).claims['daemon-v1:boot-dual-1']?.panes ?? {}
    assert.equal(claims.term_new_1, 'will_resume_agent')
    assert.equal(claims['repo::/ws/main@@dual1111'], 'will_resume_agent')

    // Hook rehydrate is blocked by ptyId even with a different handle.
    assert.equal(
      handleHookRehydrate({
        runtime: makeRuntime(),
        paths,
        config: cfg,
        handle: 'term_other_999',
        ptyId: 'repo::/ws/main@@dual1111',
        runtimeId: 'daemon-v1:boot-dual-1',
        cwd: '/ws/main'
      }),
      null
    )
    // Hook rehydrate is also blocked by handle when ptyId is absent.
    assert.equal(
      handleHookRehydrate({
        runtime: makeRuntime(),
        paths,
        config: cfg,
        handle: 'term_new_1',
        runtimeId: 'daemon-v1:boot-dual-1',
        cwd: '/ws/main'
      }),
      null
    )

    // Preview & second onlyUnclaimedForBoot restore skip the claimed pane.
    const secondPreview = previewRestore({
      snapshot: saved.snapshot,
      runtime: afterCrash,
      config: cfg,
      mode: 'rehydrate',
      onlyUnclaimedForBoot: true,
      claimedPanesForBoot: claims
    })
    assert.equal(secondPreview.rows[0].decision, 'pane_busy')
    assert.match(secondPreview.rows[0].reason, /already claimed/)

    const second = await performRestore({
      paths,
      runtime: afterCrash,
      config: cfg,
      mode: 'rehydrate',
      executor,
      onlyUnclaimedForBoot: true
    })
    assert.equal(second.ok, true)
    if (second.ok) {
      assert.equal(second.result.executed, 0)
    }
    assert.equal(sent.length, 1)

    // A new daemon generation is allowed to restore again.
    const nextBoot = await performRestore({
      paths,
      runtime: { ...afterCrash, daemonGenerationId: 'daemon-v1:boot-dual-2' },
      config: cfg,
      mode: 'rehydrate',
      executor,
      onlyUnclaimedForBoot: true
    })
    assert.equal(nextBoot.ok, true)
    if (nextBoot.ok) {
      assert.equal(nextBoot.result.executed, 1)
    }
    assert.equal(sent.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parsePsEwwBatchOutput extracts only whitelisted env keys across multiple PIDs', () => {
  const sample = [
    '  101 zsh -l ORCA_TERMINAL_HANDLE=term_a ORCA_PTY_ID=repo@@111 OPENAI_API_KEY=sk-secret AWS_SECRET_ACCESS_KEY=aws-secret',
    '202 claude --resume sess-1 ORCA_PANE_KEY=tab_1:leaf_2 CLAUDE_CONFIG_DIR=/opt/claude-work OPENAI_API_KEY=sk-secret-2',
    'malformed line'
  ].join('\n')
  const parsed = parsePsEwwBatchOutput(sample)
  assert.equal(parsed.size, 2)
  assert.deepEqual(parsed.get(101), {
    ORCA_TERMINAL_HANDLE: 'term_a',
    ORCA_PTY_ID: 'repo@@111'
  })
  assert.deepEqual(parsed.get(202), {
    ORCA_PANE_KEY: 'tab_1:leaf_2',
    CLAUDE_CONFIG_DIR: '/opt/claude-work'
  })
})

test('performSave reads daemonGenerationId claims, GCs stale panes and journal history, parses quoted hook argv, and blocks agent control chars', async () => {
  const { root, paths } = tempPaths()
  try {
    const cfg: ReviveConfig = {
      ...DEFAULT_CONFIG,
      auto_save: true,
      auto_restore: true,
      restore_commands: true,
      allowed_programs: ['claude', 'ssh']
    }
    const before = makeRuntime({
      runtimeId: 'orca-worker',
      daemonGenerationId: 'daemon-v1:gen-save-1',
      observedAgents: []
    })
    // Save snapshot with an active ssh command on term_1.
    const snap1 = await performSave({
      paths,
      runtime: {
        ...before,
        liveProcesses: [
          {
            handle: 'term_1',
            tty: 'ttys001',
            shellPid: 100,
            shellPgid: 100,
            tpgid: 101,
            isIdle: false,
            isStartup: false,
            executable: 'ssh',
            argv: ['ssh', 'prod'],
            command: 'ssh prod',
            cwd: '/ws/main'
          }
        ]
      },
      config: cfg,
      trigger: 'manual',
      nowMs: 1000
    })
    assert.equal(snap1.ok, true)

    // Claim term_1 under daemonGenerationId (NOT runtimeId 'orca-worker').
    markBootPaneClaimed(paths, 'daemon-v1:gen-save-1', 'term_1', 'relaunched')
    const afterClaim = await performSave({
      paths,
      runtime: {
        ...before,
        liveProcesses: [
          {
            handle: 'term_1',
            tty: 'ttys001',
            shellPid: 100,
            shellPgid: 100,
            tpgid: 100,
            isIdle: true,
            isStartup: false,
            cwd: '/ws/main'
          }
        ]
      },
      config: cfg,
      trigger: 'autosave',
      force: true,
      nowMs: 2000
    })
    assert.equal(afterClaim.ok, true)
    if (afterClaim.ok) {
      const pane1 = afterClaim.snapshot.workspaces[0].panes.find((p) => p.handle === 'term_1')
      // Because bootClaimed is true under daemonGenerationId, idle shell does NOT retain pre-boot ssh.
      assert.equal(pane1?.isIdleShell, true)
      assert.equal(pane1?.command, undefined)
    }

    // Stale inactive pane hook record is pruned while active handle is preserved.
    savePaneHookRecord(paths, {
      handle: 'term_1',
      cwd: '/ws/main',
      state: 'idle',
      updatedAt: new Date(0).toISOString()
    })
    savePaneHookRecord(paths, {
      handle: 'term_stale',
      cwd: '/ws/old',
      state: 'idle',
      updatedAt: new Date(0).toISOString()
    })
    const removed = prunePaneHookRecords(paths, {
      activeHandles: new Set(['term_1']),
      nowMs: 30 * 24 * 60 * 60 * 1000
    })
    assert.equal(removed, 1)
    assert.equal(loadPaneHookRecords(paths).has('term_1'), true)
    assert.equal(loadPaneHookRecords(paths).has('term_stale'), false)

    // pruneJournal caps claims generations while keeping active generation.
    const bigJournal = loadJournal(paths)
    for (let i = 0; i < MAX_JOURNAL_CLAIM_GENERATIONS + 10; i += 1) {
      bigJournal.claims[`daemon-v1:old-${i}`] = {
        claimedAt: new Date(1000 + i).toISOString(),
        panes: { [`t_${i}`]: 'relaunched' }
      }
    }
    bigJournal.claims['daemon-v1:keep-me'] = {
      claimedAt: new Date(1).toISOString(),
      panes: { keep: 'relaunched' }
    }
    pruneJournal(bigJournal, 'daemon-v1:keep-me')
    assert.equal(Object.keys(bigJournal.claims).length, MAX_JOURNAL_CLAIM_GENERATIONS)
    assert.ok(bigJournal.claims['daemon-v1:keep-me'])

    // handleHookEvent uses splitCommandLine to preserve quoted arguments.
    handleHookEvent({
      paths,
      handle: 'term_q',
      cwd: '/ws/main',
      phase: 'start',
      command: 'ssh -o "ProxyCommand=nc %h %p" prod'
    })
    assert.deepEqual(loadPaneHookRecords(paths).get('term_q')?.argv, [
      'ssh',
      '-o',
      'ProxyCommand=nc %h %p',
      'prod'
    ])

    // Agent resume rejects control characters / newlines in cwd.
    const badSnap = {
      ...snap1.ok ? snap1.snapshot : { schemaVersion: 1 as const, id: 's', createdAt: '', createdAtMs: 0, runtimeId: 'r', trigger: 'manual' as const, workspaces: [], summary: { workspaceCount: 0, paneCount: 0, commandPaneCount: 0, agentPaneCount: 0 } },
      workspaces: [
        {
          worktreeId: 'repo::/ws/main',
          worktreePath: '/ws/main',
          name: 'main',
          branch: 'refs/heads/main',
          layout: null,
          panes: [
            {
              handle: 'term_1',
              worktreeId: 'repo::/ws/main',
              worktreePath: '/ws/main',
              paneIndex: 0,
              cwd: '/ws/main\nrm -rf /',
              isIdleShell: false,
              agent: { agent: 'claude', sessionId: 'sess-ctrl-1234', source: 'orca-live' as const },
              capturedAt: ''
            }
          ]
        }
      ]
    }
    const ctrlPreview = previewRestore({ snapshot: badSnap, runtime: before, config: cfg, mode: 'rehydrate' })
    assert.equal(ctrlPreview.rows[0].decision, 'not_allowed')
    assert.match(ctrlPreview.rows[0].reason, /control characters/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('agent resume syntax, agy mapping, open-FD extraction, start-time fallback, and prompt scrubbing', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-agents-'))
  try {
    // Resume syntax per agent CLI contract.
    const cfg: ReviveConfig = { ...DEFAULT_CONFIG, allowed_programs: ['agy', 'omp', 'codex'] }
    assert.equal(
      buildAgentResumeCommand({ agent: 'omp', sessionId: '01a29155-8578-7040-b31a-fc613f5df92a', source: 'session-file' }, cfg),
      'omp --resume=01a29155-8578-7040-b31a-fc613f5df92a'
    )
    assert.equal(
      buildAgentResumeCommand({ agent: 'pi', sessionId: 'pi-sess-123456', source: 'session-file' }, cfg),
      'pi --resume=pi-sess-123456'
    )
    assert.equal(
      buildAgentResumeCommand({ agent: 'opencode', sessionId: 'oc-sess-123456', source: 'orca-live' }, cfg),
      'opencode --session oc-sess-123456'
    )
    assert.equal(
      buildAgentResumeCommand({ agent: 'codex', sessionId: '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7', source: 'session-file' }, cfg),
      'codex resume 01a2b255-5d8e-7a12-aa02-e12d9ce63ca7'
    )
    assert.equal(
      buildAgentResumeCommand({ agent: 'claude', sessionId: 'cl-sess-123456', source: 'orca-live' }, cfg),
      'claude --resume cl-sess-123456'
    )

    // agy <-> antigravity normalization, argv parsing, allowlist cross-match, and PATH selection.
    assert.equal(normalizeAgentName('agy'), 'antigravity')
    assert.deepEqual(extractAgentSessionFromArgv(['agy', '--conversation', 'conv-123456']), {
      agent: 'antigravity',
      sessionId: 'conv-123456'
    })
    assert.deepEqual(extractAgentSessionFromArgv(['agy', '--restore=conv-654321']), {
      agent: 'antigravity',
      sessionId: 'conv-654321'
    })
    assert.equal(
      isAgentAllowed({ agent: 'antigravity', sessionId: 'conv-123456', source: 'argv' }, cfg),
      true
    )
    const emptyBin = join(root, 'empty-bin')
    const agyBin = join(root, 'agy-bin')
    mkdirSync(emptyBin, { recursive: true })
    mkdirSync(agyBin, { recursive: true })
    writeFileSync(join(agyBin, 'agy'), '#!/bin/sh\n', 'utf8')
    chmodSync(join(agyBin, 'agy'), 0o755)
    assert.equal(
      buildAgentResumeCommand(
        { agent: 'antigravity', sessionId: 'conv-123456', source: 'argv' },
        cfg,
        { envPath: emptyBin }
      ),
      'antigravity --resume conv-123456'
    )
    assert.equal(
      buildAgentResumeCommand(
        { agent: 'antigravity', sessionId: 'conv-123456', source: 'argv' },
        cfg,
        { envPath: agyBin }
      ),
      'agy --resume conv-123456'
    )

    // Open-FD extraction for omp, pi, codex, claude, plus ambiguity rejection.
    assert.equal(
      extractSessionIdFromOpenFiles('omp', [
        '/test-home/.omp/agent/sessions/-ws-app/2026-12-20T02-43-50-776Z_01a29155-8578-7040-b31a-fc613f5df92a.jsonl',
        '/test-home/.omp/agent/sessions/-ws-app/2026-12-20T02-43-50-776Z_01a29155-8578-7040-b31a-fc613f5df92a.jsonl.lock.os'
      ]),
      '01a29155-8578-7040-b31a-fc613f5df92a'
    )
    assert.equal(
      extractSessionIdFromOpenFiles('pi', [
        '/test-home/.pi/agent/sessions/proj/2026-12-20T02-43-50-776Z_pi-open-123456.jsonl'
      ]),
      'pi-open-123456'
    )
    assert.equal(
      extractSessionIdFromOpenFiles('codex', [
        '/test-home/.codex/sessions/2026/12/26/rollout-2026-12-26T21-31-08-01a2b255-5d8e-7a12-aa02-e12d9ce63ca7.jsonl'
      ]),
      '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7'
    )
    assert.equal(
      extractSessionIdFromOpenFiles('claude', [
        '/test-home/.claude/projects/-ws-main/sess-openfd-123456.jsonl'
      ]),
      'sess-openfd-123456'
    )
    assert.equal(
      extractSessionIdFromOpenFiles('claude', [
        '/test-home/.claude/projects/-ws-main/sess-one-111111.jsonl',
        '/test-home/.claude/projects/-ws-main/sess-two-222222.jsonl'
      ]),
      null
    )

    // findUniqueSessionFromFiles prefers open-FD lookup and falls back to timestamp metadata.
    const fdMatch = findUniqueSessionFromFiles('omp', '/ws/main', {
      homeDir: root,
      pid: 4242,
      readOpenFiles: () => [
        `${root}/.omp/agent/sessions/-ws-main/2026-12-20T02-43-50-776Z_01a29155-8578-7040-b31a-fc613f5df92a.jsonl`
      ]
    })
    assert.equal(fdMatch?.sessionId, '01a29155-8578-7040-b31a-fc613f5df92a')

    const codexDir = join(root, '.codex', 'sessions', '2026', '12', '26')
    mkdirSync(codexDir, { recursive: true })
    const startIso = '2026-12-26T12:31:08.000Z'
    writeFileSync(
      join(codexDir, 'rollout-2026-12-26T21-31-08-01a2b255-5d8e-7a12-aa02-e12d9ce63ca7.jsonl'),
      JSON.stringify({
        timestamp: startIso,
        payload: { id: '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7', cwd: '/ws/main' }
      }) + '\n',
      'utf8'
    )
    const fallbackCodex = findUniqueSessionFromFiles('codex', '/ws/main', {
      homeDir: root,
      startedAtMs: Date.parse(startIso) + 5000,
      readOpenFiles: () => []
    })
    assert.equal(fallbackCodex?.sessionId, '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7')

    const ompDir = join(root, '.omp', 'agent', 'sessions', '-ws-main')
    mkdirSync(ompDir, { recursive: true })
    writeFileSync(
      join(ompDir, '2026-12-20T02-43-50-776Z_omp-walk-123456.jsonl'),
      '{}\n',
      'utf8'
    )
    const fallbackOmp = findUniqueSessionFromFiles('omp', '/ws/main', {
      homeDir: root,
      startedAtMs: Date.now(),
      readOpenFiles: () => []
    })
    assert.equal(fallbackOmp?.sessionId, 'omp-walk-123456')

    // parsePsLstartBatchOutput parses C-locale ps lstart output.
    const startTimes = parsePsLstartBatchOutput(
      '  321 Sat Dec 26 21:31:08 2026\n  bad line\n'
    )
    assert.equal(startTimes.get(321), Date.parse('Sat Dec 26 21:31:08 2026'))

    // Prompt scrubbing & raw-launch-replay refusal for unresolved and resolved agents.
    const rtUnresolved = makeRuntime({
      observedAgents: [],
      liveProcesses: [
        {
          handle: 'term_1',
          tty: 'ttys001',
          shellPid: 100,
          shellPgid: 100,
          tpgid: 101,
          isIdle: false,
          isStartup: false,
          executable: 'codex',
          argv: ['codex', '--full-auto', 'secret prompt text'],
          command: 'codex --full-auto "secret prompt text"',
          cwd: '/ws/main'
        }
      ]
    })
    const unresolvedSnap = buildSnapshotFromInputs({
      runtime: rtUnresolved,
      config: { ...DEFAULT_CONFIG, allowed_programs: ['codex'] },
      trigger: 'manual',
      nowMs: 1000
    })
    assert.equal(JSON.stringify(unresolvedSnap).includes('secret prompt text'), false)
    for (const allowed_programs of [['codex'], ['*']]) {
      const preview = previewRestore({
        snapshot: unresolvedSnap,
        runtime: rtUnresolved,
        config: { ...DEFAULT_CONFIG, allowed_programs },
        mode: 'rehydrate'
      })
      const row = preview.rows.find((r) => r.handle === 'term_1')
      assert.equal(row?.decision, 'not_allowed')
      assert.match(row?.reason ?? '', /agent session ID unavailable/)
    }

    const rtResolved = makeRuntime({
      observedAgents: [
        {
          terminalId: 'term_1',
          workspaceId: 'repo::/ws/main',
          agent: 'codex',
          sessionId: '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7',
          state: 'working',
          updatedAt: 2000
        }
      ],
      liveProcesses: rtUnresolved.liveProcesses
    })
    const resolvedSnap = buildSnapshotFromInputs({
      runtime: rtResolved,
      config: { ...DEFAULT_CONFIG, allowed_programs: ['codex'] },
      trigger: 'manual',
      nowMs: 2000
    })
    assert.equal(JSON.stringify(resolvedSnap).includes('secret prompt text'), false)
    const resolvedPreview = previewRestore({
      snapshot: resolvedSnap,
      runtime: makeRuntime({ observedAgents: [] }),
      config: { ...DEFAULT_CONFIG, allowed_programs: ['codex'] },
      mode: 'rehydrate'
    })
    const resolvedRow = resolvedPreview.rows.find((r) => r.handle === 'term_1')
    assert.equal(resolvedRow?.decision, 'will_resume_agent')
    assert.equal(resolvedRow?.command, 'codex resume 01a2b255-5d8e-7a12-aa02-e12d9ce63ca7')

    // Hook events extract sessionId when present and scrub raw prompts for agents.
    const { root: hookRoot, paths } = tempPaths()
    try {
      handleHookEvent({
        paths,
        handle: 'term_h_res',
        cwd: '/ws/main',
        phase: 'start',
        command: 'codex --resume sess-hook-123456'
      })
      const recRes = loadPaneHookRecords(paths).get('term_h_res')
      assert.equal(recRes?.agent, 'codex')
      assert.equal(recRes?.sessionId, 'sess-hook-123456')
      assert.equal(recRes?.command, 'codex')

      handleHookEvent({
        paths,
        handle: 'term_h_prompt',
        cwd: '/ws/main',
        phase: 'start',
        command: 'codex "secret hook prompt"'
      })
      const recPrompt = loadPaneHookRecords(paths).get('term_h_prompt')
      assert.equal(recPrompt?.agent, 'codex')
      assert.equal(recPrompt?.sessionId, undefined)
      assert.equal(JSON.stringify(recPrompt).includes('secret hook prompt'), false)
    } finally {
      rmSync(hookRoot, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function runtimeWithDevServer(): RuntimeStateSnapshot {
  return makeRuntime({
    observedAgents: [],
    liveProcesses: [{
      handle: 'term_1',
      tty: 'ttys001',
      shellPid: 100,
      shellPgid: 100,
      tpgid: 101,
      isIdle: false,
      isStartup: false,
      cwd: '/ws/main/api',
      executable: 'npm',
      argv: ['npm', 'run', 'dev'],
      command: 'npm run dev'
    }]
  })
}

for (const operation of ['clone', 'space open'] as const) {
  test(operation + ' checks pending recovery before requesting a worktree', async () => {
    const { root, paths } = tempPaths()
    try {
      const runtime = runtimeWithDevServer()
      const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
      const common = { paths, runtime, config, name: 'demo' }
      if (operation === 'space open') await performSaveSpace(common)
      const pending = beginMutation(paths, 'rehydrate', 'rt-1', [
        { targetKey: 'previous', worktreeId: runtime.workspaces[0].id }
      ])
      const calls: string[] = []
      const executor: RestoreExecutor = {
        async createWorkspace() {
          calls.push('createWorkspace')
          return { workspaceId: 'new-worktree' }
        },
        async createTerminal() {
          calls.push('createTerminal')
          return { terminalId: 'created' }
        },
        async sendText() { calls.push('sendText') }
      }
      const params = { ...common, executor, newWorktreeName: 'feature' }
      await assert.rejects(
        () => operation === 'clone' ? performApplyClone(params) : performOpenSpace(params),
        (err: unknown) => err instanceof RecoveryPendingError
      )
      assert.deepEqual(calls, [])
      assert.equal(loadJournal(paths).pending?.generation, pending.generation)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('clone maps a source subfolder into the destination worktree', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    const commands: string[] = []
    const result = await performApplyClone({
      paths, config, runtime,
      targetWorktreeId: runtime.workspaces[1].id,
      executor: {
        async createTerminal({ workspaceId, command }) {
          assert.equal(workspaceId, runtime.workspaces[1].id)
          if (command) commands.push(command)
          return { terminalId: 'target' }
        },
        async sendText(_id, text) { commands.push(text.trim()) }
      }
    })
    assert.equal(result.ok, true)
    assert.deepEqual(commands, ['cd /ws/other/api && npm run dev'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('clone does not split the source terminal when the agent is already running', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime()
    runtime.terminals[1].tabId = 'tab_1'
    runtime.observedAgents[0].state = 'working'
    runtime.visualLayouts[0].root = {
      type: 'group',
      tabs: [{
        tabId: 'tab_1',
        panes: {
          type: 'split', direction: 'horizontal',
          first: { type: 'terminal', handle: 'term_1' },
          second: { type: 'terminal', handle: 'term_2' }
        }
      }]
    }
    const touched: string[] = []
    await performApplyClone({
      paths, runtime,
      config: { ...DEFAULT_CONFIG, allowed_programs: ['claude'] },
      targetWorktreeId: runtime.workspaces[1].id,
      executor: {
        async resumeAgent() { return { started: false, terminalId: 'term_1' } },
        async createTerminal() { return { terminalId: 'new_target' } },
        async splitTerminal({ terminalId }) {
          touched.push(terminalId)
          return { terminalId: 'new_split' }
        },
        async sendText(terminalId) { touched.push(terminalId) }
      }
    })
    assert.equal(touched.includes('term_1'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('acknowledgement cannot erase evidence while a restore still holds the operation lock', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    await performSave({ paths, config, runtime: runtimeWithDevServer(), trigger: 'manual' })
    savePaneHookRecord(paths, {
      handle: 'term_1', state: 'idle', cwd: '/ws/main', updatedAt: new Date().toISOString()
    })
    let attempted = false
    const restored = await performRestore({
      paths, config, runtime: makeRuntime({ observedAgents: [] }), mode: 'rehydrate',
      executor: {
        async createTerminal() { throw new Error('Unexpected createTerminal') },
        async sendText() {
          const pending = loadJournal(paths).pending!
          attempted = true
          try {
            await performAcknowledgeRecovery(paths, pending.generation)
          } catch {
            // A conflict is a valid response while the restore is active.
          }
          throw new Error('Simulated send failure')
        }
      }
    })
    assert.equal(attempted, true)
    assert.equal(restored.ok && restored.result.failed, 1)
    assert.equal(loadJournal(paths).pending?.state, 'partial')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a successful pane is never sent twice after acknowledging a partial restore in the same boot', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, auto_restore: true, restore_commands: true, allowed_programs: ['npm'] }
    const before = runtimeWithDevServer()
    const first = before.liveProcesses![0]
    before.liveProcesses!.push({ ...first, handle: 'term_2', cwd: '/ws/main/ui', tty: 'ttys002', shellPid: 200, shellPgid: 200, tpgid: 201 })
    await performSave({ paths, config, runtime: before, trigger: 'manual' })

    const runtime = makeRuntime({
      daemonGenerationId: 'boot-after-restart',
      observedAgents: [],
      liveProcesses: before.terminals.map(({ handle }, index) => ({
        handle, tty: 'ttys00' + index, shellPid: 100 + index, shellPgid: 100 + index, tpgid: 100 + index,
        cwd: '/ws/main', isIdle: true, isStartup: false
      }))
    })
    const sent: string[] = []
    const executor: RestoreExecutor = {
      async createTerminal() { throw new Error('Unexpected createTerminal') },
      async sendText(id) {
        if (id === 'term_2') throw new Error('Simulated second pane failure')
        sent.push(id)
      }
    }
    const options = { paths, runtime, config, mode: 'rehydrate' as const, executor, onlyUnclaimedForBoot: true }
    const restored = await performRestore(options)
    assert.equal(restored.ok && restored.result.failed, 1)
    assert.deepEqual(sent, ['term_1'])
    const pending = loadJournal(paths).pending!
    assert.equal(pending.state, 'partial')
    await performAcknowledgeRecovery(paths, pending.generation)
    await performRestore(options)
    assert.deepEqual(sent, ['term_1'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a completed cached Claude session does not replace a new foreground Codex session', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    const current = runtime.liveProcesses![0]
    current.executable = 'codex'
    current.argv = ['codex', 'resume', 'sess-codex-new']
    current.command = 'codex resume sess-codex-new'
    const previous = makeRuntime().observedAgents[0]
    mkdirSync(paths.stateDir, { recursive: true })
    writeFileSync(paths.observedSessionsFile, JSON.stringify({ [previous.terminalId]: previous }), 'utf8')
    const saved = await performSave({ paths, config: DEFAULT_CONFIG, runtime, trigger: 'manual' })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    const pane = saved.snapshot.workspaces[0].panes[0]
    assert.equal(pane.agent?.agent, 'codex')
    assert.equal(pane.agent?.sessionId, 'sess-codex-new')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('automatic rehydration skips explicitly disconnected and read-only terminals', () => {
  const config = { ...DEFAULT_CONFIG, auto_restore: true, restore_commands: true, allowed_programs: ['npm'] }
  const snapshot = buildSnapshotFromInputs({ runtime: runtimeWithDevServer(), config, trigger: 'manual' })
  const runtime = makeRuntime({ observedAgents: [], liveProcesses: [] })
  runtime.terminals[0].connected = false
  runtime.terminals[0].writable = false
  runtime.terminals[0].orphaned = true
  const preview = previewRestore({ snapshot, runtime, config, mode: 'rehydrate', onlyUnclaimedForBoot: true })
  assert.equal(preview.counts.willRelaunch, 0)
})

test('clone preserves all panes sharing one tab even without visual layout data', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime({ observedAgents: [], visualLayouts: [] })
    runtime.terminals[1].tabId = runtime.terminals[0].tabId
    const result = await performApplyClone({
      paths, runtime, config: DEFAULT_CONFIG, targetWorktreeId: runtime.workspaces[1].id,
      executor: {
        async createTerminal() { return { terminalId: 'new_tab' } },
        async splitTerminal() { return { terminalId: 'new_split' } },
        async sendText() {}
      }
    })
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.report.createdTerminals?.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('manual capture keeps a new ordinary command instead of a cached agent on the same handle', async () => {
  const { root, paths } = tempPaths()
  try {
    const previous = makeRuntime().observedAgents[0]
    mkdirSync(paths.stateDir, { recursive: true })
    writeFileSync(paths.observedSessionsFile, JSON.stringify({ [previous.terminalId]: previous }), 'utf8')
    const saved = await performSave({ paths, config: DEFAULT_CONFIG, runtime: runtimeWithDevServer(), trigger: 'manual' })
    assert.equal(saved.ok && saved.snapshot.workspaces[0].panes[0].command, 'npm run dev')
    assert.equal(saved.ok && saved.snapshot.workspaces[0].panes[0].agent, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('indirect live agents with no exact ID cannot persist prompts or replay a wrapper', () => {
  const runtime = runtimeWithDevServer()
  const current = runtime.liveProcesses![0]
  current.executable = 'env'
  current.argv = ['env', 'FOO=1', 'codex', 'private fixture prompt']
  current.command = 'env FOO=1 codex "private fixture prompt"'
  const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['*'] }
  const snapshot = buildSnapshotFromInputs({ runtime, config, trigger: 'manual' })
  assert.equal(JSON.stringify(snapshot).includes('private fixture prompt'), false)
  const preview = previewRestore({ snapshot, config, runtime: makeRuntime({ observedAgents: [] }) })
  assert.equal(preview.rows[0].decision, 'not_allowed')
})

test('agent capture keeps provider and ID from the same current invocation', () => {
  const base = {
    terminalHandle: 't1', worktreeId: 'ws', cwd: '/ws/main', launchers: [],
    executable: 'codex', argv: ['codex', 'resume', 'session-current']
  }
  for (const agent of ['codex', 'claude']) {
    const observed = {
      terminalId: 't1', workspaceId: 'ws', agent, sessionId: 'session-old',
      state: 'done', updatedAt: 1000
    }
    const found = resolveCapturedAgent({ ...base, observed })
    assert.equal(found?.agent, 'codex')
    assert.equal(found?.sessionId, 'session-current')
  }
  assert.equal(extractAgentSessionFromArgv(['codex', 'resume', '--last']), null)
})

test('the hook cannot claim a pane while another operation owns the journal', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, auto_restore: true, restore_commands: true, allowed_programs: ['npm'] }
    await performSave({ paths, config, runtime: runtimeWithDevServer(), trigger: 'manual' })
    const hook = { paths, config, runtime: makeRuntime(), handle: 'term_1', ptyId: 'pty-1', runtimeId: 'boot-hook', cwd: '/ws/main' }
    const result = await withOperationLock(paths, 'other-restore', () => handleHookRehydrate(hook))
    assert.equal(result.locked && result.value, null)
    assert.equal(loadJournal(paths).claims['boot-hook'], undefined)
    assert.equal(handleHookRehydrate(hook), 'cd /ws/main/api && npm run dev')
    assert.equal(loadJournal(paths).claims['boot-hook'].panes['pty-1'], 'unverified')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a successful send is durable before the next send and acknowledgement does not rearm failed panes', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, auto_restore: true, restore_commands: true, allowed_programs: ['npm'] }
    const before = runtimeWithDevServer()
    before.liveProcesses!.push({ ...before.liveProcesses![0], handle: 'term_2', cwd: '/ws/main/ui' })
    await performSave({ paths, config, runtime: before, trigger: 'manual' })
    const runtime = makeRuntime({ daemonGenerationId: 'boot-2', observedAgents: [] })
    runtime.terminals[0].ptyId = 'pty-1'
    runtime.terminals[1].ptyId = 'pty-2'
    let claimsAtFailure: Record<string, string> | undefined
    const result = await performRestore({
      paths, runtime, config, mode: 'rehydrate', onlyUnclaimedForBoot: true,
      executor: {
        async createTerminal() { throw new Error('unexpected creation') },
        async sendText(id) {
          if (id === 'term_2') {
            claimsAtFailure = loadJournal(paths).claims['boot-2']?.panes
            throw new Error('uncertain result')
          }
        }
      }
    })
    assert.equal(result.ok && result.result.failed, 1)
    assert.equal(claimsAtFailure?.term_1, 'will_relaunch')
    assert.equal(claimsAtFailure?.['pty-1'], 'will_relaunch')
    assert.equal(claimsAtFailure?.['pty-2'], undefined)
    const generation = loadJournal(paths).pending!.generation
    await performAcknowledgeRecovery(paths, generation)
    const command = handleHookRehydrate({
        runtime: makeRuntime(),
      paths, config, runtimeId: 'boot-2', handle: 'term_2', ptyId: 'pty-2', cwd: '/ws/main'
    })
    assert.equal(command, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

for (const operation of ['clone', 'space open'] as const) {
  test(operation + ' journals creation before the request and records the destination before the first tab', async () => {
    const { root, paths } = tempPaths()
    try {
      const runtime = runtimeWithDevServer()
      const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
      const common = { paths, runtime, config, name: 'demo', newWorktreeName: 'branch' }
      if (operation === 'space open') await performSaveSpace(common)
      const steps: string[] = []
      const executor: RestoreExecutor = {
        async createWorkspace() {
          steps.push(loadJournal(paths).pending?.state ?? 'missing')
          return { workspaceId: 'created-branch' }
        },
        async createTerminal({ command }) {
          steps.push(loadJournal(paths).pending?.targets[0].worktreeId ?? 'missing', command ?? '')
          throw new Error('failed after workspace creation')
        },
        async sendText() { throw new Error('unexpected send') }
      }
      const run = () => operation === 'clone'
        ? performApplyClone({ ...common, executor })
        : performOpenSpace({ ...common, executor })
      await assert.rejects(run, /failed after workspace creation/)
      assert.deepEqual(steps, ['in_progress', 'created-branch', 'cd ./api && npm run dev'])
      assert.equal(loadJournal(paths).pending?.state, 'partial')
      assert.equal(loadJournal(paths).pending?.targets[0].worktreeId, 'created-branch')
      await assert.rejects(run, (err: unknown) => err instanceof RecoveryPendingError)
      assert.equal(steps.length, 3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('an uncertain workspace.create result leaves a pending target and does not create any tabs', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    const calls: string[] = []
    const executor: RestoreExecutor = {
      async createWorkspace() { calls.push('create'); throw new Error('lost reply') },
      async createTerminal() { calls.push('tab'); throw new Error('unexpected tab') },
      async sendText() { throw new Error('unexpected send') }
    }
    const params = { paths, runtime, config, executor, newWorktreeName: 'trial' }
    await assert.rejects(() => performApplyClone(params), /lost reply/)
    assert.equal(loadJournal(paths).pending?.targets[0].status, 'failed')
    await assert.rejects(() => performApplyClone(params), (err: unknown) => err instanceof RecoveryPendingError)
    assert.deepEqual(calls, ['create'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('clone maps path boundaries, quotes target directories and never replays outside the source', async () => {
  for (const [cwd, expected] of [
    ['/ws/main', 'npm run dev'],
    ['/ws/main/apps/site one', "cd '/ws/other/apps/site one' && npm run dev"],
    ['/ws/main-backup', undefined],
    ['/ws/main/../private', undefined]
  ] as const) {
    const { root, paths } = tempPaths()
    try {
      const runtime = runtimeWithDevServer()
      runtime.liveProcesses![0].cwd = cwd
      const options = { paths, runtime, config: { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] },
        targetWorktreeId: runtime.workspaces[1].id }
      const plan = performPlanClone(options)
      const commands: Array<string | undefined> = []
      const result = await performApplyClone({
        ...options,
        executor: {
          async createTerminal({ command }) { commands.push(command); return { terminalId: 'new-' + commands.length } },
          async sendText() { throw new Error('unexpected send') }
        }
      })
      assert.equal(result.ok, true)
      assert.deepEqual(commands, [expected, undefined])
      if (!expected) assert.match(plan.rows[0].notes.join(' '), /outside/i)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('clone reconstructs nested splits around new terminals and retains panes omitted by a partial layout', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime({ observedAgents: [] })
    runtime.terminals[1].tabId = 'tab_1'
    for (const id of ['term_3', 'term_4', 'term_5']) {
      runtime.terminals.push({ ...runtime.terminals[0], handle: id, tabId: id === 'term_5' ? 'tab_2' : 'tab_1' })
    }
    const leaf = (handle: string) => ({ type: 'terminal' as const, handle })
    runtime.visualLayouts[0].root = {
      type: 'group', tabs: [{ tabId: 'tab_1', panes: {
        type: 'split', direction: 'vertical',
        first: { type: 'split', direction: 'horizontal', first: leaf('term_1'), second: leaf('term_2') },
        second: { type: 'split', direction: 'horizontal', first: leaf('term_3'), second: leaf('term_4') }
      } }]
    }
    const calls: string[] = []
    const result = await performApplyClone({
      paths, runtime, config: DEFAULT_CONFIG, targetWorktreeId: runtime.workspaces[1].id,
      executor: {
        async createTerminal() { calls.push('create'); return { terminalId: 'id' + calls.length } },
        async splitTerminal({ terminalId, direction }) {
          calls.push(terminalId + '/' + direction)
          return { terminalId: 'id' + calls.length }
        },
        async sendText() {}
      }
    })
    assert.equal(result.ok && result.report.createdTerminals?.length, 5)
    assert.deepEqual(calls, ['create', 'id1/vertical', 'id1/horizontal', 'id2/horizontal', 'create'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('preview and execution respect scoped keys including an empty selection and reject a changed plan', async () => {
  const { root, paths } = tempPaths()
  try {
    const before = runtimeWithDevServer()
    before.liveProcesses!.push({ ...before.liveProcesses![0], handle: 'term_2' })
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    const saved = await performSave({ paths, config, runtime: before, trigger: 'manual' })
    if (!saved.ok) throw new Error('save failed')
    const calls: string[] = []
    const runtime = makeRuntime({ observedAgents: [] })
    const options = {
      paths, config, runtime, mode: 'rehydrate' as const, snapshot: saved.snapshot,
      executor: {
        async sendText(id: string) { calls.push(id) },
        async createTerminal() { throw new Error('unexpected creation') }
      }
    }
    const key = 'repo::/ws/main::term_2'
    const selected = { ...options, paneKeys: [key] }
    const preview = previewRestore(selected)
    assert.deepEqual(preview.rows.map((r) => r.key), [key])
    assert.equal(preview.counts.total, 1)
    for (const paneKeys of [[], ['other::term_2']]) {
      const result = await performRestore({ ...options, paneKeys })
      assert.equal(result.ok && result.result.executed, 0)
    }
    for (const change of [{ targetHandle: 'rotated' }, { targetPtyId: 'another' }, { command: 'npm test' }]) {
      const altered = { ...selected, expectedTargets: [{ ...preview.rows[0], ...change }] }
      await assert.rejects(() => performRestore(altered), /preview|changed/i)
      assert.equal(loadJournal(paths).pending, null)
    }
    assert.deepEqual(calls, [])
    await performRestore({ ...selected, expectedTargets: preview.rows })
    assert.deepEqual(calls, ['term_2'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('automatic snapshots ignore timestamps and focus, capture changes and keep manual or forced saves', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    const options = { paths, runtime, config: { ...DEFAULT_CONFIG, auto_save: true, debounce_ms: 0 } }
    const first = await performSave({ ...options, trigger: 'timer', nowMs: 1000 })
    const layout = runtime.visualLayouts[0].root
    if (layout?.type === 'group') layout.activeTabId = 'tab_2'
    const same = await performSave({ ...options, trigger: 'autosave', nowMs: 2000 })
    assert.equal(same.ok && same.filePath, '')
    assert.equal(same.ok && same.snapshot.id, first.ok && first.snapshot.id)
    runtime.liveProcesses![0].cwd = '/ws/main/site'
    const changed = await performSave({ ...options, trigger: 'timer', nowMs: 3000 })
    assert.ok(changed.ok && changed.filePath)
    await performSave({ ...options, trigger: 'manual', nowMs: 4000 })
    await performSave({ ...options, trigger: 'autosave', nowMs: 5000, force: true })
    assert.equal(listSnapshots(paths).length, 4)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex reads a bounded UTF-8 metadata line, skips links and rejects oversized or ambiguous headers', () => {
  const { root } = tempPaths()
  try {
    const dir = join(root, 'sessions', '2026', '12', '27')
    mkdirSync(dir, { recursive: true })
    const cwd = '/ws/새 프로젝트'
    const options = { codexHome: root, startedAtMs: Date.parse('2026-12-27T00:00:00.000Z') }
    const header = (id: string, size = 0) => JSON.stringify({
      type: 'session_meta', padding: 'a'.repeat(size), payload: { cwd, id, timestamp: '2026-12-27T00:00:00Z' }
    })
    const lookup = () => findUniqueSessionFromFiles('codex', cwd, options)?.sessionId
    writeFileSync(join(dir, 'rollout-oversize.jsonl'), header('oversized-123', 300_000) + '\n')
    assert.equal(lookup(), undefined)
    writeFileSync(join(root, 'other.jsonl'), header('external-123') + '\n')
    symlinkSync(join(root, 'other.jsonl'), join(dir, 'rollout-link.jsonl'))
    writeFileSync(join(dir, 'rollout-not-metadata.jsonl'), header('message-123').replace('session_meta', 'event_msg'))
    assert.equal(lookup(), undefined)
    const file = join(dir, 'rollout-valid.jsonl')
    const padding = 4095 - header('valid-123').indexOf('새')
    writeFileSync(file, header('valid-123', padding) + '\r\n' + 'body'.repeat(300_000))
    assert.equal(lookup(), 'valid-123')
    writeFileSync(join(dir, 'rollout-ambiguous.jsonl'), header('valid-456'))
    assert.equal(lookup(), undefined)
    const fdHit = findUniqueSessionFromFiles('codex', cwd, {
      ...options, pid: 123,
      readOpenFiles: () => [join(dir, 'rollout-time-01a2b255-5d8e-7a12-aa02-e12d9ce63ca7.jsonl')]
    })
    assert.equal(fdHit?.sessionId, '01a2b255-5d8e-7a12-aa02-e12d9ce63ca7')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex lookup caches only within a capture and filters by exact cwd and each process start time', () => {
  const { root } = tempPaths()
  try {
    const dir = join(root, 'sessions')
    mkdirSync(dir)
    const write = (id: string, cwd: string, ms: number) => {
      writeFileSync(join(dir, 'rollout-' + id + '.jsonl'), JSON.stringify({
        timestamp: new Date(ms).toISOString(), payload: { id, cwd }
      }) + '\n')
    }
    write('first-1234', '/ws/main', 100_000)
    write('later-1234', '/ws/main', 300_000)
    write('other-1234', '/ws/other', 100_000)
    const options = { codexHome: root, startedAtMs: 100_000, codexIndex: new Map() }
    assert.equal(findUniqueSessionFromFiles('codex', '/ws/main', options)?.sessionId, 'first-1234')
    assert.equal(options.codexIndex.size, 1)
    write('conflict-1234', '/ws/main', 100_000)
    assert.equal(findUniqueSessionFromFiles('codex', '/ws/main', options)?.sessionId, 'first-1234')
    assert.equal(findUniqueSessionFromFiles('codex', '/ws/other', options)?.sessionId, 'other-1234')
    assert.equal(findUniqueSessionFromFiles('codex', '/ws/main', { ...options, startedAtMs: 300_000 })?.sessionId, 'later-1234')
    const freshOptions = { ...options, codexIndex: new Map() }
    assert.equal(findUniqueSessionFromFiles('codex', '/ws/main', freshOptions), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('acknowledged interruption never auto-runs the same snapshot in a later daemon generation', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, auto_restore: true, restore_commands: true, allowed_programs: ['npm'] }
    const saved = await performSave({ paths, config, runtime: runtimeWithDevServer(), trigger: 'manual' })
    if (!saved.ok) throw new Error('save failed')
    const runtime = makeRuntime({ daemonGenerationId: 'restarted', observedAgents: [] })
    const pending = beginMutation(paths, 'rehydrate', 'before-crash', [
      { targetKey: 'repo::/ws/main::term_1', worktreeId: 'repo::/ws/main', handle: 'term_1' }
    ], saved.snapshot.id)
    performAcknowledgeRecovery(paths, pending.generation)
    const status = await getReviveStatus({ config, paths, runtime })
    assert.equal(status.panes[0].decision, 'will_relaunch')
    assert.equal(status.panes[0].autoRestoreBlocked, true)
    const hook = { paths, config, runtime: makeRuntime(), handle: 'term_1', runtimeId: 'hook-restart', cwd: '/ws/main' }
    assert.equal(handleHookRehydrate(hook), null)
    const sent: string[] = []
    const options = {
      paths, runtime, config, mode: 'rehydrate' as const,
      executor: {
        async sendText(id: string) { sent.push(id) },
        async createTerminal() { throw new Error('unexpected creation') }
      }
    }
    await performRestore({ ...options, onlyUnclaimedForBoot: true })
    assert.deepEqual(sent, [])
    await performRestore(options)
    assert.deepEqual(sent, ['term_1'])
    await performSave({ paths, config, runtime: runtimeWithDevServer(), trigger: 'manual' })
    assert.equal(handleHookRehydrate({ ...hook, runtimeId: 'fresh-boot' }), 'cd /ws/main/api && npm run dev')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a reused handle cannot match a different workspace or override a different persistent pty', () => {
  const runtime = runtimeWithDevServer()
  runtime.terminals[0].ptyId = 'saved-pty'
  const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
  const snapshot = buildSnapshotFromInputs({ runtime, config, trigger: 'manual' })
  for (const changes of [{ worktreeId: runtime.workspaces[1].id }, { ptyId: 'different-pty' }]) {
    const terminal = { ...runtime.terminals[0], ...changes }
    const live = makeRuntime({ terminals: [terminal], observedAgents: [] })
    const preview = previewRestore({ snapshot, config, runtime: live, mode: 'rehydrate' })
    assert.equal(preview.rows[0].decision, 'pane_missing')
  }
})

test('an old session cannot attach to a newer foreground agent without its own exact ID', () => {
  for (const cached of [true, false]) {
    const agent = resolveCapturedAgent({
      terminalHandle: 't1', worktreeId: 'ws', cwd: '/ws/main', launchers: [],
      executable: 'codex', argv: ['codex', 'private fixture prompt'], startedAtMs: 5000,
      observed: {
        terminalId: 't1', workspaceId: 'ws', agent: 'codex', sessionId: 'old-session-1',
        state: cached ? 'working' : 'done', updatedAt: 1000, cached
      }
    })
    assert.equal(agent, undefined)
  }
})

test('stale launch hooks do not hide active agents, current IDs or ordinary commands', () => {
  const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['*'] }
  const hook: PaneHookRecord = {
    handle: 'term_1', state: 'running', cwd: '/ws/main/old', agent: 'claude',
    executable: 'claude', argv: ['claude'], command: 'claude', sessionId: 'old-session-1',
    runtimeId: 'rt-1', updatedAt: new Date(1000).toISOString()
  }
  for (const [exe, argv] of [['codex', ['resume', 'live-session-1']], ['claude', ['--resume', 'live-session-1']], ['npm', ['run', 'dev']]] as const) {
    const runtime = runtimeWithDevServer()
    const live = runtime.liveProcesses![0]
    live.executable = exe
    live.argv = [exe, ...argv]
    live.command = live.argv.join(' ')
    live.foregroundStartedAtMs = 6000
    const snapshot = buildSnapshotFromInputs({
      runtime, config, trigger: 'manual', hookRecords: new Map([['term_1', hook]])
    })
    const pane = snapshot.workspaces[0].panes[0]
    assert.equal(pane.cwd, '/ws/main/api')
    assert.equal(pane.executable, exe)
    if (exe === 'npm') assert.equal(pane.command, 'npm run dev')
    else assert.equal(pane.agent?.sessionId, 'live-session-1')
  }
})

test('legacy indirect launches are scrubbed on startup retention and never replayed as ordinary commands', () => {
  const runtime = runtimeWithDevServer()
  const config = { ...DEFAULT_CONFIG, auto_restore: true, restore_commands: true, allowed_programs: ['*'] }
  const previousSnapshot = buildSnapshotFromInputs({ runtime, config, trigger: 'manual' })
  const pane = previousSnapshot.workspaces[0].panes[0]
  pane.executable = 'env'
  pane.argv = ['env', 'codex', 'private fixture prompt']
  pane.command = 'env codex "private fixture prompt"'
  const idle = makeRuntime({ observedAgents: [] })
  const preview = previewRestore({ snapshot: previousSnapshot, runtime: idle, config })
  assert.equal(preview.rows[0].decision, 'not_allowed')
  const retained = buildSnapshotFromInputs({ runtime: idle, config, previousSnapshot, trigger: 'timer' })
  assert.equal(JSON.stringify(retained).includes('private fixture prompt'), false)
  assert.equal(previewRestore({ snapshot: retained, runtime: idle, config }).rows[0].decision, 'not_allowed')
})

test('a stale copy plan cannot start a changed command or create a destination', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    const options = { paths, runtime, config, newWorktreeName: 'other-branch' }
    const plan = performPlanClone(options)
    assert.ok(plan.planId)
    runtime.liveProcesses![0].command = 'npm test'
    const calls: string[] = []
    const params = {
      ...options, expectedPlanId: plan.planId,
      executor: {
        async createWorkspace() { calls.push('workspace'); return { workspaceId: 'created' } },
        async createTerminal() { calls.push('tab'); return { terminalId: 'created-1' } },
        async sendText() {}
      }
    }
    await assert.rejects(() => performApplyClone(params), /changed/i)
    assert.deepEqual(calls, [])
    assert.equal(loadJournal(paths).pending, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a refused resume during a copy uses a fresh shell as the split parent', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime({ visualLayouts: [] })
    runtime.terminals[1].tabId = 'tab_1'
    const calls: string[] = []
    const res = await performApplyClone({
      paths, runtime, config: { ...DEFAULT_CONFIG, allowed_programs: ['claude'] },
      targetWorktreeId: runtime.workspaces[1].id,
      executor: {
        async resumeAgent() { calls.push('resume'); return { started: false, terminalId: 'source-elsewhere' } },
        async createTerminal({ command }) {
          calls.push(command ?? 'empty')
          return { terminalId: 'new-shell' }
        },
        async splitTerminal({ terminalId }) { calls.push('split-' + terminalId); return { terminalId: 'new-split' } },
        async sendText() { calls.push('send') }
      }
    })
    assert.deepEqual(calls, ['resume', 'empty', 'split-new-shell'])
    assert.equal(res.ok && res.report.createdTerminals?.length, 2)
    assert.match(res.ok ? res.report.warnings.join(' ') : '', /already running/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('preview accounts for the actual idle shell folder and still respects active agent signals', () => {
  const before = runtimeWithDevServer()
  before.liveProcesses![0].cwd = '/ws/main'
  const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
  const snapshot = buildSnapshotFromInputs({ runtime: before, config, trigger: 'manual' })
  const runtime = makeRuntime({ observedAgents: [] })
  const hookRecords = new Map<string, PaneHookRecord>([
    ['term_1', { handle: 'term_1', state: 'idle', cwd: '/ws/main/api', updatedAt: new Date().toISOString() }]
  ])
  const options = { snapshot, config, runtime, hookRecords }
  assert.equal(previewRestore(options).rows[0].command, 'cd /ws/main && npm run dev')
  runtime.observedAgents.push({ ...makeRuntime().observedAgents[0], state: 'working' })
  assert.equal(previewRestore(options).rows[0].decision, 'pane_busy')
})

test('common launcher options, npm package versions and node scripts preserve agent privacy', () => {
  const { root, paths } = tempPaths()
  try {
    const launchers = [
      'env -u DEBUG codex', 'env --chdir /ws/main codex', 'command codex',
      'npx --yes @openai/codex@latest', 'npm exec -- @openai/codex', 'pnpm dlx @openai/codex',
      'bunx @openai/codex', 'node /opt/tools/bin/codex.js'
    ]
    for (const launcher of launchers) {
      handleHookEvent({
        paths, handle: 't', cwd: '/ws/main', phase: 'start',
        command: launcher + ' resume session-123 "private fixture prompt"'
      })
      const record = loadPaneHookRecords(paths).get('t')
      assert.equal(JSON.stringify(record).includes('private fixture prompt'), false, launcher)
      assert.equal(record?.agent, 'codex')
      assert.equal(record?.sessionId, 'session-123')
    }
    handleHookEvent({ paths, handle: 't', cwd: '/ws/main', phase: 'start', command: 'echo codex resume example123' })
    assert.equal(loadPaneHookRecords(paths).get('t')?.command, 'echo codex resume example123')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('handle rotation does not duplicate a completed clone, but changing the split structure makes a new plan', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime({ observedAgents: [], visualLayouts: [] })
    const options = { paths, config: DEFAULT_CONFIG, runtime, targetWorktreeId: runtime.workspaces[1].id }
    await performApplyClone({
      ...options,
      executor: {
        async createTerminal() { return { terminalId: 'target' } },
        async sendText() {}
      }
    })
    runtime.terminals[0].handle = 'rotated'
    assert.equal(performPlanClone(options).rows[0].action, 'unchanged')
    runtime.terminals[1].tabId = runtime.terminals[0].tabId
    assert.equal(performPlanClone(options).rows[0].action, 'create')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy snapshots with an option in place of an exact session ID never request an agent resume', () => {
  const runtime = makeRuntime()
  const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['*'] }
  const snapshot = buildSnapshotFromInputs({ runtime, config, trigger: 'manual' })
  snapshot.workspaces[0].panes[0].agent!.sessionId = '--last'
  const row = previewRestore({ snapshot, config, runtime, mode: 'restore' }).rows[0]
  assert.equal(row.decision, 'not_allowed')
  assert.match(row.reason, /session ID/)
  assert.equal(row.command, undefined)
})

test('shell chains scrub agent launches while quoted shell operators stay ordinary arguments', () => {
  const { paths, root } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['*'] }
    const runtime = runtimeWithDevServer()
    const snapshot = buildSnapshotFromInputs({ runtime, config, trigger: 'manual' })
    const pane = snapshot.workspaces[0].panes[0]
    const start = (command: string) => {
      handleHookEvent({ paths, handle: 'term_1', cwd: '/ws/main', phase: 'start', command })
      return loadPaneHookRecords(paths).get('term_1')!
    }
    for (const prefix of ['cd api && ', 'cd api;', 'cat task | ', 'false||', 'echo ready\n']) {
      const command = prefix + 'codex "private fixture prompt"'
      const record = start(command)
      assert.equal(record.command, 'codex', prefix)
      assert.equal(JSON.stringify(record).includes('private fixture prompt'), false)
      pane.command = command
      pane.executable = 'cd'
      pane.argv = ['cd', 'api', '&&', 'codex', 'private fixture prompt']
      const plan = previewRestore({ snapshot, config, runtime: makeRuntime({ observedAgents: [] }) })
      assert.equal(plan.rows[0].decision, 'not_allowed')
    }
    const ordinary = 'echo "test && codex"'
    assert.equal(start(ordinary).command, ordinary)
    assert.deepEqual(start(ordinary).argv, ['echo', 'test && codex'])
    assert.equal(start('codex "prompt" && echo --resume unrelated').sessionId, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('different Korean space names cannot overwrite each other during normalization', async () => {
  const { root, paths } = tempPaths()
  try {
    const options = { paths, config: DEFAULT_CONFIG, runtime: runtimeWithDevServer() }
    const first = await performSaveSpace({ ...options, name: 'API 개발' })
    try {
      await performSaveSpace({ ...options, name: 'API 운영' })
    } catch {
      // Rejecting a collision before overwriting the existing file is also safe.
    }
    assert.equal(loadNamedSpace(paths, first.name)?.name, first.name)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a branch selector cannot accidentally match another workspace display name', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    runtime.workspaces[0].name = 'other'
    const space = await performSaveSpace({
      paths, runtime, config: DEFAULT_CONFIG, name: 'demo', worktreeSelector: 'branch:other'
    })
    assert.equal(space.sourceWorktreeId, runtime.workspaces[1].id)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('one rehydration cannot put two saved commands in the same live terminal', async () => {
  const { paths, root } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    runtime.terminals[0].ptyId = 'persistent-A'
    const first = runtime.liveProcesses![0]
    runtime.liveProcesses!.push({ ...first, handle: 'term_2', command: 'npm run watch', argv: ['npm', 'run', 'watch'] })
    const config = { ...DEFAULT_CONFIG, auto_restore: true, restore_commands: true, allowed_programs: ['npm'] }
    const saved = await performSave({ paths, runtime, config, trigger: 'manual' })
    assert.ok(saved.ok && saved.snapshot.summary.commandPaneCount === 2)
    const sent: string[] = []
    const live = makeRuntime({
      observedAgents: [], daemonGenerationId: 'after-restart',
      terminals: [{ ...runtime.terminals[0], handle: 'term_2' }]
    })
    await performRestore({
      paths, runtime: live, config, mode: 'rehydrate', onlyUnclaimedForBoot: true,
      executor: {
        async sendText(handle, text) { sent.push(handle + ' ' + text.trim()) },
        async createTerminal() { throw new Error('No new tabs expected') }
      }
    })
    assert.deepEqual(sent, ['term_2 cd /ws/main/api && npm run dev'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('two equal session IDs in one snapshot cannot relaunch the same agent twice', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime()
    const config = { ...DEFAULT_CONFIG, auto_restore: true, allowed_programs: ['claude'] }
    runtime.observedAgents.push({ ...runtime.observedAgents[0], terminalId: 'term_2' })
    const saved = await performSave({ paths, runtime, config, trigger: 'manual' })
    assert.ok(saved.ok && saved.snapshot.summary.agentPaneCount === 2)
    const sent: string[] = []
    await performRestore({
      paths, runtime: makeRuntime({ observedAgents: [], runtimeId: 'new' }), config,
      mode: 'rehydrate', onlyUnclaimedForBoot: true,
      executor: {
        async sendText(_handle, text) { sent.push(text.trim()) },
        async createTerminal() { throw new Error('Unexpected creation') }
      }
    })
    assert.deepEqual(sent, ['claude --resume sess-claude-123456'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a known custom Codex profile is not silently replaced by the default profile on resume', () => {
  const runtime = runtimeWithDevServer()
  const profile = '/profiles/codex-team'
  const proc = runtime.liveProcesses![0]
  proc.executable = 'codex'
  proc.argv = ['codex', 'resume', 'demo-session-456']
  proc.command = proc.argv.join(' ')
  proc.envHints = { CODEX_HOME: profile }
  const config = { ...DEFAULT_CONFIG, allowed_programs: ['codex'] }
  const snapshot = buildSnapshotFromInputs({ runtime, config, trigger: 'manual' })
  const next = makeRuntime({ observedAgents: [] })
  const row = previewRestore({ snapshot, runtime: next, config }).rows[0]
  assert.ok(row.decision === 'not_allowed' || row.command?.includes('CODEX_HOME=' + profile),
    JSON.stringify({ agent: snapshot.workspaces[0].panes[0].agent, command: row.command }))
})

test('clone notices when the same source now has a different allowed launch plan', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    const targetWorktreeId = runtime.workspaces[1].id
    const base = { runtime, paths, config: DEFAULT_CONFIG, targetWorktreeId }
    const commands: string[] = []
    const applied = await performApplyClone({
      ...base,
      executor: {
        async sendText() { throw new Error('Unexpected send') },
        async createTerminal({ command }) {
          commands.push(command ?? 'empty')
          return { terminalId: 'new-' + commands.length }
        }
      }
    })
    assert.ok(applied.ok)
    assert.deepEqual(commands, ['empty', 'empty'])
    assert.equal(performPlanClone(base).rows[0].action, 'unchanged')
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    const plan = performPlanClone({ ...base, config })
    assert.ok(plan.rows[0].action !== 'unchanged' || plan.warnings.length > 0,
      JSON.stringify(plan.rows[0]))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('acknowledged agent failure cannot be rearmed by a timer retaining the same idle session', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, auto_restore: true, auto_save: true, allowed_programs: ['claude'] }
    const previous = await performSave({
      paths, runtime: makeRuntime({ daemonGenerationId: 'before' }), config, trigger: 'manual'
    })
    assert.ok(previous.ok && previous.snapshot.summary.agentPaneCount === 1)
    const idle = makeRuntime({ daemonGenerationId: 'after', observedAgents: [] })
    const commands: string[] = []
    const executor: RestoreExecutor = {
      async sendText(_handle, text) {
        commands.push(text.trim())
        throw new Error('Fixture refusal')
      },
      async createTerminal() { throw new Error('Unexpected terminal creation') }
    }
    const base = { paths, config, executor, mode: 'rehydrate' as const, onlyUnclaimedForBoot: true }
    const attempt = await performRestore({ ...base, runtime: idle })
    assert.ok(attempt.ok && attempt.result.failed === 1)
    const pending = loadJournal(paths).pending!
    performAcknowledgeRecovery(paths, pending.generation)
    const timer = await performSave({ paths, config, runtime: idle, trigger: 'timer' })
    assert.ok(timer.ok)
    assert.equal(commands.length, 1)
    await performRestore({ ...base, runtime: { ...idle, daemonGenerationId: 'later' } })
    assert.deepEqual(commands, ['claude --resume sess-claude-123456'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('early stop reports every eligible pane including the one not attempted', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    const runtime = runtimeWithDevServer()
    runtime.liveProcesses!.push({ ...runtime.liveProcesses![0], handle: 'term_2', cwd: '/ws/main/ui' })
    await performSave({ paths, config, runtime, trigger: 'manual' })
    const result = await performRestore({
      paths, config, mode: 'rehydrate', runtime: makeRuntime({ observedAgents: [] }),
      executor: {
        async sendText() { throw new Error('Fixture refusal') },
        async createTerminal() { throw new Error('No creation expected') }
      }
    })
    if (!result.ok) throw new Error('Unexpected lock')
    const r = result.result
    assert.equal(r.failed, 1)
    assert.equal(loadJournal(paths).pending?.targets.length, 2)
    assert.equal(r.executed + r.failed + r.skipped, 2, JSON.stringify({
      executed: r.executed, failed: r.failed, skipped: r.skipped, targets: 2
    }))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a removed workspace cannot be offered as an executable restore destination', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    const saved = await performSave({ paths, runtime: runtimeWithDevServer(), config, trigger: 'manual' })
    if (!saved.ok) throw new Error('Unexpected lock')
    const newRuntime = makeRuntime({ observedAgents: [], terminals: [] })
    newRuntime.workspaces = newRuntime.workspaces.filter((ws) => ws.id !== 'repo::/ws/main')
    const calls: string[] = []
    await performRestore({
      paths, runtime: newRuntime, config, mode: 'restore',
      executor: {
        async sendText() { throw new Error('No live terminal expected') },
        async createTerminal({ workspaceId }) {
          calls.push(workspaceId)
          throw new Error('Workspace no longer exists')
        }
      }
    })
    assert.deepEqual(calls, [])
    assert.equal(loadJournal(paths).pending, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a reused handle cannot displace a stronger PTY match by appearing first or being selected alone', () => {
  const runtime = runtimeWithDevServer()
  runtime.terminals[1].ptyId = 'persistent-2'
  runtime.liveProcesses!.push({ ...runtime.liveProcesses![0], handle: 'term_2', command: 'npm run watch' })
  const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
  const snapshot = buildSnapshotFromInputs({ runtime, config, trigger: 'manual' })
  const next = makeRuntime({
    observedAgents: [], terminals: [{ ...runtime.terminals[1], handle: 'term_1' }]
  })
  const plan = previewRestore({ runtime: next, snapshot, config, mode: 'restore' })
  assert.equal(plan.counts.willRelaunch, 1)
  assert.equal(plan.rows.find((row) => row.handle === 'term_2')?.decision, 'will_relaunch')
  const weaker = previewRestore({
    runtime: next, snapshot, config, mode: 'restore', paneKeys: ['repo::/ws/main::term_1']
  })
  assert.equal(weaker.counts.willRelaunch, 0)
  assert.match(weaker.rows[0].reason, /conflict|other|ambiguous|stronger/)
})

test('agent fallback honors acknowledged automatic captures and accepts a fresh manual save', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, auto_restore: true, auto_save: true, allowed_programs: ['claude'] }
    const old = makeRuntime({ daemonGenerationId: 'before' })
    old.terminals[0].ptyId = 'keep-me'
    const saved = await performSave({ paths, config, runtime: old, trigger: 'manual' })
    if (!saved.ok) throw new Error('Save failed')
    const { generation } = beginMutation(paths, 'rehydrate', 'first', [{
      targetKey: 'repo::/ws/main::term_1', worktreeId: 'repo::/ws/main', handle: 'new-1', ptyId: 'keep-me'
    }], saved.snapshot.id)
    performAcknowledgeRecovery(paths, generation)
    const idle = makeRuntime({ observedAgents: [], daemonGenerationId: 'first' })
    idle.terminals[0].ptyId = 'keep-me'
    idle.terminals[0].handle = 'new-1'
    for (const daemonGenerationId of ['first', 'second']) {
      await performSave({ paths, config, runtime: { ...idle, daemonGenerationId }, trigger: 'timer' })
    }
    const hook = { paths, config, runtime: makeRuntime({ terminals: [{ ...idle.terminals[0], handle: 'new-2' }] }), handle: 'new-2', ptyId: 'keep-me', cwd: '/ws/main' }
    assert.equal(handleHookRehydrate({ ...hook, runtimeId: 'third' }), null)
    await performSave({ paths, config, runtime: old, trigger: 'manual' })
    assert.equal(handleHookRehydrate({ ...hook, runtimeId: 'fourth' }), null)
    assert.equal(loadJournal(paths).claims.third.panes['keep-me'], 'acknowledged')
    assert.equal(loadJournal(paths).claims.fourth, undefined)
    const next = previewRestore({ config, runtime: idle, snapshot: loadLatestSnapshot(paths), onlyUnclaimedForBoot: true })
    assert.equal(next.counts.willResumeAgent, 1)
    assert.equal(next.rows[0].command, 'claude --resume sess-claude-123456')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('agent profiles use the correct provider hint even with an explicit session ID', () => {
  const hints = { CLAUDE_CONFIG_DIR: '/work/team a', CODEX_HOME: '/work/team b', PI_CODING_AGENT_DIR: '/work/team c' }
  for (const [exe, key] of [['codex', 'CODEX_HOME'], ['claude', 'CLAUDE_CONFIG_DIR'], ['pi', 'PI_CODING_AGENT_DIR']] as const) {
    const info = resolveCapturedAgent({
      terminalHandle: 't', worktreeId: 'ws', cwd: '/work', executable: exe, launchers: [],
      argv: [exe, '--resume', 'exact-12345'], envHints: hints
    })
    assert.ok(info)
    assert.equal(info!.profileDir, hints[key])
    assert.equal(info!.profileExplicit, true)
    assert.ok(buildAgentResumeCommand(info!, DEFAULT_CONFIG).startsWith(key + "='" + hints[key] + "' "))
  }
})

test('pure Korean spaces round-trip and ambiguous names never choose the first project', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime()
    const base = { paths, runtime, config: DEFAULT_CONFIG, name: '개발 작업' }
    const space = await performSaveSpace(base)
    assert.equal(loadNamedSpace(paths, base.name.normalize('NFD'))?.slug, space.slug)
    runtime.workspaces[1].name = runtime.workspaces[0].name
    await assert.rejects(() => performSaveSpace({ ...base, worktreeSelector: 'main' }), /ambiguous|multiple/i)
    const selected = await performSaveSpace({ ...base, worktreeSelector: 'id:' + runtime.workspaces[1].id })
    assert.equal(selected.sourceWorktreeId, runtime.workspaces[1].id)
    assert.equal(performDeleteSpace(paths, base.name), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('hooks defer duplicate sessions and the worker claims exactly one launch after settling', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime()
    const config = { ...DEFAULT_CONFIG, allowed_programs: ['claude'], auto_restore: true }
    runtime.observedAgents.push({ ...runtime.observedAgents[0], terminalId: 'term_2' })
    await performSave({ paths, config, runtime, trigger: 'manual' })
    const hook = { paths, config, runtime: makeRuntime(), cwd: '/ws/main', runtimeId: 'shared-boot' }
    assert.equal(handleHookRehydrate({ ...hook, handle: 'term_1' }), null)
    assert.equal(loadJournal(paths).claims['shared-boot'], undefined)
    const sent: string[] = []
    await performRestore({
      paths, config, mode: 'rehydrate', onlyUnclaimedForBoot: true,
      runtime: makeRuntime({ observedAgents: [], daemonGenerationId: 'shared-boot' }),
      executor: {
        async sendText(_handle, text) { sent.push(text) },
        async createTerminal() { throw new Error('unexpected creation') }
      }
    })
    assert.deepEqual(sent, [' claude --resume sess-claude-123456'])
    assert.ok(Object.keys(loadJournal(paths).claims['shared-boot'].panes).some((k) => k.startsWith('session:')))
    assert.equal(handleHookRehydrate({ ...hook, runtimeId: 'hook-only', handle: 'term_2' }), null)
    assert.equal(handleHookRehydrate({ ...hook, runtimeId: 'hook-only', handle: 'term_1' }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('saved workspace filters respect field prefixes and ambiguous terminal matches are blocked', () => {
  const runtime = runtimeWithDevServer()
  const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
  const snapshot = buildSnapshotFromInputs({ runtime, config, trigger: 'manual' })
  const pane = snapshot.workspaces[0].panes[0]
  pane.leafId = 'reused-leaf'
  const live = makeRuntime({ observedAgents: [] })
  live.terminals = live.terminals.map((t) => ({ ...t, handle: 'new-' + t.handle, leafId: 'reused-leaf', tabId: undefined }))
  const params = { runtime: live, config, snapshot, mode: 'restore' as const }
  const row = previewRestore({ ...params, worktreeFilter: 'branch:main' }).rows[0]
  assert.equal(row.decision, 'pane_busy')
  assert.match(row.reason, /ambiguous/)
  assert.throws(() => previewRestore({ ...params, worktreeFilter: 'name:/ws/main' }), /not found/)
})

test('legacy names, normalization collisions and very long spaces do not overwrite one another', async () => {
  const { root, paths } = tempPaths()
  try {
    const base = { paths, runtime: makeRuntime(), config: DEFAULT_CONFIG }
    const original = await performSaveSpace({ ...base, name: 'API 개발' })
    const legacy = join(paths.spacesDir, 'api.json')
    rmSync(join(paths.spacesDir, original.slug + '.json'))
    writeFileSync(legacy, JSON.stringify({ ...original, slug: 'api' }))
    assert.equal(loadNamedSpace(paths, original.name)?.name, original.name)
    assert.equal(loadNamedSpace(paths, 'API 운영'), null)
    const other = await performSaveSpace({ ...base, name: 'API 운영' })
    assert.equal(loadNamedSpace(paths, original.name)?.name, original.name)
    assert.equal(loadNamedSpace(paths, other.name)?.name, other.name)
    assert.equal(performDeleteSpace(paths, original.name), true)
    assert.equal(existsSync(legacy), false)
    await performSaveSpace({ ...base, name: 'a+b' })
    await assert.rejects(() => performSaveSpace({ ...base, name: 'a b' }), /different|collision/)
    assert.equal(performDeleteSpace(paths, 'a b'), false)
    assert.equal(loadNamedSpace(paths, 'a+b')?.name, 'a+b')
    const longName = '한글'.repeat(120)
    const first = await performSaveSpace({ ...base, name: longName + '1' })
    const second = await performSaveSpace({ ...base, name: longName + '2' })
    assert.ok(first.slug !== second.slug)
    assert.equal(loadNamedSpace(paths, first.name)?.slug, first.slug)
    assert.equal(loadNamedSpace(paths, second.name)?.slug, second.slug)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('changed clone launches are opt-in and only the selected pane opens a fresh tab once', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    const commands: Array<string | undefined> = []
    const executor: RestoreExecutor = {
      async sendText() { throw new Error('must never touch an existing terminal') },
      async createTerminal({ command }) { commands.push(command); return { terminalId: 'dest-' + commands.length } }
    }
    const common = { paths, runtime, executor, targetWorktreeId: runtime.workspaces[1].id }
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    const selected = { ...common, config, paneHandles: ['term_1'] }
    await assert.rejects(() => performApplyClone(selected), /changed|previous/i)
    await performApplyClone({ ...common, config: DEFAULT_CONFIG })
    await performApplyClone({ ...common, config })
    assert.deepEqual(commands, [undefined, undefined])
    const changed = performPlanClone({ ...common, config })
    assert.deepEqual(changed.rows[0].changedPanes, ['term_1'])
    assert.match(changed.rows[0].notes.join(' '), /npm run dev/)
    assert.throws(() => performPlanClone({ ...selected, paneHandles: ['term_2'] }), /changed|select/i)
    const plan = performPlanClone(selected)
    assert.equal(plan.rows[0].paneCount, 1)
    await performApplyClone({ ...selected, expectedPlanId: plan.planId })
    assert.deepEqual(commands, [undefined, undefined, 'cd /ws/other/api && npm run dev'])
    assert.equal(performPlanClone({ ...common, config }).warnings.length, 0)
    await assert.rejects(() => performApplyClone(selected), /changed|select/i)
    assert.equal(commands.length, 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('copy dry-runs require a valid destination and a project for a new worktree', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    runtime.workspaces[0].projectId = null
    const base = { paths, runtime, config: DEFAULT_CONFIG }
    assert.throws(() => performPlanClone(base), /destination|target workspace/)
    assert.throws(() => performPlanClone({ ...base, newWorktreeName: 'new' }), /projectId/)
    await performSaveSpace({ ...base, name: 'copy' })
    const executor: RestoreExecutor = {
      async sendText() { throw new Error('unexpected send') },
      async createTerminal() { throw new Error('unexpected create') }
    }
    for (const dryRun of [true, false]) {
      await assert.rejects(() => performOpenSpace({ ...base, executor, name: 'copy', dryRun }), /target workspace/)
    }
    assert.equal(loadJournal(paths).pending, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('opening two panes containing one agent session schedules only one resume and preserves both panes', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime({ observedAgents: [] })
    const config = { ...DEFAULT_CONFIG, allowed_programs: ['claude'] }
    const observed = makeRuntime()
    observed.observedAgents.push({ ...observed.observedAgents[0], terminalId: 'term_2' })
    const name = 'agent-layout'
    await performSaveSpace({ paths, runtime: observed, config, name })
    const commands: Array<string | undefined> = []
    const base = {
      paths, config, runtime, name, targetWorktreeId: runtime.workspaces[1].id,
      executor: {
        async sendText() { throw new Error('unexpected send') },
        async createTerminal({ command }: { command?: string }) {
          commands.push(command)
          return { terminalId: 'dest-' + commands.length }
        }
      }
    }
    const plan = await performOpenSpace({ ...base, dryRun: true })
    if (!plan.ok) throw new Error('unexpected lock')
    assert.match(plan.report.rows[0].notes.join(' '), /already scheduled/)
    await performOpenSpace({ ...base, expectedPlanId: plan.report.planId })
    assert.deepEqual(commands, ['claude --resume sess-claude-123456', undefined])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a damaged or missing latest record never quietly substitutes an older snapshot for automation', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'], auto_restore: true, auto_save: true }
    const runtime = runtimeWithDevServer()
    const base = { paths, config, runtime }
    const first = await performSave({ ...base, trigger: 'manual', nowMs: 1000 })
    const newer = await performSave({ ...base, trigger: 'manual', nowMs: 2000 })
    if (!first.ok || !newer.ok) throw new Error('Unexpected lock')
    const pointer = readFileSync(paths.latestFile, 'utf8')
    const file = readFileSync(newer.filePath, 'utf8')
    for (const broken of ['json', 'summary', 'pointer', 'lost', 'wrong-id', 'missing-file', 'profile', 'layout']) {
      writeFileSync(paths.latestFile, pointer)
      writeFileSync(newer.filePath, file)
      if (broken === 'json') writeFileSync(newer.filePath, '{')
      if (broken === 'summary') writeFileSync(newer.filePath, JSON.stringify({ ...newer.snapshot, summary: null }))
      if (broken === 'pointer') writeFileSync(paths.latestFile, '{')
      if (broken === 'lost') rmSync(paths.latestFile)
      if (broken === 'wrong-id') writeFileSync(newer.filePath, JSON.stringify({ ...newer.snapshot, id: 'incorrect' }))
      if (broken === 'missing-file') rmSync(newer.filePath)
      if (broken === 'profile' || broken === 'layout') {
        const malformed = JSON.parse(file)
        const ws = malformed.workspaces[0]
        if (broken === 'profile') ws.panes[0].agent = {
          sessionId: 'broken-session', agent: 'codex', profileExplicit: true, profileDir: 42
        }
        else ws.layout = { type: 'split', direction: 'vertical', first: null }
        writeFileSync(newer.filePath, JSON.stringify(malformed))
      }
      const status = await getReviveStatus(base)
      assert.match(status.snapshotWarning ?? '', /latest/i)
      const pointerOnly = broken === 'pointer' || broken === 'lost'
      assert.equal(status.latest?.id, pointerOnly ? newer.snapshot.id : first.snapshot.id)
      assert.throws(() => loadLatestSnapshot(paths), /latest/i)
      await assert.rejects(() => performSave({ ...base, trigger: 'timer' }), /latest/i)
      const calls: string[] = []
      const restore = {
        ...base, runtime: makeRuntime({ observedAgents: [] }), mode: 'rehydrate' as const,
        executor: {
          async sendText(id: string) { calls.push(id) },
          async createTerminal() { throw new Error('unexpected terminal') }
        }
      }
      await assert.rejects(() => performRestore({ ...restore, onlyUnclaimedForBoot: true }), /latest/i)
      assert.deepEqual(calls, [])
      await performRestore({ ...restore, snapshotSelector: first.snapshot.id, paneKeys: ['repo::/ws/main::term_1'] })
      assert.deepEqual(calls, ['term_1'])
    }
    const fresh = await performSave({ ...base, trigger: 'manual', nowMs: 3000 })
    assert.ok(fresh.ok && loadLatestSnapshot(paths)?.id === fresh.snapshot.id)
    assert.equal((await getReviveStatus(base)).snapshotWarning, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('diff ignores volatile identity and focus but detects commands, new panes and changed splits', () => {
  const runtime = runtimeWithDevServer()
  runtime.terminals[0].ptyId = 'persistent'
  const before = buildSnapshotFromInputs({ runtime, config: DEFAULT_CONFIG, trigger: 'manual' })
  runtime.terminals[0].handle = 'rotated'
  runtime.liveProcesses![0].handle = 'rotated'
  const layout = runtime.visualLayouts[0].root
  if (layout.type !== 'group') throw new Error('Expected a tab group')
  layout.tabs[0].panes = { type: 'terminal', handle: 'rotated', active: true }
  layout.activeTabId = 'tab_1'
  const after = buildSnapshotFromInputs({ runtime, config: DEFAULT_CONFIG, trigger: 'timer' })
  const same = compareSnapshots(before, after)
  assert.equal(same.workspaces.length, 0)
  assert.equal(same.panes.length, 0)
  assert.equal(same.counts.unchanged, 2)
  after.workspaces[0].panes[0].command = 'npm run private-placeholder'
  after.workspaces[0].panes[1].handle = 'another'
  after.workspaces[0].layout = { type: 'split', direction: 'vertical',
    first: { type: 'terminal', handle: 'rotated' }, second: { type: 'terminal', handle: 'another' } }
  after.workspaces.pop()
  const diff = compareSnapshots(before, after)
  assert.deepEqual(diff.counts, { added: 1, removed: 1, changed: 1, unchanged: 0 })
  assert.ok(diff.workspaces.some((row) => row.change === 'removed'))
  assert.ok(diff.workspaces.some((row) => row.fields.includes('layout')))
  assert.equal(JSON.stringify(diff).includes('private-placeholder'), false)
})

test('a previous pane cannot be inherited by both its old handle and its new PTY owner', () => {
  const runtime = runtimeWithDevServer()
  const config = { ...DEFAULT_CONFIG, auto_restore: true, auto_save: true, restore_commands: true, allowed_programs: ['npm'] }
  runtime.terminals[0].ptyId = 'persistent'
  const previousSnapshot = buildSnapshotFromInputs({ config, runtime, trigger: 'manual' })
  const idle = makeRuntime({ observedAgents: [] })
  idle.terminals[1].ptyId = 'persistent'
  const next = buildSnapshotFromInputs({ config, runtime: idle, trigger: 'timer', previousSnapshot })
  assert.deepEqual(next.workspaces[0].panes.filter((p) => p.command).map((p) => p.handle), ['term_2'])
})

test('acknowledgement also blocks duplicate sessions on other handles, while a new session remains eligible', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = makeRuntime()
    runtime.observedAgents.push({ ...runtime.observedAgents[0], terminalId: 'term_2' })
    const config = { ...DEFAULT_CONFIG, auto_restore: true, auto_save: true, allowed_programs: ['claude'] }
    const old = await performSave({ config, runtime, paths, trigger: 'manual' })
    if (!old.ok) throw new Error('Unexpected lock')
    const { generation } = beginMutation(paths, 'rehydrate', 'boot-1', [{
      targetKey: 'repo::/ws/main::term_1', worktreeId: 'repo::/ws/main', handle: 'term_1'
    }], old.snapshot.id)
    performAcknowledgeRecovery(paths, generation)
    const hook = { config, paths, runtime: makeRuntime(), cwd: '/ws/main' }
    assert.equal(handleHookRehydrate({ ...hook, handle: 'term_2', runtimeId: 'boot-2' }), null)
    const moved = makeRuntime()
    moved.terminals[0].handle = 'moved'
    moved.observedAgents[0].terminalId = 'moved'
    const timer = await performSave({ config, runtime: moved, paths, trigger: 'timer', force: true })
    if (!timer.ok) throw new Error('Unexpected lock')
    assert.equal(timer.snapshot.workspaces[0].panes.find((p) => p.handle === 'moved')?.autoRestoreBlocked, true)
    const live = { ...moved, observedAgents: [] }
    assert.equal(previewRestore({ config, runtime: live, snapshot: timer.snapshot, onlyUnclaimedForBoot: true }).counts.willResumeAgent, 0)
    assert.equal(handleHookRehydrate({ ...hook, handle: 'moved', runtimeId: 'boot-3' }), null)
    moved.observedAgents[0].sessionId = 'genuinely-new-123456'
    await performSave({ config, runtime: moved, paths, trigger: 'timer' })
    assert.equal(handleHookRehydrate({ ...hook, handle: 'moved', runtimeId: 'boot-4' }), null)
    assert.equal(loadJournal(paths).claims['boot-4'], undefined)
    const next = previewRestore({ config, runtime: live, snapshot: loadLatestSnapshot(paths), onlyUnclaimedForBoot: true })
    assert.equal(next.counts.willResumeAgent, 1)
    assert.equal(next.rows.find((r) => r.handle === 'moved')?.command, 'claude --resume genuinely-new-123456')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('running-session checks distinguish another provider, unrelated text and exact session selectors', () => {
  const config = { ...DEFAULT_CONFIG, allowed_programs: ['claude'] }
  const snapshot = buildSnapshotFromInputs({ runtime: makeRuntime(), config, trigger: 'manual' })
  const id = snapshot.workspaces[0].panes[0].agent!.sessionId
  const runtime = runtimeWithDevServer()
  const proc = runtime.liveProcesses![0]
  proc.handle = 'term_2'
  proc.argv = ['echo', id + '-unrelated']
  proc.command = proc.argv.join(' ')
  const first = () => previewRestore({ snapshot, runtime, config }).rows[0].decision
  assert.equal(first(), 'will_resume_agent')
  proc.argv = ['codex', 'resume', id]
  proc.command = proc.argv.join(' ')
  assert.equal(first(), 'will_resume_agent')
  proc.argv = ['claude', '--resume=' + id]
  proc.command = proc.argv.join(' ')
  assert.equal(first(), 'pane_busy')
  runtime.liveProcesses = []
  runtime.historySessions = [{ agent: 'codex', sessionId: id, title: 'other', running: true, workspaceId: null, branch: null, updatedAt: 1 }]
  assert.equal(first(), 'will_resume_agent')
  runtime.historySessions[0].agent = 'claude'
  assert.equal(first(), 'pane_busy')
})

test('a profile assignment in a hook command overrides the inherited home and survives scrubbing', () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, allowed_programs: ['codex'] }
    const runtime = makeRuntime({ observedAgents: [] })
    handleHookEvent({
      paths, handle: 'term_1', cwd: '/ws/main', phase: 'start', runtimeId: 'rt-1',
      command: "env CODEX_HOME='/profiles/team one' codex resume team-session-1 'private sample'",
      envHints: { CODEX_HOME: '/profiles/inherited' }
    })
    const hookRecords = loadPaneHookRecords(paths)
    const snapshot = buildSnapshotFromInputs({ runtime, config, hookRecords, trigger: 'manual' })
    const pane = snapshot.workspaces[0].panes[0]
    assert.equal(pane.agent?.profileDir, '/profiles/team one')
    assert.equal(JSON.stringify(Array.from(hookRecords)).includes('private sample'), false)
    assert.equal(previewRestore({ snapshot, runtime, config }).rows[0].command,
      "CODEX_HOME='/profiles/team one' codex resume team-session-1")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('history and restore agree when duplicate agent panes are missing or a live target is available', () => {
  const saved = makeRuntime()
  saved.observedAgents.push({ ...saved.observedAgents[0], terminalId: 'term_2' })
  const config = { ...DEFAULT_CONFIG, allowed_programs: ['claude'] }
  const snapshot = buildSnapshotFromInputs({ runtime: saved, config, trigger: 'manual' })
  for (const terminals of [[], [saved.terminals[1]]]) {
    const runtime = makeRuntime({ observedAgents: [], terminals })
    const status = previewRestore({ snapshot, runtime, config })
    const restore = previewRestore({ snapshot, runtime, config, mode: 'restore' })
    assert.equal(status.counts.paneBusy, 1)
    assert.equal(status.counts.willResumeAgent + status.counts.paneMissing, 1)
    assert.equal(restore.counts.willResumeAgent, 1)
    assert.equal(status.rows.find((p) => p.decision !== 'pane_busy')?.key, restore.rows.find((p) => p.decision === 'will_resume_agent')?.key)
  }
  const active = makeRuntime()
  active.observedAgents[0].state = 'working'
  assert.equal(previewRestore({ snapshot, runtime: active, config, mode: 'recreate' }).counts.willResumeAgent, 0)
})

test('a new worktree can be addressed by its assigned ID without duplicating tabs or flagging a path-only change', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    const config = { ...DEFAULT_CONFIG, restore_commands: true, allowed_programs: ['npm'] }
    const base = { paths, config, runtime }
    const calls: string[] = []
    const newWorktreeName = 'feature-copy'
    const assigned = 'repo::/ws/feature-copy'
    const executor: RestoreExecutor = {
      async createWorkspace() { calls.push('worktree'); return { workspaceId: assigned } },
      async createTerminal({ command }) { calls.push(command ?? 'blank'); return { terminalId: 'created-' + calls.length } },
      async sendText() { throw new Error('unexpected send') }
    }
    await performApplyClone({ ...base, executor, newWorktreeName })
    runtime.workspaces.push({ ...runtime.workspaces[1], id: assigned, name: newWorktreeName, path: '/ws/feature-copy' })
    const repeated = performPlanClone({ ...base, newWorktreeName })
    assert.equal(repeated.rows[0].action, 'unchanged')
    assert.equal(repeated.warnings.length, 0)
    const byId = performPlanClone({ ...base, targetWorktreeId: assigned })
    assert.equal(byId.rows[0].action, 'unchanged')
    await performApplyClone({ ...base, executor, targetWorktreeId: assigned })
    assert.deepEqual(calls, ['worktree', 'cd ./api && npm run dev', 'blank'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a damaged migration ledger cannot silently trigger a repeated clone', async () => {
  const { root, paths } = tempPaths()
  try {
    const runtime = runtimeWithDevServer()
    const base = { paths, runtime, config: DEFAULT_CONFIG, targetWorktreeId: runtime.workspaces[1].id }
    mkdirSync(paths.stateDir, { recursive: true })
    for (const damaged of ['{', '{"schemaVersion":2,"entries":{}}', '{"schemaVersion":1,"entries":{"bad":null}}']) {
      writeFileSync(paths.migratedFile, damaged)
      assert.throws(() => performPlanClone(base), /ledger/i)
      assert.equal(readFileSync(paths.migratedFile, 'utf8'), damaged)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('incomplete captured workspace identity cannot replace an established latest snapshot', async () => {
  const { root, paths } = tempPaths()
  try {
    const config = { ...DEFAULT_CONFIG, auto_save: true }
    const runtime = makeRuntime()
    const first = await performSave({ paths, config, runtime, trigger: 'manual' })
    if (!first.ok) throw new Error('Unexpected lock')
    runtime.terminals[0].worktreeId = ''
    await assert.rejects(() => performSave({ paths, config, runtime, trigger: 'timer' }), /workspace/i)
    assert.equal(loadLatestSnapshot(paths)?.id, first.snapshot.id)
    assert.equal(listSnapshots(paths).length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
