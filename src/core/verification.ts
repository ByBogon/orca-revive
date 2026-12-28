import { indexActivity } from './activity'
import { currentPaneHook, findLiveProcessForTerminal } from './capture'
import type { JournalTargetOutcome, PaneHookRecord, ReviveConfig, RuntimeStateSnapshot, SavedPaneRecord } from './types'

type Probe = () => Promise<RuntimeStateSnapshot>

async function sample(read: Probe, remaining: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), remaining) })
    ])
  } catch {
    // A lost observer does not establish that the launch failed.
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// One shared observation window for all accepted sends and new terminals.
// Never send again during verification, even if a shell still looks idle.
export async function verifyLaunches(params: {
  read?: Probe
  bootId: string
  config: ReviveConfig
  outcomes: JournalTargetOutcome[]
  saved: Map<string, SavedPaneRecord>
  hooks: () => Map<string, PaneHookRecord>
}) {
  const awaiting = new Set(params.outcomes.filter((o) => o.status === 'sent' || o.status === 'created'))
  for (const item of awaiting) {
    item.verification = 'unverified'
    item.detail = 'accepted, running state unverified'
  }
  const { read } = params
  const budget = Math.min(params.config.timeout_ms, 10_000)
  if (!read || !awaiting.size || !budget) return
  const deadline = Date.now() + budget
  let attempts = 0
  let pause = Math.min(150, Math.floor(budget / 5))
  while (awaiting.size && Date.now() < deadline) {
    if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause))
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const runtime = await sample(read, remaining)
    if (!runtime || (runtime.daemonGenerationId ?? runtime.runtimeId) !== params.bootId) break
    attempts += 1
    const active = indexActivity(runtime, params.config)
    const hooks = params.hooks()
    let observable = false
    for (const item of awaiting) {
      const pane = params.saved.get(item.targetKey)
      const term = runtime.terminals.find((t) => t.handle === item.handle && t.worktreeId === item.worktreeId)
      if (!pane || !term || term.orphaned || term.connected === false ||
          (item.ptyId && term.ptyId && item.ptyId !== term.ptyId)) continue
      if (active(pane, term)) {
        item.verification = 'verified'
        item.detail = pane.agent ? 'exact session running in target pane' : 'matching command running in target pane'
        awaiting.delete(item)
        continue
      }
      const process = findLiveProcessForTerminal(term, runtime.liveProcesses)
      const hook = currentPaneHook(term, runtime, hooks)
      if (hook?.state === 'idle' && hook.runtimeId === params.bootId &&
          Date.parse(hook.updatedAt) > Date.parse(item.updatedAt) && (!process || process.isIdle)) {
        if (hook.exitCode) {
          item.status = 'failed'
          item.verification = 'failed'
          item.detail = `shell returned exit code ${hook.exitCode}`
        } else {
          item.detail = 'shell returned to the prompt before verification'
        }
        awaiting.delete(item)
        continue
      }
      if (process) {
        observable = true
        item.detail = process.isIdle ? 'accepted, shell still idle' : 'accepted, foreground command does not match'
      }
    }
    // New tabs and the host's initial agent observation can lag a successful send.
    if (!observable && attempts >= 2) break
    pause = Math.min(Math.max(200, pause * 2), 1200, Math.max(0, deadline - Date.now() - 1))
  }
}
