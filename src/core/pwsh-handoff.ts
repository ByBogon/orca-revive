import { existsSync, lstatSync, readdirSync, unlinkSync, watch } from 'node:fs'
import { join } from 'node:path'
import type { RevivePaths } from './paths'
import {
  claimStartup, currentRequest, prepareStartup, prepareWslStartup, PROMPT_LIFETIME_MS, type PowerShellPrompt, type StartupRequest
} from './pwsh-startup'
import { atomicWriteJson, ensureDir, loadJournal, loadLatestSnapshot, readJsonIfExists } from './storage'
import { loadConfigFile } from './toml'
import type { ReviveConfig, RuntimeStateSnapshot } from './types'

function remove(path: string): void {
  try { unlinkSync(path) } catch { /* The peer may have already removed the file. */ }
}

function readSmall<T>(path: string): T | null {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 2048) return null
    return readJsonIfExists<T>(path)
  } catch { return null }
}

function pause(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

export async function requestPowerShellStartup(paths: RevivePaths, prompt: PowerShellPrompt, timeout = PROMPT_LIFETIME_MS) {
  const { config, fileKeys } = loadConfigFile(paths.configFile)
  if ((fileKeys.includes('auto_restore') && !config.auto_restore) ||
      (fileKeys.includes('allowed_programs') && !config.allowed_programs.length)) return null
  const plans = prompt.wsl ? prepareWslStartup(paths, prompt, config) : [prepareStartup(paths, prompt, config)]
  const plan = plans[0]
  if (!plan) return null
  const dir = join(paths.stateDir, 'pwsh')
  const ready = join(dir, plan.request.nonce + '.ready')
  const reply = join(dir, plan.request.nonce + '.reply')
  const deadline = Date.now() + Math.min(PROMPT_LIFETIME_MS, timeout)
  try {
    atomicWriteJson(ready, plan.request)
    while (Date.now() < deadline && currentRequest(plan.request)) {
      if (existsSync(reply)) {
        const answer = readSmall<{ proof?: string }>(reply)
        const matching = plans.filter(candidate => candidate && answer?.proof === candidate.proof)
        if (matching.length !== 1 || loadJournal(paths).pending ||
            loadLatestSnapshot(paths)?.id !== plan.request.snapshotId) return null
        return matching[0]!.launch
      }
      await pause(65)
    }
    return null
  } finally {
    remove(ready)
    remove(reply)
  }
}

type PowerShellHost = {
  config(): Promise<ReviveConfig>
  read(): Promise<RuntimeStateSnapshot>
  changed?(): void
  idle?(): void
  error?(): void
}

// The worker never types into a pane. All it can return is a digest of a locally
// reconstructed launch, bound to the first prompt, this boot and this snapshot.
export function listenForPowerShell(paths: RevivePaths, host: PowerShellHost) {
  const dir = join(paths.stateDir, 'pwsh')
  ensureDir(dir)
  let closed = false
  let active = false
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule() {
    if (closed) return
    if (active) { dirty = true; return }
    if (timer === undefined) timer = setTimeout(() => { timer = undefined; void scan() }, 25)
  }
  async function scan() {
    active = true
    const batch: StartupRequest[] = []
    try {
      for (const name of readdirSync(dir)) {
        if (!/^[a-f0-9]{32}\.(ready|reply)$/.test(name)) continue
        const path = join(dir, name)
        if (name.endsWith('.reply')) {
          try { if (Date.now() - lstatSync(path).mtimeMs > PROMPT_LIFETIME_MS) remove(path) } catch { /* consumed */ }
          continue
        }
        const item = readSmall<StartupRequest>(path)
        if (!item || !currentRequest(item) || item.nonce + '.ready' !== name) { remove(path); continue }
        if (!existsSync(join(dir, item.nonce + '.reply'))) batch.push(item)
      }
      if (!batch.length) return
      const settings = await host.config()
      let runtime: RuntimeStateSnapshot | undefined
      if (!closed && settings.auto_restore && settings.allowed_programs.length) {
        const settle = Math.max(0, ...batch.map(r => r.createdAtMs + settings.settle_ms - Date.now()))
        if (settle < PROMPT_LIFETIME_MS) {
          if (settle) await pause(settle)
          if (!closed) runtime = await host.read()
        }
      }
      const latest = runtime && !closed ? await host.config() : null
      let changed = false
      for (const request of batch) {
        if (closed || !currentRequest(request) || !existsSync(join(dir, request.nonce + '.ready'))) continue
        const proof = runtime && latest ? claimStartup(paths, request, latest, runtime) : null
        atomicWriteJson(join(dir, request.nonce + '.reply'), { proof })
        if (proof) changed = true
      }
      if (changed) host.changed?.()
    } catch {
      for (const item of batch) {
        const reply = join(dir, item.nonce + '.reply')
        if (closed || existsSync(reply) || !existsSync(join(dir, item.nonce + '.ready'))) continue
        try { atomicWriteJson(reply, { proof: null }) } catch { /* The waiting hook has a deadline. */ }
      }
      if (!closed) host.error?.()
    } finally {
      active = false
      if (dirty) { dirty = false; schedule() }
      else if (!closed) host.idle?.()
    }
  }
  const watcher = watch(dir, { persistent: false }, (_, name) => {
    if (!name || name.endsWith('.ready')) schedule()
  })
  watcher.on('error', () => { if (!closed) host.error?.() })
  schedule() // Include prompts that arrived before worker activation.
  return {
    get busy() { return active || timer !== undefined },
    dispose() {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      watcher.close()
    }
  }
}
