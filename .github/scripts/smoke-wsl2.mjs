// A real WSL2 guest, interactive PTYs and Windows Node. Only Orca's host calls,
// terminal layout and daemon generation are fixtures. Never use a user's distro.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'

const distro = process.env.REVIVE_WSL_FIXTURE
assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.match(distro, /^Revive-CI-[0-9a-f]{32}$/)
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
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'revive WSL2 ')))
const wsl = join(process.env.SystemRoot, 'System32', 'wsl.exe')
const guest = ['--distribution', distro, '--cd', '/', '--exec', '/bin/bash', '--noprofile', '--norc', '-c']
function bash(script, ...args) {
  return execFileSync(wsl, [...guest, script, 'fixture', ...args], { encoding: 'utf8', timeout: 18000 })
}
const terminal = { handle: '', ptyId: '', worktreeId: 'raw-work', worktreePath: '', branch: 'main', tabId: 'tab',
  leafId: 'leaf', connected: true, writable: true, executionHostId: 'local' }
const settings = { autoRestore: false, allowedPrograms: 'revive-task' }
const handlers = new Map()
const noop = () => ({ dispose() {} })
const host = {
  api: { minor: 10 },
  panels: { handle(name, fn) { handlers.set(name, fn); return noop() }, post() {} },
  commands: { register: noop }, events: { on: noop },
  settings: { get: async () => settings, onDidChange: noop },
  storage: { get: async () => null, set: async () => {} },
  log: msg => console.log('Worker:', msg),
  host: {
    has: () => true,
    async call(name) {
      switch (name) {
        case 'workspace.list': return { workspaces: [{ id: 'identity:stable', name: 'Example', hostId: terminal.executionHostId,
          path: terminal.worktreePath, branch: 'main', kind: 'worktree', status: { terminalCount: 1 } }] }
        case 'terminal.list': return { terminals: [{ id: terminal.handle, title: 'WSL2' }] }
        case 'agents.list': return { agents: [] }
        case 'agent.listSessions': return { sessions: [] }
        case 'statusBar.update': return {}
        default: throw new Error('Unexpected host request: ' + name)
      }
    }
  }
}
const home = '/var/tmp/revive-' + process.pid
let sequence = 0
function boot() {
  sequence++
  terminal.handle = 'term_' + sequence
  terminal.ptyId = 'pty_' + sequence
  writeFileSync(join(root, 'orca', 'daemon', 'pty-host-v2.pid'), JSON.stringify({ pid: process.pid, startedAtMs: sequence * 1000 }))
  layout()
}
function layout() {
  writeFileSync('layout.json', JSON.stringify({ terminals: [terminal], visualLayouts: [] }))
}
function install(shell, ...args) {
  const output = execFileSync(process.execPath, [cli, '--json', ...args, '--shell', shell, '--wsl', distro], {
    encoding: 'utf8', timeout: 40000
  })
  return JSON.parse(output).result.changes[0]
}

