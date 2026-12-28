#!/usr/bin/env node
// Cross-OS (Linux/macOS), multi-Node (22.15+/24), and real shell parser smoke test.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(process.cwd())
const CLI = join(ROOT, 'bin', 'orca-revive.mjs')
const REQUIRE_ALL_SHELLS = process.env.REQUIRE_ALL_SHELLS === '1'
const work = mkdtempSync(join(tmpdir(), 'orca-revive-smoke-'))

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Smoke assertion failed: ${msg}`)
  }
}

function findBin(name) {
  const res = spawnSync('which', [name], { encoding: 'utf8' })
  return res.status === 0 ? res.stdout.trim() : null
}

try {
  const configDir = join(work, 'config')
  const stateDir = join(work, 'state')
  const homeDir = join(work, 'home')
  const xdgConfig = join(homeDir, '.config')
  const isolatedEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    ZDOTDIR: homeDir,
    XDG_STATE_HOME: stateDir,
    ORCA_USER_DATA_PATH: join(work, 'orca'),
    ORCA_BIN: '/usr/bin/false',
    XDG_CONFIG_HOME: xdgConfig,
    ORCA_REVIVE_CONFIG_DIR: configDir,
    ORCA_REVIVE_STATE_DIR: stateDir
  }

  // 1. CLI smoke on active Node runtime.
  const expectedVer = JSON.parse(readFileSync(join(ROOT, 'orca-plugin.json'), 'utf8')).version
  const ver = execFileSync(process.execPath, [CLI, '--version'], { encoding: 'utf8', env: isolatedEnv }).trim()
  assert(ver === expectedVer, `unexpected version output: "${ver}" (expected "${expectedVer}")`)

  const help = execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', env: isolatedEnv })
  assert(help.includes('orca-revive'), '--help missing program name')

  const statusRaw = execFileSync(process.execPath, [CLI, '--orca-bin', join(work, 'no-orca'), '--config-dir', configDir, '--state-dir', stateDir, 'status', '--json'], {
    encoding: 'utf8',
    env: isolatedEnv
  })
  const status = JSON.parse(statusRaw)
  assert(status.result?.config?.auto_save === false, 'default auto_save must be false')

  execFileSync(
    process.execPath,
    [CLI, '--config-dir', configDir, '--state-dir', stateDir, 'hook-event', '--phase', 'start', '--handle', 'term_smoke', '--cwd', work, '--command', 'ssh prod'],
    { env: isolatedEnv }
  )
  assert(existsSync(join(stateDir, 'panes')), 'hook-event did not create panes state dir')

  execFileSync(
    process.execPath,
    [CLI, '--config-dir', configDir, '--state-dir', stateDir, 'hook-rehydrate', '--handle', 'term_smoke', '--cwd', work],
    { env: isolatedEnv }
  )

  // 2. Real shell parser syntax checks on init scripts & installed rc blocks.
  execFileSync(process.execPath, [CLI, 'install', '--shell', 'zsh,bash,fish', '--yes'], { env: isolatedEnv })
  const shells = [
    { name: 'zsh', flags: ['-n'], rcPath: join(homeDir, '.zshrc') },
    { name: 'bash', flags: ['-n'], rcPath: join(homeDir, '.bashrc') },
    { name: 'fish', flags: ['--no-execute'], rcPath: join(xdgConfig, 'fish', 'config.fish') }
  ]

  const checkedShells = []
  for (const sh of shells) {
    const initScript = execFileSync(process.execPath, [CLI, 'init', sh.name], { encoding: 'utf8', env: isolatedEnv })
    assert(initScript.length > 0, `empty init script for ${sh.name}`)
    const rcContent = readFileSync(sh.rcPath, 'utf8')
    assert(rcContent.includes('# >>> orca-revive >>>'), `missing hook block in ${sh.rcPath}`)

    const bin = findBin(sh.name)
    if (!bin) {
      if (REQUIRE_ALL_SHELLS) {
        throw new Error(`Required shell binary not found on PATH: ${sh.name}`)
      }
      console.log(`Skipping ${sh.name} syntax check (not installed on ${process.platform})`)
      continue
    }
    const initFile = join(work, 'init.' + sh.name)
    writeFileSync(initFile, initScript, 'utf8')
    const initCheck = spawnSync(bin, [...sh.flags, initFile], { encoding: 'utf8', env: isolatedEnv })
    assert(initCheck.status === 0, `${sh.name} init syntax error: ${initCheck.stderr}`)
    const rcCheck = spawnSync(bin, [...sh.flags, sh.rcPath], { encoding: 'utf8', env: isolatedEnv })
    assert(rcCheck.status === 0, `${sh.name} rc block syntax error: ${rcCheck.stderr}`)
    checkedShells.push(sh.name)
  }

  // 3. Real OS kernel process-tree & daemon boot-generation readers.
  const stripFlags = process.features?.typescript ? [] : ['--experimental-strip-types', '--no-warnings']
  const cwdReal = realpathSync(ROOT)
  const readerOut = execFileSync(
    process.execPath,
    [
      ...stripFlags,
      '--input-type=module',
      '--eval',
      `
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
registerHooks({
  resolve(s, c, next) {
    if ((s.startsWith('./') || s.startsWith('../')) && !extname(s) && c.parentURL?.startsWith('file://')) {
      const base = resolve(dirname(fileURLToPath(c.parentURL)), s)
      if (existsSync(base + '.ts')) return { url: pathToFileURL(base + '.ts').href, shortCircuit: true }
    }
    return next(s, c)
  }
})
const { readProcessTable, readProcessCwds, inspectLiveOrcaProcesses } = await import('./src/core/capture.ts')
const { resolveDaemonGenerationId } = await import('./src/core/paths.ts')
const table = readProcessTable()
const hasSelf = table.some((e) => e.pid === process.pid)
const selfCwd = readProcessCwds([process.pid]).get(process.pid) || ''
const genId = resolveDaemonGenerationId()
const live = inspectLiveOrcaProcesses([process.pid])
console.log(JSON.stringify({ count: table.length, hasSelf, selfCwd, genId, isArray: Array.isArray(live) }))
`
    ],
    { cwd: ROOT, encoding: 'utf8', env: isolatedEnv }
  )
  const info = JSON.parse(readerOut.trim())
  assert(info.count > 0 && info.hasSelf, `process table missing self PID (count=${info.count})`)
  assert(
    info.selfCwd === ROOT || info.selfCwd === cwdReal,
    `readProcessCwds mismatch: got "${info.selfCwd}", expected "${ROOT}" or "${cwdReal}"`
  )
  assert(/^daemon-v1:[0-9a-f]{24}$/.test(info.genId), `unexpected daemonGenerationId: "${info.genId}"`)
  assert(info.isArray === true, 'inspectLiveOrcaProcesses did not return an array')

  console.log(
    `Smoke checks passed on ${process.platform} / Node ${process.version} (shells: ${checkedShells.join(', ') || 'none'}, procs: ${info.count}, gen: ${info.genId})`
  )
} finally {
  rmSync(work, { recursive: true, force: true })
}
