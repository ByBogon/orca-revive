// Real Node, PowerShell, profile, CLI and worker. Only the Orca desktop, PTY
// generation, terminal list and keyboard are fixtures. Never load a real profile.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

assert.equal(process.platform, 'win32', 'Run this smoke test on Windows.')
if (!process.features?.typescript && !process.execArgv.includes('--experimental-strip-types')) {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit' })
  process.exit(result.status ?? 1)
}
registerHooks({
  resolve(name, context, next) {
    return next(name.startsWith('.') && !name.endsWith('.ts') ? name + '.ts' : name, context)
  }
})

const repo = process.cwd()
const cli = resolve('bin/orca-revive.mjs')
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'revive Windows ')))
const workspace = join(root, 'work')
const project = join(workspace, "작업 폴더 [1]'s")
const marker = join(project, 'launched.jsonl')
const profile = join(root, 'redirected documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1')
const daemon = join(root, 'orca', 'daemon', 'pty-host-v2.pid')
const command = "node fixture.cjs 'hello world' '문자열' 'can''t' --port 3000"
const original = '\uFEFF# 기존 프로필\r\n$global:UserProfileLoaded = $true\r\n'
const terminal = {
  handle: 'term_old', ptyId: 'pty_old', worktreeId: 'work', worktreePath: workspace, branch: 'main',
  tabId: 'tab_1', leafId: 'leaf_1', connected: true, writable: true, executionHostId: 'local'
}
const settings = { autoRestore: false, allowedPrograms: 'node' }
const handlers = new Map()
const calls = []
const errors = []
const noop = () => ({ dispose() {} })
const host = {
  api: { minor: 10 },
  panels: { handle(name, fn) { handlers.set(name, fn); return noop() }, post() {} },
  commands: { register: noop }, events: { on: noop },
  settings: { get: async () => settings, onDidChange: noop },
  storage: { get: async () => null, set: async () => {} },
  log: msg => errors.push(msg),
  host: {
    has: () => true,
    async call(name) {
      calls.push(name)
      switch (name) {
        case 'workspace.list': return { workspaces: [{ id: 'work', name: 'Example', hostId: 'local', path: workspace,
          branch: 'main', kind: 'worktree', status: { terminalCount: 1 } }] }
        case 'terminal.list': return { terminals: [{ id: terminal.handle, title: 'PowerShell' }] }
        case 'agents.list': return { agents: [] }
        case 'agent.listSessions': return { sessions: [] }
        case 'statusBar.update': return {}
        default: throw new Error('Unexpected host request: ' + name)
      }
    }
  }
}

function boot(n) {
  writeFileSync(daemon, JSON.stringify({ pid: process.pid, startedAtMs: n * 1000 }))
  writeFileSync('layout.json', JSON.stringify({ terminals: [terminal], visualLayouts: [] }))
}
function run(...args) {
  return JSON.parse(execFileSync(process.execPath, [cli, '--json', ...args], { encoding: 'utf8', timeout: 20000 })).result
}
function paneEnv() {
  return { ...process.env, ORCA_TERMINAL_HANDLE: terminal.handle, ORCA_PTY_ID: terminal.ptyId,
    ORCA_PANE_KEY: 'tab_1:leaf_1', ORCA_WORKTREE_ID: 'work' }
}

// Exercise the real console input guard and let the PowerShell host execute
// the first read itself. The original reader exits on the next empty prompt.
async function consoleStartup() {
  const startup = join(root, 'console-startup.ps1')
  const trace = join(root, 'console-trace.txt')
  writeFileSync(startup, String.raw`
    $ErrorActionPreference = 'Stop'
    try {
      Import-Module PSReadLine
      Set-PSReadLineOption -HistorySaveStyle SaveNothing
      if ([Console]::IsInputRedirected) { throw 'Expected a native Windows console' }
      function global:PSConsoleHostReadLine { return 'exit 0' }
      . $env:ORCA_REVIVE_PWSH_PROFILE
      if (!(Test-OrcaReviveEmpty)) { throw 'First prompt was unavailable' }
      $global:fixtureReader = $function:PSConsoleHostReadLine
      function global:PSConsoleHostReadLine {
        $line = $global:fixtureReader.Invoke()
        [IO.File]::AppendAllText($env:TEST_TRACE, [string]$line + [Environment]::NewLine)
        return $line
      }
    } catch {
      [IO.File]::WriteAllText($env:TEST_TRACE, $_.Exception.Message)
      exit 1
    }
  `)
  const parent = String.raw`
    $ErrorActionPreference = 'Stop'
    $options = '-NoLogo -NoProfile -NoExit -File "' + $env:TEST_STARTUP + '"'
    $child = Start-Process -FilePath (Join-Path $PSHOME 'pwsh.exe') -ArgumentList $options -PassThru
    if (!$child.WaitForExit(25000)) {
      $child.Kill($true)
      throw 'The console fixture timed out'
    }
    exit $child.ExitCode
  `
  try {
    await promisify(execFile)('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', parent], {
      cwd: workspace, timeout: 35000, env: { ...paneEnv(), TEST_STARTUP: startup, TEST_TRACE: trace }
    })
  } catch (err) {
    throw new Error('PowerShell console failed: ' + (existsSync(trace) ? readFileSync(trace, 'utf8') : err.stderr || err.message))
  }
  assert.deepEqual(readFileSync(trace, 'utf8').trimEnd().split(/\r?\n/), [' Invoke-OrcaReviveOnce', 'exit 0'])
  console.log('Native Windows console executed the first PowerShell 7 prompt with PSReadLine')
}