const guestDriver = String.raw`
set -eu
export HOME=$1 ORCA_TERMINAL_HANDLE=$2 TERM=dumb LANG=C.UTF-8 LC_ALL=C.UTF-8
export PATH="$HOME/bin:/usr/bin:/bin" ZDOTDIR=$HOME XDG_CONFIG_HOME=$HOME/.config
export TRACE=$(wslpath -u "$3")
unset ORCA_PANE_KEY ORCA_WORKTREE_ID ORCA_PTY_ID ORCA_REVIVE_WSL_OWNER
if [[ $4 != bash ]]; then
  export ORCA_PANE_KEY=tab:leaf ORCA_WORKTREE_ID=raw-work ORCA_PTY_ID=$5
fi
if [[ $4 == zsh ]]; then work=$HOME/project; else work=$TRACE/work; fi
mkdir -p "$work/작업 폴더"
if [[ $6 == capture ]]; then cd "$work/작업 폴더"; else cd "$work"; fi
if [[ $6 == failed ]]; then export REVIVE_FIXTURE_FAILURE=1; fi
case "$4" in
  bash) command='exec /bin/bash --noprofile --rcfile "$HOME/.bashrc" -i' ;;
  zsh) command='exec /usr/bin/zsh -i' ;;
  fish) command='exec /usr/bin/fish --interactive' ;;
esac
export SHELL=/bin/bash
exec /usr/bin/timeout 45 /usr/bin/script -qefc "$command" /dev/null
`
const guestTask = `#!/bin/bash
set -eu
printf '%s\\0' "$PWD" "$@" >> "$TRACE/result"
echo REVIVE_RUNNING
for ((i=0; i<500; ++i)); do
  if [[ -f $TRACE/release ]]; then exit "\${REVIVE_FIXTURE_FAILURE:-0}"; fi
  sleep .05
done
exit 2
`
const expected = ['hello world', '한글', "can't", '']
const command = `revive-task 'hello world' '한글' "can't" ''`
const gate = join(root, 'release')
const trace = join(root, 'result')
let running
async function interactive(shell, stage, onRunning, argsExpected = expected, typed = command) {
  console.log('Opening', shell, stage)
  rmSync(gate, { force: true })
  rmSync(trace, { force: true })
  const child = running = spawn(wsl, [...guest, guestDriver, 'run', home, terminal.handle, root, shell, terminal.ptyId, stage],
    { stdio: ['pipe', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', chunk => { log += chunk })
  }
  const closed = new Promise(resolve => child.once('close', resolve))
  async function until(condition, label) {
    const deadline = Date.now() + 28000
    while (!condition()) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`${stage}: missing ${label}`)
      await pause(55)
    }
  }
  try {
    if (stage === 'capture') {
      await until(() => log.includes('READY_ORCA'), 'initial prompt')
      log = ''
      child.stdin.write(typed + '\r')
    }
    if (stage === 'typing') child.stdin.write('echo KEEP_USER_INPUT')
    // Fish redraws its prompt for each word while the PTY is still typing.
    await until(() => log.includes('REVIVE_RUNNING') || (stage !== 'capture' && log.includes('READY_ORCA')), 'program or prompt')
    if (onRunning) {
      assert.match(log, /REVIVE_RUNNING/, 'Expected a running program')
      assert.ok(existsSync(trace))
      const [cwd, ...args] = readFileSync(trace, 'utf8').split('\0')
      assert.deepEqual(args, [...argsExpected, ''])
      await onRunning(cwd)
      log = ''
      writeFileSync(gate, 'ok')
      await until(() => log.includes('READY_ORCA'), 'prompt after launch')
      const { loadPaneHookRecords } = await import('../../src/core/storage.ts')
      const { resolvePaths } = await import('../../src/core/paths.ts')
      assert.equal(loadPaneHookRecords(resolvePaths()).get(terminal.handle)?.state, 'idle', 'After command completion')
    } else {
      assert.equal(existsSync(trace), false, 'Unexpected launch')
      if (stage === 'typing') {
        child.stdin.write('\r')
        await until(() => /\nKEEP_USER_INPUT\r?\n/.test(log), 'intact typed line')
      }
    }
    child.stdin.write('exit 0\r')
    assert.equal(await closed, 0)
    running = undefined
  } catch (error) {
    console.log('Shell transcript', shell, stage, JSON.stringify(log.slice(-2200)))
    throw error
  }
}

