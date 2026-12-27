import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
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
import { installCliAndHooks } from './install-cli'
import { resolveDaemonGenerationId, resolvePaths } from './paths'
import { previewRestore, type RestoreExecutor } from './restore'
import {
  beginMutation,
  listSnapshots,
  loadJournal,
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
    runtimeId: 'rt-1',
    workspaces: [
      {
        id: 'repo::/ws/main',
        name: 'main',
        path: '/ws/main',
        branch: 'refs/heads/main',
        projectId: 'repo',
        project: 'demo',
        kind: 'worktree',
        terminalCount: 2
      },
      {
        id: 'repo::/ws/other',
        name: 'other',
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

    // When agent is no longer running, hook rehydrate matches by ptyId even with rotated handle.
    const cmd = handleHookRehydrate({
      paths,
      config: cfg,
      handle: 'term_rotated_999',
      ptyId: 'repo::/ws/main@@a1b2c3d4',
      runtimeId: 'daemon-v1:testboot',
      cwd: '/ws/main'
    })
    assert.equal(cmd, 'claude --resume sess-pty-999999')
    // Second call in same daemon generation returns null (already claimed).
    assert.equal(
      handleHookRehydrate({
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
    const { paths } = tempPaths()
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
      rmSync(paths.stateDir, { recursive: true, force: true })
      rmSync(paths.configDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