async function shell(stage, cwd = workspace, extra = {}) {
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    Set-StrictMode -Version Latest
    function global:PSConsoleHostReadLine { return $env:TEST_LINE }
    . $env:ORCA_REVIVE_PWSH_PROFILE
    . $env:ORCA_REVIVE_PWSH_PROFILE
    if (!$global:UserProfileLoaded) { throw 'Profile contents changed' }
    if ($env:TEST_STAGE -eq 'outside') {
      if (Get-Command Invoke-OrcaReviveOnce -ErrorAction SilentlyContinue) { throw 'Hook leaked outside Orca' }
      return
    }
    if (!(Get-Command Invoke-OrcaReviveOnce -ErrorAction SilentlyContinue)) { throw 'Missing profile hook' }
    if (Test-OrcaReviveEmpty) { throw 'Redirected console counted as an empty prompt' }
    foreach ($unsafe in @('node a | node b','node a; node b','node $HOME','node $(whoami)','node a > out',' node x','node --% x')) {
      if (@(Get-OrcaReviveWords $unsafe).Count) { throw "Invalid capture $unsafe" }
    }
    # CI has no keyboard. Supply only the empty/occupied reading for this prompt.
    $global:checks = 0
    function global:Test-OrcaReviveEmpty {
      $global:checks++
      return $env:TEST_STAGE -ne 'busy' -and !($env:TEST_STAGE -eq 'typing' -and $global:checks -gt 1)
    }
    $line = PSConsoleHostReadLine
    if ($env:TEST_STAGE -eq 'launch') {
      if ($line -cne ' Invoke-OrcaReviveOnce') { throw "No first-prompt launch: $line" }
      Invoke-OrcaReviveOnce
      Invoke-OrcaReviveOnce
      if (!$global:__OrcaRevive.Recorded) { throw 'Missing running record' }
      $line = PSConsoleHostReadLine
      if ($global:__OrcaRevive.Recorded) { throw 'Missing completion' }
    }
    if ($line -cne $env:TEST_LINE) { throw "Unexpected input in $env:TEST_STAGE ($line)" }
    if ($env:TEST_STAGE -eq 'capture' -and !$global:__OrcaRevive.Recorded) { throw 'Capture failed' }
    if ($env:TEST_STAGE -eq 'busy') {
      function global:Test-OrcaReviveEmpty { return $true }
      if ((PSConsoleHostReadLine) -cne $env:TEST_LINE) { throw 'Delayed execution' }
    }
    if ($global:__OrcaRevive.Plan) { throw 'Launch left queued' }
  `
  try {
    const { stderr } = await promisify(execFile)('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      cwd, timeout: 30000, env: { ...paneEnv(), TEST_STAGE: stage,
        TEST_LINE: stage === 'capture' ? command : 'Write-Output unchanged', ...extra }
    })
    assert.equal(stderr.trim(), '')
  } catch (err) {
    throw new Error('PowerShell ' + stage + ' failed\n' + (err.stderr || err.message))
  }
}

let deactivate
try {
  process.chdir(root)
  Object.assign(process.env, {
    HOME: root, USERPROFILE: root, SHELL: 'pwsh', APPDATA: join(root, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(root, 'AppData', 'Local'), XDG_CONFIG_HOME: join(root, '.config'), XDG_STATE_HOME: join(root, '.state'),
    ORCA_USER_DATA_PATH: join(root, 'orca'), ORCA_BIN: process.execPath, ORCA_REVIVE_PWSH_PROFILE: profile,
    ORCA_REVIVE_CONFIG_DIR: join(root, 'config'), ORCA_REVIVE_STATE_DIR: join(root, 'state'),
    POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off'
  })
  delete process.env.ORCA_REVIVE_PWSH_OWNER
  mkdirSync(project, { recursive: true })
  mkdirSync(join(root, 'orca', 'daemon'), { recursive: true })
  mkdirSync(join(root, 'redirected documents', 'PowerShell'), { recursive: true })
  writeFileSync(profile, original)
  // Node acts as orca.exe. Its first argument is the name of this fixture script.
  writeFileSync('terminal', `
    require('node:assert/strict').deepEqual(process.argv.slice(2),
      ['list', '--include-visual-layouts', '--environment', 'local', '--json'])
    process.stdout.write(require('node:fs').readFileSync('layout.json'))
  `)
  writeFileSync(join(project, 'fixture.cjs'), `
    require('node:fs').appendFileSync('launched.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n')
  `)
  boot(1)
  const { resolvePaths, resolveDaemonGenerationId } = await import('../../src/core/paths.ts')
  const { loadPaneHookRecords, loadLatestSnapshot, loadJournal } = await import('../../src/core/storage.ts')
  const { default: activate, deactivate: stop } = await import('../../src/worker.ts')
  deactivate = stop
  const paths = resolvePaths()
  await activate(host)
  assert.equal(run('install', '--shell', 'pwsh', '--dry-run').changes[0].action, 'install')
  assert.equal(readFileSync(profile, 'utf8'), original)
  const installed = await handlers.get('revive.install.setup')()
  assert.equal(installed.binAction, 'direct')
  assert.equal(installed.status.install.shells[0].state, 'installed')
  assert.equal(run('install', '--shell', 'pwsh', '--yes').changes[0].action, 'unchanged')
  writeFileSync(paths.configFile, 'settle_ms = 100\n')
  await shell('outside', workspace, { ORCA_TERMINAL_HANDLE: '' })
  await shell('capture', project)
  const record = loadPaneHookRecords(paths).get(terminal.handle)
  assert.equal(record?.shell, 'pwsh')
  assert.equal(record?.cwd, project)
  assert.deepEqual(record.argv, ['node', 'fixture.cjs', 'hello world', '문자열', "can't", '--port', '3000'])
  const saved = await handlers.get('revive.save')()
  assert.equal(saved.status.latest.summary.commandPaneCount, 1)
  assert.equal(saved.status.readiness.counts.candidate, 0)
  const snapshot = loadLatestSnapshot(paths)
  assert.equal(snapshot.workspaces[0].panes[0].leafId, 'leaf_1')
  assert.equal(snapshot.runtimeId, resolveDaemonGenerationId())
  stop()
  terminal.handle = 'term_new'
  terminal.ptyId = 'pty_new'
  boot(2)
  await activate(host)
  await shell('disabled')
  settings.autoRestore = true
  await shell('commands-disabled')
  assert.equal(existsSync(marker), false)
  assert.deepEqual(loadJournal(paths).claims, {})
  assert.equal((await handlers.get('revive.status')()).readiness.rows[0].reasonCode, 'commands_disabled')
  settings.restoreCommands = true
  settings.allowedPrograms = 'other'
  await shell('denied')
  settings.allowedPrograms = 'node'
  await shell('busy')
  assert.deepEqual(loadJournal(paths).claims, {})
  assert.equal(existsSync(marker), false)
  const status = await handlers.get('revive.status')()
  assert.equal(status.readiness.counts.candidate, 1)
  await shell('launch')
  assert.equal(loadPaneHookRecords(paths).get(terminal.handle)?.state, 'idle')
  assert.ok(loadJournal(paths).claims[resolveDaemonGenerationId()]?.panes[terminal.handle])
  await shell('repeat')
  boot(3)
  await shell('typing')
  assert.ok(loadJournal(paths).claims[resolveDaemonGenerationId()]?.panes[terminal.handle])
  assert.deepEqual(readFileSync(marker, 'utf8').trim().split('\n').map(s => JSON.parse(s)), [record.argv.slice(2)])
  boot(4)
  await consoleStartup()
  assert.equal(loadPaneHookRecords(paths).get(terminal.handle)?.state, 'idle')
  assert.deepEqual(readFileSync(marker, 'utf8').trim().split('\n').map(s => JSON.parse(s)),
    [record.argv.slice(2), record.argv.slice(2)])
  assert.equal(loadJournal(paths).pending, null)
  assert.equal(calls.some(c => ['terminal.sendText', 'agent.resume', 'terminal.create'].includes(c)), false)
  assert.deepEqual(errors, [])
  run('uninstall', '--shell', 'pwsh', '--yes')
  assert.equal(readFileSync(profile, 'utf8'), original)
  console.log('PowerShell 7 first-prompt recovery passed on', process.platform, process.version,
    '(profile, capture, worker settings, changed PTY, literal argv, one launch, pending input, uninstall)')
} finally {
  deactivate?.()
  process.chdir(repo)
  rmSync(root, { recursive: true, force: true, maxRetries: 4 })
}
