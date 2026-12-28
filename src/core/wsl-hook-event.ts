import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { hasControlCharacters } from './agents'
import { createOrcaCliClient, handleHookEvent } from './engine'
import { resolveDaemonGenerationId, type RevivePaths } from './paths'
import { requestPowerShellStartup } from './pwsh-handoff'
import { loadConfigFile } from './toml'
import { guestDirectory, isWslTerminal, validWsl, validWslArgv, wslArgv } from './wsl'
import { recordWslOutcome, skipCode } from './wsl-outcome'
import { wslPolicy } from './exclusions'

const SELECTORS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR', 'MIMOCODE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']

// Do not rely on WSLENV to export the guest environment or put the typed line
// into process arguments. Only selectors for supported agent profiles cross.
export function parseWslInput(data: string, phase: string) {
  if (!data.endsWith('\0') || data.length > 65536 || data.includes('\ufffd')) return null
  const fields = data.slice(0, -1).split('\0')
  if (fields.length < 17 || !['start', 'launch', 'end', 'finished', 'prompt', 'skip'].includes(phase)) return null
  const [distro, uid, shell, installId, kernel, generation, handle, paneKey, worktreeId, ptyId, cwd, code] = fields
  const ended = phase === 'end' || phase === 'finished'
  const reason = phase === 'skip' && skipCode(code) && ['typing', 'no_tty', 'cwd', 'executable', 'worker'].includes(code)
    ? code : undefined
  const boot = createHash('sha256').update(generation).digest('hex').slice(0, 32)
  const wsl: unknown = { distro, uid, shell, installId, boot }
  if (!validWsl(wsl) || !/microsoft.*WSL2/i.test(kernel) ||
      !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}:\d{1,20}$/i.test(generation) ||
      !handle || !guestDirectory(cwd) || fields.slice(0, 17).some(hasControlCharacters) ||
      (ended ? !/^\d{1,3}$/.test(code) : phase === 'skip' ? !reason : Boolean(code))) return null
  const hints: Record<string, string> = {}
  for (const [i, value] of fields.slice(12, 17).entries()) {
    if (!value) continue
    if (!guestDirectory(value)) return null
    hints[SELECTORS[i]] = value
  }
  const payload = fields.slice(17)
  const argv = phase === 'start' ? (payload.length === 1 && wslArgv(payload[0])) : payload
  if (phase === 'start' || phase === 'launch' ? !validWslArgv(argv) : payload.length !== 0) return null
  return { wsl, handle, paneKey, worktreeId, ptyId, cwd, envHints: hints, argv: argv || [], reason, exitCode: ended ? Number(code) : null }
}

export async function wslHookEvent(paths: RevivePaths, phase: string, userData: string, orcaBin?: string) {
  if (process.platform !== 'win32' || !isAbsolute(userData) || process.stdin.isTTY) return 1
  const event = parseWslInput(readFileSync(0, 'utf8'), phase)
  if (!event) return 1
  if (event.reason) {
    recordWslOutcome(paths, event.wsl, event.reason)
    return 0
  }
  const bootId = resolveDaemonGenerationId({ env: { ...process.env, ORCA_USER_DATA_PATH: userData }, fallbackRuntimeId: 'orca-worker' })
  if (phase === 'prompt') {
    const launch = await requestPowerShellStartup(paths, { ...event, bootId }, undefined,
      reason => recordWslOutcome(paths, event.wsl, reason))
    if (launch) {
      const { profile } = launch
      process.stdout.write(['revive-wsl-v1', launch.cwd, profile?.key ?? '-', profile?.value ?? '-', ...launch.argv, 'end', ''].join('\n'))
    }
    return 0
  }
  const { config } = loadConfigFile(paths.configFile)
  let worktreePath
  if (config.exclude_roots.length) {
    const { terminals } = await createOrcaCliClient(orcaBin).readTerminalLayouts()
    const matching = terminals.filter(t => t.handle === event.handle)
    const term = matching[0]
    if (matching.length !== 1 || !term.connected || !term.writable || term.orphaned || !isWslTerminal(term, event.wsl) ||
        (event.worktreeId && term.worktreeId !== event.worktreeId) || (event.ptyId && term.ptyId !== event.ptyId) ||
        (event.paneKey && term.tabId + ':' + term.leafId !== event.paneKey)) return 1
    worktreePath = term.worktreePath
  }
  if (phase === 'launch' && wslPolicy(event.wsl, worktreePath, event.cwd, config.exclude_roots) !== 'allow') {
    recordWslOutcome(paths, event.wsl, 'excluded')
    return 1
  }
  handleHookEvent({ ...event, paths, worktreePath, phase: event.exitCode !== null ? 'end' : 'start',
    runtimeId: bootId, launchers: config.agent_launchers, excludeRoots: config.exclude_roots })
  if (phase === 'launch') recordWslOutcome(paths, event.wsl, 'authorized')
  if (phase === 'finished') recordWslOutcome(paths, event.wsl, event.exitCode === 0 ? 'completed' : 'failed')
  return 0
}
