import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assert, test } from 'orca/testing'
import { isolateTestHome } from '../../tests/isolated-home'

isolateTestHome()

const CLI_BIN = resolve(process.cwd(), 'bin', 'orca-revive.mjs')

function createMockOrcaBin(dir: string): string {
  const scriptPath = join(dir, 'mock-orca.mjs')
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
const cmd = args.slice(0, 2).join(' ');
if (args[0] === 'status') {
  console.log(JSON.stringify({ ok: true, result: { runtime: { id: 'rt-mock-1' } } }));
} else if (cmd === 'terminal list') {
  console.log(JSON.stringify({
    ok: true,
    result: {
      terminals: [
        { handle: 'term_1', worktreeId: 'repo::/ws/demo', worktreePath: '/ws/demo', branch: 'refs/heads/main', tabId: 'tab_1', title: 'Claude' }
      ],
      visualLayouts: [
        {
          worktreeId: 'repo::/ws/demo',
          worktreePath: '/ws/demo',
          root: { type: 'group', tabs: [{ tabId: 'tab_1', title: 'Claude', panes: { type: 'terminal', handle: 'term_1', tabId: 'tab_1' } }] }
        }
      ]
    }
  }));
} else if (cmd === 'agent list') {
  console.log(JSON.stringify({
    ok: true,
    result: {
      agents: [
        { terminalId: 'term_1', worktreeId: 'repo::/ws/demo', agent: 'claude', sessionId: 'sess-mock-1234', state: 'done', updatedAt: 1000 }
      ]
    }
  }));
} else if (cmd === 'worktree list') {
  console.log(JSON.stringify({
    ok: true,
    result: {
      worktrees: [
        { id: 'repo::/ws/demo', displayName: 'demo', hostId: 'local', path: '/ws/demo', branch: 'refs/heads/main', repoId: 'repo' }
      ]
    }
  }));
} else if (cmd === 'terminal send') {
  console.log(JSON.stringify({ ok: true, result: { accepted: true } }));
} else {
  console.log(JSON.stringify({ ok: true, result: {} }));
}
`
  writeFileSync(scriptPath, script.replaceAll("'/ws/demo'", JSON.stringify(dir)), 'utf8')
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

test('CLI runs end-to-end save, status, preview, space, and restore JSON contracts', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-cli-'))
  try {
    const configDir = join(root, 'config')
    const stateDir = join(root, 'state')
    const mockOrca = createMockOrcaBin(root)
    const common = ['--config-dir', configDir, '--state-dir', stateDir, '--orca-bin', mockOrca, '--json']

    const manifestVer = (
      JSON.parse(readFileSync(resolve(process.cwd(), 'orca-plugin.json'), 'utf8')) as { version: string }
    ).version
    const help = execFileSync(process.execPath, [CLI_BIN, '--help'], { encoding: 'utf8' })
    assert.ok(help.includes(`orca-revive v${manifestVer}`), `Expected help to contain orca-revive v${manifestVer}`)

    const zshInit = execFileSync(process.execPath, [CLI_BIN, 'init', 'zsh'], { encoding: 'utf8' })
    assert.match(zshInit, /__orca_revive_preexec/)

    // Save snapshot
    const saveOut = JSON.parse(execFileSync(process.execPath, [CLI_BIN, ...common, 'save'], { encoding: 'utf8' }))
    assert.equal(saveOut.result.snapshot.summary.agentPaneCount, 1)

    // Status reports latest snapshot
    const statusOut = JSON.parse(execFileSync(process.execPath, [CLI_BIN, ...common, 'status'], { encoding: 'utf8' }))
    assert.equal(statusOut.result.latest.id, saveOut.result.snapshot.id)
    assert.equal(statusOut.result.readiness.snapshotId, saveOut.result.snapshot.id)
    assert.equal(statusOut.result.readiness.counts.candidate, 0)

    // Save a second snapshot, delete the second one, and confirm latest falls back to the first
    const saveOut2 = JSON.parse(execFileSync(process.execPath, [CLI_BIN, ...common, 'save'], { encoding: 'utf8' }))
    assert.notEqual(saveOut2.result.snapshot.id, saveOut.result.snapshot.id)
    const delLatest = JSON.parse(
      execFileSync(process.execPath, [CLI_BIN, ...common, 'delete', saveOut2.result.snapshot.id], { encoding: 'utf8' })
    )
    assert.equal(delLatest.result.deleted, true)
    assert.equal(delLatest.result.nextLatestId, saveOut.result.snapshot.id)
    const delLast = JSON.parse(
      execFileSync(process.execPath, [CLI_BIN, ...common, 'snapshot', 'delete', saveOut.result.snapshot.id], { encoding: 'utf8' })
    )
    assert.equal(delLast.result.deleted, true)
    assert.equal(delLast.result.nextLatestId, null)

    // Space save & list
    const spaceOut = JSON.parse(
      execFileSync(process.execPath, [CLI_BIN, ...common, 'space', 'save', 'demo-space'], { encoding: 'utf8' })
    )
    assert.equal(spaceOut.result.slug, 'demo-space')
    const spaceList = JSON.parse(
      execFileSync(process.execPath, [CLI_BIN, ...common, 'space', 'list'], { encoding: 'utf8' })
    )
    assert.equal(spaceList.result.spaces.length, 1)

    // hook-event preserves quoted arguments in argv
    execFileSync(
      process.execPath,
      [
        CLI_BIN,
        '--config-dir', configDir,
        '--state-dir', stateDir,
        'hook-event',
        '--phase', 'start',
        '--handle', 'term_quote',
        '--cwd', '/ws/demo',
        '--command', 'ssh -o "ProxyCommand=nc %h %p" prod'
      ],
      { encoding: 'utf8' }
    )
    const hookJson = JSON.parse(readFileSync(join(stateDir, 'panes', 'term_quote.json'), 'utf8'))
    assert.deepEqual(hookJson.argv, ['ssh', '-o', 'ProxyCommand=nc %h %p', 'prod'])

    // restore prompts unless --yes (or --json) is passed: non-TTY without --yes aborts safely
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, 'config.toml'), 'allowed_programs = ["claude"]\nresume_agents = true\n', 'utf8')
    const saveForRestore = JSON.parse(execFileSync(process.execPath, [CLI_BIN, ...common, 'save'], { encoding: 'utf8' }))
    let abortedStatus = 0
    let abortedStdout = ''
    try {
      execFileSync(
        process.execPath,
        [CLI_BIN, '--config-dir', configDir, '--state-dir', stateDir, '--orca-bin', mockOrca, 'restore', '--snapshot', saveForRestore.result.snapshot.id],
        { encoding: 'utf8' }
      )
    } catch (err) {
      const e = err as { status?: number; stdout?: string }
      abortedStatus = e.status ?? 0
      abortedStdout = String(e.stdout ?? '')
    }
    assert.equal(abortedStatus, 1)
    assert.match(abortedStdout, /Aborted\./)

    const confirmedOut = execFileSync(
      process.execPath,
      [CLI_BIN, '--config-dir', configDir, '--state-dir', stateDir, '--orca-bin', mockOrca, 'restore', '--snapshot', saveForRestore.result.snapshot.id, '--yes'],
      { encoding: 'utf8' }
    )
    assert.match(confirmedOut, /Restore \(restore\).*0 verified, 1 unverified/)
    assert.match(confirmedOut, /term_1.*unverified/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI hook-event scrubs agent prompts and retains only exact session metadata', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-hook-cli-'))
  try {
    const stateDir = join(root, 'state')
    const record = (handle: string, command: string) => {
      execFileSync(process.execPath, [
        CLI_BIN, '--state-dir', stateDir, '--config-dir', join(root, 'config'),
        'hook-event', '--phase', 'start', '--runtime-id', 'rt-test',
        '--handle', handle, '--cwd', '/ws/main', '--command', command
      ], { encoding: 'utf8', env: { HOME: root, ORCA_USER_DATA_PATH: join(root, 'orca') } })
      return JSON.parse(readFileSync(join(stateDir, 'panes', handle + '.json'), 'utf8'))
    }

    const fresh = record('term_new', 'codex "fixture prompt text"')
    const resumed = record('term_resume', 'codex resume sess-cli-123456')
    assert.equal(JSON.stringify(fresh).includes('fixture prompt text'), false)
    assert.equal(fresh.agent, 'codex')
    assert.equal(resumed.sessionId, 'sess-cli-123456')
    assert.deepEqual(resumed.argv, ['codex'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('hook-event removes prompts for configured launchers and indirect agent launches', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-launchers-'))
  try {
    writeFileSync(join(root, 'config.toml'), [
      '[[agent_launchers]]',
      'agent = "claude"',
      'executable = "claude-custom"',
      'match_env = { CLAUDE_CONFIG_DIR = "/profiles/custom" }'
    ].join('\n'), 'utf8')
    for (const invocation of ['claude-custom', 'env FOO=1 codex', 'npx --yes codex', 'node /opt/bin/codex']) {
      execFileSync(process.execPath, [
        CLI_BIN, '--state-dir', root, '--config-dir', root,
        'hook-event', '--phase', 'start', '--handle', 'term_test', '--runtime-id', 'rt-test',
        '--command', invocation + ' "private fixture prompt"'
      ], { env: { HOME: root, CLAUDE_CONFIG_DIR: '/profiles/custom' } })
      const record = readFileSync(join(root, 'panes', 'term_test.json'), 'utf8')
      assert.equal(record.includes('private fixture prompt'), false, invocation)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI fails a rejected send and exposes partial recovery instead of claiming success', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-refused-'))
  try {
    const mock = createMockOrcaBin(root)
    writeFileSync(mock, readFileSync(mock, 'utf8').replace('accepted: true', 'accepted: false'), 'utf8')
    writeFileSync(join(root, 'config.toml'), 'allowed_programs = ["claude"]\n', 'utf8')
    const run = (...args: string[]) => execFileSync(process.execPath, [
      CLI_BIN, '--config-dir', root, '--state-dir', root, '--orca-bin', mock, '--json', ...args
    ], {
      encoding: 'utf8',
      env: { ...process.env, HOME: root, ZDOTDIR: root, ORCA_USER_DATA_PATH: join(root, 'orca') }
    })
    run('save')
    assert.throws(() => run('restore', '--yes'), (err: unknown) => (err as { status: number }).status === 1)
    const journal = JSON.parse(run('recovery', 'inspect')).result
    assert.equal(journal.pending.state, 'partial')
    assert.equal(journal.pending.targets[0].status, 'failed')
    assert.deepEqual(journal.claims, {})
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI preview, dry run and execution use hook state and the exact saved handle filter', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-preview-'))
  try {
    const mock = createMockOrcaBin(root)
    writeFileSync(join(root, 'config.toml'), 'allowed_programs = ["claude"]\n', 'utf8')
    const run = (...args: string[]) => execFileSync(process.execPath, [
      CLI_BIN, '--config-dir', root, '--state-dir', root, '--orca-bin', mock, ...args
    ], { encoding: 'utf8', env: { ...process.env, HOME: root, ZDOTDIR: root, ORCA_USER_DATA_PATH: join(root, 'orca') } })
    run('save', '--json')
    assert.match(run('preview', '--pane', 'term_1'), /claude --resume sess-mock-1234/)
    assert.throws(() => run('restore', '--pane', 'typo', '--yes', '--json'))
    run('hook-event', '--phase', 'start', '--handle', 'term_1', '--command', 'npm run dev')
    for (const command of [['preview'], ['restore', '--dry-run']]) {
      const result = JSON.parse(run(...command, '--pane=term_1', '--json')).result
      assert.equal(result.counts.paneBusy, 1)
      assert.equal(result.counts.willResumeAgent, 0)
    }
    assert.equal(JSON.parse(run('restore', '--yes', '--json', '--pane', 'term_1')).result.executed, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a configured wrapper preserves only an exact explicit resume ID and its launcher', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-revive-wrapper-'))
  try {
    writeFileSync(join(root, 'config.toml'), [
      'allowed_programs = ["claude-custom"]', '[[agent_launchers]]', 'agent = "claude"',
      'executable = "claude-custom"', 'match_env = { CLAUDE_CONFIG_DIR = "/profiles/custom" }'
    ].join('\n'), 'utf8')
    const env = { ...process.env, CLAUDE_CONFIG_DIR: '/profiles/custom' }
    execFileSync(process.execPath, [
      CLI_BIN, '--config-dir', root, '--state-dir', root, 'hook-event', '--phase', 'start',
      '--handle', 'term_wrapper', '--command', 'claude-custom --resume session-777 "private wrapper prompt"'
    ], { env })
    const record = readFileSync(join(root, 'panes', 'term_wrapper.json'), 'utf8')
    assert.equal(record.includes('private wrapper prompt'), false)
    assert.equal(JSON.parse(record).sessionId, 'session-777')
    assert.equal(JSON.parse(record).agent, 'claude')
    assert.deepEqual(JSON.parse(record).argv, ['claude-custom'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('human recovery inspection shows the assigned worktree after a partial clone', () => {
  const root = process.env.ORCA_REVIVE_STATE_DIR!
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'journal.json'), JSON.stringify({
    schemaVersion: 1,
    pending: {
      mode: 'clone', state: 'partial', generation: 'gen-partial', runtimeId: 'rt-test',
      startedAt: '2026-12-27T00:00:00Z',
      targets: [{
        targetKey: 'clone:source', status: 'failed', worktreeId: 'target-ws-456',
        updatedAt: '2026-12-27T00:00:01Z'
      }]
    }
  }))
  const out = execFileSync(process.execPath, [
    CLI_BIN, '--state-dir', root, 'recovery', 'inspect'
  ], { encoding: 'utf8' })
  assert.match(out, /target-ws-456/)
})

function isolatedReviewCli() {
  const dir = process.env.HOME!
  const mock = createMockOrcaBin(dir)
  const config = process.env.ORCA_REVIVE_CONFIG_DIR!
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'config.toml'), 'allowed_programs = ["claude"]\n')
  return (...args: string[]) => JSON.parse(execFileSync(process.execPath,
    [CLI_BIN, '--orca-bin', mock, '--json', ...args], { encoding: 'utf8' })).result
}

test('restore rejects an unrecognized pane flag before performing any actions', () => {
  const cli = isolatedReviewCli()
  const id = cli('save').snapshot.id
  const preview = cli('restore', '--snapshot', id, '--dry-run')
  assert.equal(preview.counts.willResumeAgent, 1)
  let executed = 0
  try {
    executed = cli('restore', '--snapshot', id, '--panes', 'other').executed
  } catch {
    // Invalid selectors may be rejected explicitly.
  }
  assert.equal(executed, 0)
})

test('delete --dry-run cannot remove the only retained snapshot', () => {
  const cli = isolatedReviewCli()
  const id = cli('save').snapshot.id
  try {
    cli('delete', id, '--dry-run')
  } catch {
    // Refusing unsupported options also preserves the snapshot.
  }
  assert.deepEqual(cli('list').snapshots.map((s: { id: string }) => s.id), [id])
})

test('read-only status can show the last valid snapshot when the newest file is damaged', () => {
  const cli = isolatedReviewCli()
  const firstId = cli('save').snapshot.id
  const latestId = cli('save').snapshot.id
  const state = process.env.ORCA_REVIVE_STATE_DIR!
  writeFileSync(join(state, 'snapshots', latestId + '.json'), '{')
  assert.equal(cli('list').snapshots[0].id, firstId)
  assert.equal(cli('status').latest?.id, firstId)
})

test('space open without a destination cannot promise a copy that fails input validation', () => {
  const cli = isolatedReviewCli()
  cli('space', 'save', 'sample')
  const run = (...flags: string[]) => {
    try {
      const plan = cli('space', 'open', 'sample', ...flags)
      return plan.totalToCreate > 0
    } catch (err) {
      const message = (err as { stdout?: string }).stdout ?? ''
      assert.match(message, /target workspace|new-worktree|destination/)
      return false
    }
  }
  const canApply = run('--dry-run')
  assert.equal(canApply, run('--yes'))
})

test('invalid options, combinations, duplicate values and stray arguments fail as JSON before deletion or restore', () => {
  const cli = isolatedReviewCli()
  const id = cli('save').snapshot.id
  for (const args of [
    ['delete', id, '--dry-run=false'], ['delete', id, 'other'], ['snapshot', 'delete', id, '--force'],
    ['restore', '--panes', 'none'], ['restore', '--worktree', '--dry-run'],
    ['restore', '--file', id, '--snapshot', id], ['restore', '--recreate', '--rehydrate'],
    ['restore', '--snapshot', id, '--snapshot', id], ['restore', '--pane='], ['save', '--dry-run'],
    ['clone', '--new-worktree', 'new', '--to', 'id:demo'], ['space', 'delete', 'missing', '--typo'],
    ['space', 'open', 'test', '--worktree', 'demo', '--new-worktree', 'new'], ['list', '-x'],
    ['list', '--state-dir', 'relative']
  ]) {
    assert.throws(() => cli(...args), (err: unknown) => {
      const out = JSON.parse((err as { stdout: string }).stdout)
      return out.error?.code === 'invalid_params'
    })
  }
  assert.equal(cli('list').snapshots[0].id, id)
  assert.deepEqual(cli('recovery', 'inspect').claims, {})
})

test('both delete previews return wouldDelete and do not change the saved records', () => {
  const cli = isolatedReviewCli()
  const id = cli('save').snapshot.id
  cli('space', 'save', '이름')
  for (const target of [['delete', id], ['snapshot', 'delete', id], ['space', 'delete', '이름']]) {
    const preview = cli(...target, '--dry-run')
    assert.equal(preview.dryRun, true)
    assert.equal(preview.wouldDelete, true)
    assert.equal(preview.deleted, false)
  }
  assert.equal(cli('list').snapshots[0].id, id)
  assert.equal(cli('space', 'list').spaces[0].name, '이름')
  assert.equal(cli('space', 'delete', '없는 이름', '--dry-run').wouldDelete, false)
})

test('pinned snapshots survive retention, require unpinning before deletion, and accept only retained IDs', () => {
  const cli = isolatedReviewCli()
  writeFileSync(join(process.env.ORCA_REVIVE_CONFIG_DIR!, 'config.toml'), 'retention = 1\n')
  const first = cli('save')
  const id = first.snapshot.id
  assert.throws(() => cli('pin', first.filePath))
  assert.equal(cli('pin', id).pinned, true)
  assert.equal(cli('status').latest.pinned, true)
  assert.equal(cli('snapshot', 'pin', id).pinned, true)
  cli('save')
  const latest = cli('save').snapshot.id
  const items = cli('list').snapshots
  assert.deepEqual(items.map((s: { id: string }) => s.id), [latest, id])
  assert.equal(items[1].pinned, true)
  assert.equal(cli('delete', id, '--dry-run').wouldDelete, false)
  assert.throws(() => cli('delete', id))
  assert.equal(cli('snapshot', 'unpin', id).pinned, false)
  assert.equal(cli('list').snapshots.length, 2)
  const fresh = cli('save').snapshot.id
  assert.deepEqual(cli('list').snapshots.map((s: { id: string }) => s.id), [fresh])
  assert.throws(() => cli('unpin', id))
})

test('diff compares selected retained records offline and never exports commands or agent IDs', () => {
  const cli = isolatedReviewCli()
  const first = cli('save')
  assert.throws(() => cli('diff'))
  const second = cli('save')
  const third = cli('save')
  const pane = second.snapshot.workspaces[0].panes[0]
  pane.cwd = '/ws/demo/subdir'
  pane.agent.sessionId = 'new-private-session'
  pane.agent.profileDir = '/private/profile'
  pane.agent.profileExplicit = true
  writeFileSync(second.filePath, JSON.stringify(second.snapshot))
  const result = cli('diff')
  assert.equal(result.fromId, second.snapshot.id)
  assert.equal(result.toId, third.snapshot.id)
  assert.equal(result.counts.changed, 1)
  assert.deepEqual(result.panes[0].fields, ['cwd', 'session', 'profile'])
  assert.equal(cli('diff', first.snapshot.id).counts.changed, 0)
  assert.equal(cli('snapshot', 'diff', first.snapshot.id, second.snapshot.id).counts.changed, 1)
  assert.equal(/sess-mock-1234|new-private-session|private\/profile|--resume/.test(JSON.stringify(result)), false)
  assert.throws(() => cli('diff', first.filePath, second.snapshot.id))
  assert.throws(() => cli('diff', 'nonexistent'))
})

function doctorCli(...args: string[]) {
  try {
    const output = execFileSync(process.execPath, [CLI_BIN, 'doctor', '--json', ...args], { encoding: 'utf8' })
    return { code: 0, output, report: JSON.parse(output).result }
  } catch (err) {
    const { status, stdout } = err as { status: number; stdout: string }
    return { code: status, output: stdout, report: JSON.parse(stdout).result }
  }
}

test('doctor is local, read-only, tolerates missing setup, and never invokes the host binary', () => {
  const root = process.env.HOME!
  const orca = join(root, 'diagnostic-fixture')
  const touched = join(root, 'called')
  writeFileSync(orca, '#!/bin/sh\necho called > "' + touched + '"\nexit 1\n')
  chmodSync(orca, 0o755)
  const fresh = doctorCli('--orca-bin', orca)
  assert.equal(fresh.code, 0)
  assert.equal(fresh.report.counts.error, 0)
  assert.ok(fresh.report.counts.warning > 0)
  const ids = fresh.report.checks.map((c: { id: string }) => c.id)
  for (const id of ['node', 'orca', 'cli', 'hooks', 'config', 'state', 'snapshots', 'journal', 'lock']) {
    assert.ok(ids.includes(id))
  }
  assert.equal(existsSync(process.env.ORCA_REVIVE_CONFIG_DIR!), false)
  assert.equal(existsSync(process.env.ORCA_REVIVE_STATE_DIR!), false)
  assert.equal(existsSync(touched), false)
  assert.equal(existsSync(join(root, '.zshrc')), false)
  const missing = doctorCli('--orca-bin', join(root, 'does-not-exist'))
  assert.equal(missing.code, 1)
  assert.ok(missing.report.checks.some((c: { id: string; level: string }) => c.id === 'orca' && c.level === 'error'))
})

test('doctor reports independent damaged files together without printing saved inputs or modifying evidence', () => {
  const cli = isolatedReviewCli()
  const latest = cli('save')
  const config = join(process.env.ORCA_REVIVE_CONFIG_DIR!, 'config.toml')
  const journal = join(process.env.ORCA_REVIVE_STATE_DIR!, 'journal.json')
  const marker = 'private-test-fragment'
  writeFileSync(config, 'auto_save = ' + marker)
  writeFileSync(journal, JSON.stringify({ schemaVersion: 1, pending: { command: marker } }))
  writeFileSync(latest.filePath, '{' + marker)
  const before = [config, journal, latest.filePath].map((p) => readFileSync(p, 'utf8'))
  const inspected = doctorCli()
  assert.equal(inspected.code, 1)
  assert.ok(inspected.report.counts.error >= 3)
  for (const id of ['config', 'journal', 'snapshots']) {
    assert.ok(inspected.report.checks.some((c: { id: string; level: string; hint?: string }) =>
      c.id === id && c.level === 'error' && c.hint))
  }
  assert.equal(inspected.output.includes(marker), false)
  assert.deepEqual([config, journal, latest.filePath].map((p) => readFileSync(p, 'utf8')), before)
  assert.equal(existsSync(join(process.env.ORCA_REVIVE_STATE_DIR!, 'operation.lock')), false)
})

test('CLI status exposes explicit keys and remains readable with an invalid opt-out', () => {
  const cli = isolatedReviewCli()
  const config = join(process.env.ORCA_REVIVE_CONFIG_DIR!, 'config.toml')
  writeFileSync(config, 'auto_restore = false\nallowed_programs = []\n')
  assert.deepEqual(cli('status').config.fileKeys, ['auto_restore', 'allowed_programs'])
  writeFileSync(config, 'auto_restore = private-test-input')
  const status = cli('status')
  assert.equal(status.config.auto_restore, false)
  assert.equal(status.config.auto_save, false)
  assert.ok(status.config.error)
  assert.equal(status.config.error.includes('private-test-input'), false)
  assert.throws(() => cli('save'))
})

test('an incomplete CLI listing cannot replace a valid save or recreate unseen panes', () => {
  const cli = isolatedReviewCli()
  const id = cli('save').snapshot.id
  const mock = join(process.env.HOME!, 'mock-orca.mjs')
  const clean = readFileSync(mock, 'utf8')
  for (const key of ['worktrees', 'terminals']) {
    writeFileSync(mock, clean.replace(key + ': [', 'truncated: true, ' + key + ': ['))
    assert.throws(() => cli('autosave', '--force'))
    assert.throws(() => cli('restore', '--snapshot', id))
    assert.deepEqual(cli('list').snapshots.map((s: { id: string }) => s.id), [id])
    assert.deepEqual(cli('recovery', 'inspect').claims, {})
  }
})

test('an invalid explicit Orca executable never falls through to another host for a save', () => {
  const root = process.env.HOME!
  const mock = createMockOrcaBin(root)
  assert.throws(() => execFileSync(process.execPath, [CLI_BIN, '--json', '--orca-bin', join(root, 'missing-orca'), 'save'], {
    encoding: 'utf8', env: { ...process.env, ORCA_BIN: mock }
  }))
  assert.equal(existsSync(join(process.env.ORCA_REVIVE_STATE_DIR!, 'latest.json')), false)
})

test('CLI can review history and recheck exactly one identified attempt without rewriting it', () => {
  const cli = isolatedReviewCli()
  const id = cli('save').snapshot.id
  const result = cli('restore', '--snapshot', id)
  assert.equal(result.unverified, 1)
  const file = join(process.env.ORCA_REVIVE_STATE_DIR!, 'journal.json')
  const before = readFileSync(file, 'utf8')
  const history = cli('recovery', 'history')
  assert.equal(history.reports[0].unverified, 1)
  assert.equal(JSON.stringify(history).includes('term_1'), false)
  const checked = cli('recovery', 'recheck', '--snapshot', id, '--pane', 'term_1')
  assert.equal(checked.state, 'unverified')
  assert.deepEqual(cli('recovery', 'history'), history)
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.throws(() => cli('recovery', 'recheck', '--snapshot', id, '--pane', 'term_1', '--pane', 'term_1'))
  assert.throws(() => cli('recovery', 'recheck', '--snapshot', id, '--pane', 'gone'))
  cli('save')
  assert.equal(cli('status', '--snapshot', id).readiness.scope, 'selected')
})

test('protection is separate from pinning and must be explicitly released by ID', () => {
  const cli = isolatedReviewCli()
  const previous = cli('save').snapshot.id
  const latest = cli('save').snapshot.id
  const pointer = join(process.env.ORCA_REVIVE_STATE_DIR!, 'latest.json')
  writeFileSync(pointer, JSON.stringify({ ...JSON.parse(readFileSync(pointer, 'utf8')),
    protectedId: previous, protectionReason: 'empty' }))
  assert.equal(cli('status').protection.protectedId, previous)
  assert.equal(cli('delete', previous, '--dry-run').wouldDelete, false)
  assert.equal(cli('diff', previous, latest).fromId, previous)
  assert.throws(() => cli('snapshot', 'release', previous))
  assert.equal(cli('snapshot', 'release', previous, '--yes').released, previous)
  assert.equal(cli('status').protection, undefined)
  assert.equal(cli('list').snapshots.length, 2)
})

test('hook event recording requires a verified allowed workspace as well as an allowed cwd', () => {
  const root = process.env.HOME!
  const hidden = join(root, '비공개')
  const configDir = process.env.ORCA_REVIVE_CONFIG_DIR!
  mkdirSync(hidden)
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'config.toml'), 'exclude_roots = [' + JSON.stringify(hidden) + ']')
  const mock = createMockOrcaBin(root)
  const event = (handle: string, cwd: string, phase = 'start') => execFileSync(process.execPath,
    [CLI_BIN, '--orca-bin', mock, 'hook-event', '--phase', phase, '--cwd', cwd, '--handle', handle, '--command', 'npm test'])
  const record = (handle: string) => join(process.env.ORCA_REVIVE_STATE_DIR!, 'panes', handle + '.json')
  event('term_1', hidden)
  event('term_1', hidden, 'end')
  event('unknown', root)
  assert.equal(existsSync(record('term_1')), false)
  assert.equal(existsSync(record('unknown')), false)
  event('term_1', root)
  assert.equal(existsSync(record('term_1')), true)
})

test('doctor --share is read-only and has the same exit status on a damaged setup', () => {
  const marker = 'private-user-or-session'
  const root = process.env.HOME!
  const missing = join(root, marker)
  const normal = doctorCli('--orca-bin', missing)
  const shared = doctorCli('--share', '--orca-bin', missing)
  assert.equal(shared.code, normal.code)
  assert.equal(shared.code, 1)
  assert.deepEqual(Object.keys(shared.report).sort(), ['checks', 'nodeMajor', 'os', 'support', 'version'])
  assert.equal(shared.report.version, JSON.parse(readFileSync('orca-plugin.json', 'utf8')).version)
  assert.equal(shared.output.includes(marker) || shared.output.includes(root) || /message|hint|startedAt/.test(shared.output), false)
  assert.ok(shared.report.checks.some((c: { id: string; level: string }) => c.id === 'orca' && c.level === 'error'))
  assert.equal(existsSync(process.env.ORCA_REVIVE_STATE_DIR!), false)
})

test('a failed workspace listing prevents CLI automatic saves from manufacturing an empty snapshot', () => {
  const root = process.env.HOME!
  const bin = createMockOrcaBin(root)
  const run = (command: string) => execFileSync(process.execPath, [CLI_BIN, '--orca-bin', bin, '--json', command, ...(command === 'autosave' ? ['--force'] : [])],
    { encoding: 'utf8' })
  const first = JSON.parse(run('save')).result
  writeFileSync(bin, readFileSync(bin, 'utf8').replace("const args = process.argv.slice(2);",
    "const args = process.argv.slice(2); if (args[0] === 'worktree') process.exit(1);" +
    "if (args[0] === 'terminal') { console.log(JSON.stringify({ result: { terminals: [], visualLayouts: [] } })); process.exit(0) }"))
  assert.throws(() => run('autosave'))
  const list = JSON.parse(run('list')).result.snapshots
  assert.equal(list.length, 1)
  assert.equal(list[0].id, first.snapshotId ?? first.snapshot?.id)
})
