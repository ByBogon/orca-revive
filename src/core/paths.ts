import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

export type RevivePaths = {
  configDir: string
  configFile: string
  stateDir: string
  snapshotsDir: string
  latestFile: string
  journalFile: string
  lockFile: string
  spacesDir: string
  panesDir: string
  observedSessionsFile: string
  migratedFile: string
}

export type PathOverrides = {
  configDir?: string
  stateDir?: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
}

function resolveAbsolute(value: string, label: string): string {
  if (!isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path: ${value}`)
  }
  return resolve(value)
}

export function resolvePaths(overrides: PathOverrides = {}): RevivePaths {
  const env = overrides.env ?? process.env
  const home = overrides.homeDir ?? env.HOME ?? homedir()

  const configBase = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : join(home, '.config')
  const stateBase = env.XDG_STATE_HOME && isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME
    : join(home, '.local', 'state')

  const configDir = overrides.configDir
    ? resolveAbsolute(overrides.configDir, '--config-dir')
    : env.ORCA_REVIVE_CONFIG_DIR
      ? resolveAbsolute(env.ORCA_REVIVE_CONFIG_DIR, 'ORCA_REVIVE_CONFIG_DIR')
      : join(configBase, 'orca-revive')

  const stateDir = overrides.stateDir
    ? resolveAbsolute(overrides.stateDir, '--state-dir')
    : env.ORCA_REVIVE_STATE_DIR
      ? resolveAbsolute(env.ORCA_REVIVE_STATE_DIR, 'ORCA_REVIVE_STATE_DIR')
      : join(stateBase, 'orca-revive')

  return {
    configDir,
    configFile: join(configDir, 'config.toml'),
    stateDir,
    snapshotsDir: join(stateDir, 'snapshots'),
    latestFile: join(stateDir, 'latest.json'),
    journalFile: join(stateDir, 'journal.json'),
    lockFile: join(stateDir, 'operation.lock'),
    spacesDir: join(stateDir, 'spaces'),
    panesDir: join(stateDir, 'panes'),
    observedSessionsFile: join(stateDir, 'observed-sessions.json'),
    migratedFile: join(stateDir, 'migrated.json')
  }
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK)
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function findOnPath(name: string, pathEnv: string | undefined): string | null {
  if (!pathEnv) return null
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (isExecutable(candidate)) {
      return candidate
    }
  }
  return null
}

// The desktop worker can be an Electron executable. Guest hooks require a
// standalone Windows node.exe, even when the worker also exposes Node APIs.
export function windowsNode(env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== 'win32') return null
  const systemNode = env.ProgramFiles && join(env.ProgramFiles, 'nodejs', 'node.exe')
  return findOnPath('node.exe', env.PATH) ??
    (systemNode && isAbsolute(systemNode) && isExecutable(systemNode) ? systemNode : null)
}

export function resolveOrcaBinary(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME ?? homedir()
): string | null {
  const win32 = process.platform === 'win32'
  const name = win32 ? 'orca.exe' : 'orca'
  const usable = (value: string) => (!win32 || (isAbsolute(value) && /\.exe$/i.test(value))) && isExecutable(value)
  if (explicit !== undefined) return usable(explicit) ? explicit : null
  const directCandidates = [
    env.ORCA_BIN,
    env.ORCA_CLI_COMMAND,
    env.ORCA_CLI_BIN_DIR ? join(env.ORCA_CLI_BIN_DIR, name) : undefined
  ]

  for (const candidate of directCandidates) {
    if (candidate && usable(candidate)) {
      return candidate
    }
  }

  const fromPath = findOnPath(name, env.PATH)
  if (fromPath) return fromPath

  if (win32) {
    for (const base of [env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles]) {
      if (!base || !isAbsolute(base)) continue
      const exe = join(base, 'Orca', 'resources', 'bin', 'orca.exe')
      if (usable(exe)) return exe
    }
    return null
  }
  const fallbacks = [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/usr/local/bin/orca',
    join(homeDir, '.local', 'bin', 'orca')
  ]
  for (const candidate of fallbacks) {
    if (existsSync(candidate) && isExecutable(candidate)) {
      return candidate
    }
  }
  return null
}

export function resolveReviveBinary(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME ?? homedir(),
  currentScriptPath?: string
): string | null {
  if (process.platform === 'win32') {
    const cli = currentScriptPath ?? fileURLToPath(new URL('../../bin/orca-revive.mjs', import.meta.url))
    return existsSync(cli) ? cli : null
  }
  const fromPath = findOnPath('orca-revive', env.PATH)
  if (fromPath) return fromPath

  const candidates = [
    join(homeDir, '.local', 'bin', 'orca-revive'),
    join(homeDir, '.npm-global', 'bin', 'orca-revive'),
    currentScriptPath
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate) && isExecutable(candidate)) {
      return candidate
    }
  }
  if (currentScriptPath && existsSync(currentScriptPath)) {
    return currentScriptPath
  }
  return null
}

let detectedProfile: string | undefined

export function rcPathForShell(
  shell: 'zsh' | 'bash' | 'fish' | 'pwsh',
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME ?? homedir()
): string {
  if (shell === 'pwsh') {
    const selected = env.ORCA_REVIVE_PWSH_PROFILE
    if (selected) {
      if (!isAbsolute(selected) || !/\.ps1$/i.test(selected)) throw new Error('Set ORCA_REVIVE_PWSH_PROFILE to an absolute .ps1 path.')
      return selected
    }
    // Let PowerShell resolve redirected Documents folders, including OneDrive.
    if (process.platform === 'win32' && env === process.env && homeDir === (env.HOME ?? homedir())) {
      if (detectedProfile) return detectedProfile
      const pwsh = findOnPath('pwsh.exe', env.PATH)
      if (pwsh) {
        try {
          const path = execFileSync(pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
            '[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::Write($PROFILE.CurrentUserCurrentHost)'],
          { encoding: 'utf8', timeout: 3500, windowsHide: true }).trim()
          if (isAbsolute(path) && /[\\/]Microsoft\.PowerShell_profile\.ps1$/i.test(path)) return detectedProfile = path
        } catch { /* A standard profile path is still available for inspection. */ }
      }
    }
    return join(homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1')
  }
  if (shell === 'zsh') {
    const zdotdir = env.ZDOTDIR && isAbsolute(env.ZDOTDIR) ? env.ZDOTDIR : homeDir
    return join(zdotdir, '.zshrc')
  }
  if (shell === 'bash') {
    return join(homeDir, '.bashrc')
  }
  const configHome = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : join(homeDir, '.config')
  return join(configHome, 'fish', 'config.fish')
}

export function sanitizeSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid name: "${input}"`)
  }
  return cleaned.slice(0, 80)
}

