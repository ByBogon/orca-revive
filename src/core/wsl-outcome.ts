import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { RevivePaths } from './paths'
import { atomicWriteJson, readJsonIfExists } from './storage'
import type { WslContext } from './types'
import { validWsl, wslScope } from './wsl'

// Only these codes may cross the startup handoff. Construct display strings locally.
const messages = {
  no_snapshot: 'No saved session. Save a running program in a new WSL2 pane.',
  no_command: 'No supported running command was saved for this guest shell.',
  wrong_install: 'The saved distribution, Linux user or hook differs. Save again using this shell.',
  wrong_pane: 'The saved workspace, tab or split did not match. Reopen the original pane.',
  same_boot: 'Neither the terminal host nor this guest restarted. No recovery was needed.',
  disabled: 'Auto restore is off. Check Revive settings and config.toml.',
  commands_disabled: 'Restore CLI commands is off. Only enable it for trusted commands.',
  denied: 'The program is outside Allowed programs. Review the allowlist.',
  agent_mode: 'Agent fallback is disabled or managed by Orca. Check agent recovery settings.',
  invalid_config: 'Revive could not read the configuration. Run diagnostics.',
  unsafe: 'The saved command or agent selector could not be verified. Save a simple launch.',
  pending: 'An interrupted recovery is pending. Review it in Restore.',
  acknowledged: 'A previous interruption was acknowledged. Check the pane before any manual retry.',
  excluded: 'A folder is excluded or could not be checked. Review exclude_roots.',
  worker: 'No worker confirmation. Check that Revive is enabled and the Orca CLI is available.',
  expired: 'The first prompt timed out. Check the worker and settle delay.',
  changed: 'The snapshot or terminal host changed during startup. Review the latest snapshot.',
  offline: 'Orca could not verify the current terminal layout or running agents.',
  disconnected: 'The terminal was disconnected, read-only or no longer attached.',
  host: 'The execution host or WSL distribution could not be verified. Check the Orca connection.',
  location: 'The workspace or branch changed. Review the original working directory.',
  busy: 'The pane was already in use. Check the running process or agent.',
  running: 'The same program or agent is already running in another pane.',
  duplicate: 'Revive already reserved this launch for the current boot. Check the original pane.',
  locked: 'Another Revive operation was in progress. Check the recovery journal.',
  typing: 'Pending keyboard input was preserved. The program was not started.',
  no_tty: 'No empty interactive terminal was available. Open a new Orca terminal.',
  cwd: 'The saved working directory is unavailable. Check the guest path and mount.',
  executable: 'The program was not found in the guest PATH. Check the shell environment.',
  authorized: 'The worker approved the launch. Check the guest pane for the running program.',
  completed: 'The restored program finished successfully.',
  failed: 'The restored program returned a nonzero exit status. Check its terminal.'
}

export type WslCode = keyof typeof messages
export type WslOutcome = { code: WslCode; at: number; message: string }
export type SkipCode = Exclude<WslCode, 'authorized' | 'completed' | 'failed'>
export type OnSkip = (reason: SkipCode) => void

export function outcomeCode(value: unknown): value is WslCode {
  return typeof value === 'string' && Object.hasOwn(messages, value)
}

export function skipCode(value: unknown): value is SkipCode {
  return outcomeCode(value) && value !== 'authorized' && value !== 'completed' && value !== 'failed'
}

export function outcomeLevel(code: WslCode) {
  return code === 'authorized' || code === 'completed' || code === 'same_boot' ? 'ok' as const : 'warning' as const
}

const fileName = /^[a-f0-9]{64}\.json$/
function records(dir: string) {
  return readdirSync(dir).filter(name => fileName.test(name)).flatMap(name => {
    const file = join(dir, name)
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 256) return []
      return [{ file, time: stat.mtimeMs }]
    } catch { return [] }
  }).sort((a, b) => b.time - a.time)
}

// Overwrite the last outcome for this installed hook. No terminal text, paths,
// account names, session IDs or command arguments belong in these files.
export function recordWslOutcome(paths: RevivePaths, wsl: WslContext, code: WslCode): void {
  if (!validWsl(wsl) || !outcomeCode(code)) return
  try {
    const dir = join(paths.stateDir, 'wsl')
    const file = join(dir, wslScope(wsl) + '.json')
    atomicWriteJson(file, { code, at: Date.now() })
    for (const old of records(dir).filter(r => r.file !== file).slice(31)) unlinkSync(old.file)
  } catch { /* Diagnostics must never interrupt the first prompt. */ }
}

export function lastWslOutcome(paths: RevivePaths, scope?: string): WslOutcome | undefined {
  try {
    const dir = join(paths.stateDir, 'wsl')
    if (!existsSync(dir) || (scope !== undefined && !/^[a-f0-9]{64}$/.test(scope))) return
    const file = scope ? join(dir, scope + '.json') : records(dir)[0]?.file
    if (!file) return
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 256) return
    const result = readJsonIfExists<{ code: unknown; at: number }>(file)
    if (!result || !outcomeCode(result.code) || !Number.isSafeInteger(result.at) ||
        result.at <= 0 || result.at > Date.now() + 60_000) return
    return { at: result.at, code: result.code, message: messages[result.code] }
  } catch { return }
}
