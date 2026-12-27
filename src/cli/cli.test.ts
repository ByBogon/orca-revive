import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assert, test } from 'orca/testing'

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
        { id: 'repo::/ws/demo', displayName: 'demo', path: '/ws/demo', branch: 'refs/heads/main', repoId: 'repo' }
      ]
    }
  }));
} else if (cmd === 'terminal send') {
  console.log(JSON.stringify({ ok: true, result: { accepted: true } }));
} else {
  console.log(JSON.stringify({ ok: true, result: {} }));
}
`
  writeFileSync(scriptPath, script, 'utf8')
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
    assert.match(confirmedOut, /Restore \(restore\) complete/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
