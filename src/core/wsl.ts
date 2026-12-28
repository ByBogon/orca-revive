import { createHash } from 'node:crypto'
import {
  agentCommand, agentResumeInvocation, hasControlCharacters, isValidSessionId, normalizeAgentName, shellQuote,
  splitCommandLine
} from './agents'
import type { LiveTerminalRecord, ReviveConfig, SavedPaneRecord, WslContext } from './types'

export function validDistro(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/.test(value)
}

export function validWsl(value: unknown): value is WslContext {
  const w = value as WslContext
  return Boolean(w && validDistro(w.distro) && ['bash', 'zsh', 'fish'].includes(w.shell) &&
    typeof w.uid === 'string' && /^\d{1,10}$/.test(w.uid) &&
    typeof w.installId === 'string' && /^[0-9a-f]{32}$/.test(w.installId) &&
    typeof w.boot === 'string' && /^[0-9a-f]{32}$/.test(w.boot))
}

export function wslScope(w: WslContext): string {
  return createHash('sha256').update(JSON.stringify([w.distro.toLowerCase(), w.uid, w.shell, w.installId])).digest('hex')
}

// A Linux path is case-sensitive even when the coordinating process runs on Windows.
// Reject noncanonical paths instead of resolving traversal in the other OS's namespace.
export function guestDirectory(value: string): boolean {
  return Boolean(typeof value === 'string' && value.startsWith('/') && !hasControlCharacters(value) && !/[\\:*?"<>|]/.test(value) &&
    (value === '/' || value.slice(1).split('/').every(part => part && part !== '..' && part !== '.' && !/[. ]$/.test(part))))
}

export function guestPath(path: string, distro: string): string | null {
  if (!validDistro(distro) || typeof path !== 'string' || !path || hasControlCharacters(path)) return null
  const slash = path.replaceAll('\\', '/')
  const unc = /^\/\/(?:wsl\.localhost|wsl\$)\/([^/]+)(\/.*)?$/i.exec(slash)
  const drive = /^([a-z]):\/(.*)$/i.exec(slash)
  if (unc && unc[1].toLowerCase() !== distro.toLowerCase()) return null
  const result = unc ? unc[2] || '/' : drive ? '/mnt/' + drive[1].toLowerCase() + (drive[2] ? '/' + drive[2] : '') : path
  return guestDirectory(result) ? result : null
}

export function windowsPath(path: string, distro: string): string | null {
  if (!guestDirectory(path) || !validDistro(distro)) return null
  const drive = /^\/mnt\/([a-z])(?:\/(.*))?$/.exec(path)
  if (drive) return drive[1].toUpperCase() + ':\\' + (drive[2] ?? '').replaceAll('/', '\\')
  return '\\\\wsl.localhost\\' + distro + path.replaceAll('/', '\\')
}

export function wslEnvironments(rows: unknown): Map<string, string> {
  const mapped = new Map<string, string>()
  const seen = new Set<string>()
  if (!Array.isArray(rows)) return mapped
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id) continue
    const host = 'runtime:' + encodeURIComponent(row.id)
    const link = row.orcadDeployment
    if (seen.has(host)) mapped.delete(host)
    else if (link?.kind === 'wsl' && validDistro(link.distro)) mapped.set(host, link.distro)
    seen.add(host)
  }
  return mapped
}

export function isWslTerminal(
  term: Pick<LiveTerminalRecord, 'executionHostId' | 'worktreePath' | 'wslDistro'>, wsl: WslContext
): boolean {
  if (!validWsl(wsl) || !guestPath(term.worktreePath, wsl.distro)) return false
  if (term.executionHostId === 'local') return !term.worktreePath.startsWith('/')
  return Boolean(term.executionHostId?.startsWith('runtime:') && term.wslDistro?.toLowerCase() === wsl.distro.toLowerCase() &&
    guestDirectory(term.worktreePath))
}

export function validWslArgv(argv: unknown): argv is string[] {
  if (!Array.isArray(argv) || !argv.length || argv.length > 256 ||
      !argv.every(a => typeof a === 'string' && !hasControlCharacters(a) && !/[\u0085\u2028\u2029]/.test(a))) return false
  const exe = argv[0] as string
  const name = exe.split('/').pop()!
  if (!/^[A-Za-z0-9_+.][A-Za-z0-9_+.-]*$/.test(name) || name === '.' || name === '..' ||
      (name !== exe && !guestDirectory(exe))) return false
  return !/^(?:sh|dash|bash|zsh|fish|ksh|csh|env|sudo|doas|su|exec|command|eval|source|wsl|wslhost|cmd|pwsh|powershell|orca-revive)$|\.(?:exe|ps1|cmd|bat|com)$/i.test(name) &&
    !/^(?:exit|logout|return|cd|pushd|popd|builtin|alias|export|declare|set|unset|read|history|trap|wait|jobs|bg|fg|disown)$/.test(name)
}

// Restrict capture to the shell syntax that all three guest shells interpret
// identically. The launch path receives individual words, never this source.
export function wslArgv(line: string): string[] | null {
  if (!line || line.length > 8192 || /^\s/.test(line) || hasControlCharacters(line) ||
      /[;&|$<>`()\\]/.test(line)) return null
  let quote = ''
  for (const c of line) {
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === "'" || c === '"') quote = c
    else if (/[*?!#~[\]{}]/.test(c)) return null
  }
  if (quote) return null
  const args = splitCommandLine(line)
  return validWslArgv(args) ? args : null
}

export type WslLaunch = { cwd: string; argv: string[]; profile?: { key: string; value: string } }

export function wslLaunch(pane: SavedPaneRecord, config: ReviveConfig): WslLaunch | null {
  const { agent, argv, cwd, executable, command, wsl } = pane
  if (!validWsl(wsl) || pane.autoRestoreBlocked || !guestDirectory(cwd) || !guestPath(pane.worktreePath, wsl.distro)) return null
  if (agent) {
    if (!isValidSessionId(agent.sessionId) || (!normalizeAgentName(agent.agent) && !agent.launcherExecutable)) return null
    const launch = agentResumeInvocation(agent, config, { envPath: '' })
    if (agent.profileExplicit && !agent.launcherExecutable && !launch.profile) return null
    if (launch.profile && !guestDirectory(launch.profile.value)) return null
    return validWslArgv(launch.argv) ? { cwd, ...launch } : null
  }
  if (pane.isIdleShell || !validWslArgv(argv) || argv[0] !== executable || !command ||
      command !== argv.map(shellQuote).join(' ') || agentCommand(undefined, argv, config.agent_launchers) ||
      argv.some(a => /[;&|$<>`()\\]/.test(a))) return null
  return { cwd, argv }
}