export function resolveOrcaUserDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME ?? homedir()
): string {
  if (env.ORCA_USER_DATA_PATH && isAbsolute(env.ORCA_USER_DATA_PATH)) {
    return resolve(env.ORCA_USER_DATA_PATH)
  }
  if (process.platform === 'darwin') {
    return join(homeDir, 'Library', 'Application Support', 'orca')
  }
  if (process.platform === 'win32') {
    return join(env.APPDATA && isAbsolute(env.APPDATA) ? env.APPDATA : join(homeDir, 'AppData', 'Roaming'), 'orca')
  }
  const configBase = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : join(homeDir, '.config')
  return join(configBase, 'orca')
}

let cachedOsBootSessionId: string | null | undefined

function readOsBootSessionId(): string | null {
  if (cachedOsBootSessionId !== undefined) return cachedOsBootSessionId
  try {
    if (process.platform === 'darwin') {
      const uuid = execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        timeout: 1500
      }).trim()
      cachedOsBootSessionId = uuid || null
      return cachedOsBootSessionId
    }
    if (process.platform === 'linux' && existsSync('/proc/sys/kernel/random/boot_id')) {
      const uuid = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      cachedOsBootSessionId = uuid || null
      return cachedOsBootSessionId
    }
  } catch {
    cachedOsBootSessionId = null
    return null
  }
  cachedOsBootSessionId = null
  return null
}

export function resolveDaemonGenerationId(options: {
  env?: NodeJS.ProcessEnv
  homeDir?: string
  ptyHostPidFile?: string
  bootId?: string
  fallbackRuntimeId?: string
} = {}): string {
  const env = options.env ?? process.env
  const home = options.homeDir ?? env.HOME ?? homedir()
  const pidFile = options.ptyHostPidFile ?? join(resolveOrcaUserDataDir(env, home), 'daemon', 'pty-host-v2.pid')

  let pid = ''
  let startedAtMs = ''
  if (existsSync(pidFile)) {
    try {
      const parsed = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid?: number; startedAtMs?: number }
      if (typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) pid = String(parsed.pid)
      if (typeof parsed.startedAtMs === 'number' && parsed.startedAtMs > 0) startedAtMs = String(parsed.startedAtMs)
      if (process.platform === 'win32' && pid && !startedAtMs) startedAtMs = String(statSync(pidFile).birthtimeMs)
    } catch {
      // Fall back below when pid file is unreadable.
    }
  }

  const bootId = options.bootId ?? readOsBootSessionId() ?? ''
  if (!bootId && !pid && !startedAtMs) {
    return options.fallbackRuntimeId ?? 'default'
  }
  const raw = `${process.platform}:${bootId}:${pid}:${startedAtMs}`
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 24)
  return `daemon-v1:${digest}`
}

export function parentDir(filePath: string): string {
  return dirname(filePath)
}

export function spaceNameKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase()
}

// Leave room for the atomic writer's extension on filesystems that decompose Unicode.
export function spaceSlug(name: string): string {
  const key = spaceNameKey(name)
  const slug = key.replace(/[^\p{L}\p{N}\p{M}._-]+/gu, '-').replace(/^-+|-+$/g, '')
  if (!slug || slug === '.' || slug === '..') throw new Error('Invalid space name.')
  let head = ''
  let bytes = 0
  for (const ch of slug) {
    bytes += Buffer.from(ch.normalize('NFD')).length
    if (bytes > 168) return head + '-' + createHash('sha256').update(key).digest('hex').slice(0, 16)
    head += ch
  }
  return slug
}