let deactivate
try {
  process.chdir(root)
  Object.assign(process.env, {
    HOME: root, USERPROFILE: root, APPDATA: join(root, 'AppData', 'Roaming'), LOCALAPPDATA: join(root, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(root, '.config'), XDG_STATE_HOME: join(root, '.state'), ORCA_USER_DATA_PATH: join(root, 'orca'),
    ORCA_BIN: process.execPath, ORCA_REVIVE_PWSH_PROFILE: join(root, 'fake-profile.ps1'), ORCA_REVIVE_WSL_HOME: home,
    ORCA_REVIVE_CONFIG_DIR: join(root, 'config'), ORCA_REVIVE_STATE_DIR: join(root, 'state')
  })
  for (const dir of ['work', 'config', 'state', join('orca','daemon')]) mkdirSync(dir, { recursive: true })
  writeFileSync('terminal', `
    require('node:assert/strict').deepEqual(process.argv.slice(2), ['list','--include-visual-layouts','--environment','local','--json'])
    process.stdout.write(require('node:fs').readFileSync('layout.json'))
  `)
  writeFileSync('environment', `
    require('node:assert/strict').deepEqual(process.argv.slice(2), ['list','--json'])
    process.stdout.write(JSON.stringify({ result: { environments: [{ id:'guest id', orcadDeployment: { kind:'wsl',
      distro:process.env.REVIVE_WSL_FIXTURE } }] } }))
  `)
  writeFileSync('guest-task', guestTask)
  bash('set -e; mkdir -p "$1/.config/fish" "$1/bin"; cp "$(wslpath -u "$2")" "$1/bin/revive-task"; chmod 700 "$1/bin/revive-task"',
    home, join(root, 'guest-task'))
  const { resolvePaths, resolveDaemonGenerationId } = await import('../../src/core/paths.ts')
  const { loadPaneHookRecords, loadLatestSnapshot, loadJournal } = await import('../../src/core/storage.ts')
  const { lastWslOutcome } = await import('../../src/core/wsl-outcome.ts')
  const { default: activate, deactivate: stop } = await import('../../src/worker.ts')
  deactivate = stop
  const paths = resolvePaths()
  const expectStartup = code => assert.equal(lastWslOutcome(paths)?.code, code, 'Expected WSL2 outcome ' + code)
  writeFileSync(paths.configFile, 'settle_ms = 100\n')
  for (const shell of ['bash', 'zsh', 'fish']) {
    console.log('Testing', shell, 'on', process.version)
    terminal.worktreePath = shell === 'zsh' ? home + '/project' : join(root, 'work')
    terminal.executionHostId = shell === 'zsh' ? 'runtime:guest%20id' : 'local'
    settings.autoRestore = false
    settings.restoreCommands = false
    boot()
    await activate(host)
    const rc = home + ({ bash: '/.bashrc', zsh: '/.zshrc', fish: '/.config/fish/config.fish' })[shell]
    const original = '# User 설정 (orca-revive-wsl.bash)\n' + ({ bash: "PS1='READY_ORCA '", zsh: "unsetopt ZLE\nPROMPT='READY_ORCA '\n",
      fish: "set -g fish_greeting\nfunction fish_prompt\n  echo -n 'READY_ORCA '\nend\n" })[shell]
    writeFileSync('profile', original)
    bash('cp "$(wslpath -u "$1")" "$2"', join(root, 'profile'), rc)
    const profile = () => bash('cat -- "$1"', rc)
    const scan = handlers.get('revive.wsl.inspect')
    const edit = handlers.get('revive.wsl.change')
    if (shell === 'bash') {
      execFileSync(wsl, ['--terminate', distro], { timeout: 20000 })
      const offline = await scan({ distro })
      console.log('Cold inventory:', offline.connection, offline.distros.length)
      assert.equal(offline.connection, 'stopped', JSON.stringify(offline))
      assert.deepEqual(offline.shells, [])
      const diagnostic = await handlers.get('revive.doctor')()
      assert.ok(diagnostic.checks.some(c => c.id === 'wsl'))
      assert.equal((await scan({ distro })).connection, 'stopped')
      await assert.rejects(() => scan({ distro: 'Not-Registered', start: true }))
    }
    const data = await scan({ distro, start: shell === 'bash' })
    assert.equal(data.connection, 'ready', JSON.stringify(data))
    assert.deepEqual(data.shells.filter(s => s.available).map(s => s.shell), ['bash','zsh','fish'])
    const selected = data.shells.find(s => s.shell === shell)
    assert.equal(selected.state, 'missing')
    assert.equal(selected.rcPath, rc)
    const request = { distro, shell, action: 'install', revision: selected.revision }
    await assert.rejects(() => edit({ ...request, rcPath: '/tmp/unrelated' }))
    if (shell === 'bash') {
      bash('mv "$1" "$1.original"; ln -s "$1.original" "$1"', rc)
      assert.equal((await scan({ distro })).shells.find(s => s.shell === shell).state, 'blocked')
      await assert.rejects(() => edit(request), /changed/)
      assert.equal(profile(), original)
      bash('unlink "$1"; mv "$1.original" "$1"', rc)
      bash('printf "# concurrent edit\\n" >> "$1"', rc)
      await assert.rejects(() => edit(request), /changed/)
      assert.equal(profile(), original + '# concurrent edit\n')
      bash('cp "$(wslpath -u "$1")" "$2"', join(root, 'profile'), rc)
    }
    assert.equal(install(shell, 'install', '--dry-run').action, 'install')
    assert.equal(profile(), original)
    const installed = await edit(request)
    assert.equal(installed.shells.find(s => s.shell === shell).state, 'installed')
    assert.equal(installed.shells.filter(s => s.state === 'installed').length, 1)
    await assert.rejects(() => edit(request), /changed/)
    if (shell === 'bash') {
      // Force an outdated managed block while preserving its installation ID.
      const initial = profile()
      const older = initial.replace('  export ORCA_REVIVE_WSL_OWNER=', '  # previous version\n  export ORCA_REVIVE_WSL_OWNER=')
      assert.notEqual(initial, older)
      writeFileSync('profile', older)
      bash('cp "$(wslpath -u "$1")" "$2"', join(root, 'profile'), rc)
      const outdated = (await scan({ distro })).shells.find(s => s.shell === shell)
      assert.equal(outdated.state, 'update')
      const updated = await edit({ ...request, revision: outdated.revision })
      assert.equal(updated.shells.find(s => s.shell === shell).state, 'installed')
      assert.equal(profile(), initial)
      console.log('Verified profile update, installation identity and stopped guest diagnostics')
    }
    assert.equal(install(shell, 'install', '--yes').action, 'unchanged')
    console.log('Verified live WSL2 discovery, panel hook install and stale change refusal for', shell)
    let savedCwd
    await interactive(shell, 'capture', async cwd => {
      savedCwd = cwd
      const record = loadPaneHookRecords(paths).get(terminal.handle)
      assert.equal(record?.wsl?.shell, shell)
      assert.equal(record.runtimeId, resolveDaemonGenerationId())
      assert.equal(record.cwd, cwd)
      assert.deepEqual(record.argv, ['revive-task', ...expected])
      const result = await handlers.get('revive.save')()
      assert.equal(result.status.latest.summary.commandPaneCount, 1)
      const snapshot = loadLatestSnapshot(paths)
      assert.equal(snapshot.workspaces[0].panes[0].wsl.distro, distro)
      assert.equal(snapshot.workspaces[0].panes[0].leafId, 'leaf')
      if (shell === 'bash') {
        const { permittedSnapshot } = await import('../../src/core/exclusions.ts')
        assert.equal(permittedSnapshot(snapshot, [join(root, 'config')]).summary.paneCount, 1)
        assert.equal(permittedSnapshot(snapshot, [join(root, 'work')]).summary.paneCount, 0)
        assert.equal(permittedSnapshot(snapshot, [join(root, 'work', '작업 폴더')]).summary.paneCount, 0)
      }
    })
    assert.equal(loadPaneHookRecords(paths).get(terminal.handle)?.state, 'idle', 'After leaving the shell')
    boot()
    await interactive(shell, 'disabled')
    expectStartup('disabled')
    settings.autoRestore = true
    await interactive(shell, 'commands-disabled')
    expectStartup('commands_disabled')
    settings.restoreCommands = true
    terminal.leafId = 'other'
    layout()
    await interactive(shell, 'wrong-pane')
    expectStartup('wrong_pane')
    terminal.leafId = 'leaf'
    layout()
    settings.allowedPrograms = 'other'
    await interactive(shell, 'denied')
    expectStartup('denied')
    if (shell === 'bash') {
      const report = await handlers.get('revive.doctor')()
      assert.equal(report.checks.find(c => c.id === 'wsl').level, 'ok')
      assert.match(report.checks.find(c => c.id === 'wsl-startup').message, /Allowed programs/)
      const shared = await handlers.get('revive.doctor.share')()
      assert.deepEqual(shared.checks.find(c => c.id === 'wsl-startup'), { id: 'wsl-startup', level: 'warning' })
      assert.ok(!JSON.stringify(shared).includes(distro))
      assert.ok(!JSON.stringify(shared).includes('Allowed programs'))
      const local = JSON.parse(execFileSync(process.execPath, [cli, 'doctor', '--json'], { encoding: 'utf8', timeout: 20000 }))
      assert.match(local.result.checks.find(c => c.id === 'wsl-startup').message, /Allowed programs/)
    }
    settings.allowedPrograms = 'revive-task'
    const status = await handlers.get('revive.status')()
    assert.equal(status.readiness.counts.candidate, 1, JSON.stringify(status.readiness))
    if (shell === 'bash') {
      await interactive(shell, 'typing')
      expectStartup('typing')
    }
    await interactive(shell, 'restore', async cwd => {
      assert.equal(cwd, savedCwd)
      expectStartup('authorized')
    })
    expectStartup('completed')
    await interactive(shell, 'duplicate')
    expectStartup('duplicate')
    assert.ok(Object.keys(loadJournal(paths).claims).some(key => key.startsWith('wsl-v1:')))
    if (shell === 'bash') {
      boot()
      bash('mv "$1/bin/revive-task" "$1/bin/disabled"', home)
      await interactive(shell, 'missing-program')
      expectStartup('executable')
      bash('mv "$1/bin/disabled" "$1/bin/revive-task"', home)
      boot()
      await interactive(shell, 'failed', async cwd => assert.equal(cwd, savedCwd))
      expectStartup('failed')
      console.log('Verified missing executable and failed program diagnostics')
      // The only codex on this PATH is our harmless fixture in this disposable guest.
      bash('cp "$1/bin/revive-task" "$1/bin/codex"', home)
      settings.allowedPrograms = 'codex'
      settings.restoreCommands = false
      const selector = ['resume', 'thread-1234']
      const agentArgs = [...selector, 'private-text']
      await interactive(shell, 'capture', async () => {
        await handlers.get('revive.save')()
        const snapshot = loadLatestSnapshot(paths)
        assert.equal(snapshot.workspaces[0].panes[0].agent.sessionId, selector[1])
        assert.ok(!JSON.stringify(snapshot).includes('private-text'))
        assert.ok(!JSON.stringify(loadPaneHookRecords(paths).get(terminal.handle)).includes('private-text'))
      }, agentArgs, 'codex ' + agentArgs.join(' '))
      const oldBoot = loadLatestSnapshot(paths).workspaces[0].panes[0].wsl.boot
      const desktop = resolveDaemonGenerationId()
      // Restart only the unique CI distro. Keep the Windows worker and terminal identifiers alive.
      execFileSync(wsl, ['--terminate', distro], { timeout: 20000 })
      await interactive(shell, 'guest-restart', async cwd => {
        assert.equal(resolveDaemonGenerationId(), desktop)
        assert.notEqual(loadPaneHookRecords(paths).get(terminal.handle).wsl.boot, oldBoot)
        assert.equal(cwd, savedCwd)
      }, selector)
      expectStartup('completed')
      await interactive(shell, 'duplicate')
      expectStartup('duplicate')
      settings.allowedPrograms = 'revive-task'
      console.log('Verified guest-only restart, exact agent resume, prompt scrubbing and typed input')
    }
    if (shell === 'bash') bash('printf "# keep this line\\n" >> "$1"', rc)
    const live = await scan({ distro })
    assert.equal(live.shells.find(s => s.shell === shell).last?.code, 'duplicate')
    console.log('Verified WSL2 startup diagnostics for', shell, 'including skip reasons, authorization, completion and duplicate prevention')
    const revision = live.shells.find(s => s.shell === shell).revision
    const removed = await edit({ distro, shell, action: 'uninstall', revision })
    assert.equal(removed.shells.find(s => s.shell === shell).state, 'missing')
    assert.equal(install(shell, 'uninstall', '--yes').action, 'unchanged')
    assert.equal(profile(), original + (shell === 'bash' ? '\n# keep this line\n' : ''))
    deactivate()
    console.log('WSL2', shell, 'passed capture, settings, wrong pane, changed PTY, exact argv/cwd, single launch and uninstall')
  }
} catch (error) {
  console.error(error.stack)
  if (error.stdout) console.log(String(error.stdout).slice(-500))
  if (error.stderr) console.log(String(error.stderr).slice(-500))
  throw error
} finally {
  deactivate?.()
  if (running) {
    writeFileSync(gate, 'stop')
    if (running.exitCode === null) {
      running.stdin.end('exit 0\r')
      for (let tries = 0; tries < 60 && running.exitCode === null; tries++) await pause(100)
      if (running.exitCode === null) running.kill()
    }
  }
  process.chdir(repo)
  await pause(250) // Let Windows finish closing the watcher before removing its directory.
  rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
