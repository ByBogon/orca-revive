import { capturePolicy } from './exclusions'
import { launchClaim } from './matching'
import type { RevivePaths } from './paths'
import { loadJournal, loadPaneHookRecords, retainedSnapshot } from './storage'
import { indexActivity, pendingLaunch } from './activity'
import { currentPaneHook, findLiveProcessForTerminal } from './capture'
import type {
  JournalTargetOutcome, LaunchObservation, PaneHookRecord, RecheckInput, RecheckResult,
  ReviveConfig, RuntimeStateSnapshot, SavedPaneRecord
} from './types'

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

function findTarget(runtime: RuntimeStateSnapshot, pane: SavedPaneRecord, attempt: { handle?: string; ptyId?: string }) {
  const targets = runtime.terminals.filter(t => t.worktreeId === pane.worktreeId &&
    (attempt.ptyId ? t.ptyId === attempt.ptyId : t.handle === attempt.handle))
  const term = targets.length === 1 ? targets[0] : undefined
  return term && !term.orphaned && term.connected !== false ? term : undefined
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
      if (!pane) continue
      const term = findTarget(runtime, pane, item)
      if (!term) continue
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

function locateAttempt(paths: RevivePaths, input: Pick<RecheckInput, 'snapshotId' | 'paneKey'>) {
  const snapshot = retainedSnapshot(paths, input.snapshotId)
  const panes = snapshot?.workspaces.flatMap(ws => ws.panes.filter(p => ws.worktreeId + '::' + p.handle === input.paneKey))
  if (!panes || panes.length !== 1) return
  const pane = panes[0]
  const key = launchClaim(pane)
  if (!key) return
  const attempts: { boot: string; observation: LaunchObservation }[] = []
  for (const [boot, claims] of Object.entries(loadJournal(paths).claims)) {
    const observation = claims.launches?.[key]
    if (observation?.snapshotId === input.snapshotId && !observation.superseded && (!observation.paneKey || observation.paneKey === input.paneKey)) {
      attempts.push({ boot, observation })
    }
  }
  attempts.sort((a, b) => b.observation.updatedAt.localeCompare(a.observation.updatedAt))
  if (!attempts.length || attempts[0].observation.updatedAt === attempts[1]?.observation.updatedAt) return
  return { pane, key, ...attempts[0] }
}

export function latestAttemptTime(paths: RevivePaths, snapshotId: string, paneKey: string) {
  return locateAttempt(paths, { snapshotId, paneKey })?.observation.updatedAt
}

// A single observation cannot dispatch, claim, acknowledge or revise an earlier outcome.
export async function recheckLaunch(
  paths: RevivePaths, input: RecheckInput, config: ReviveConfig, read: Probe
): Promise<RecheckResult> {
  const stale: RecheckResult = { state: 'stale', reasonCode: 'attempt_changed' }
  const before = locateAttempt(paths, input)
  if (!before || before.observation.updatedAt !== input.observedAt) return stale
  if (capturePolicy(before.pane.worktreePath, before.pane.cwd, config.exclude_roots) !== 'allow') return stale
  const budget = Math.min(config.timeout_ms, 10_000)
  if (!(budget > 0)) return { state: 'unverified', reasonCode: 'observation_disabled' }
  const runtime = await sample(read, budget)
  const after = locateAttempt(paths, input)
  if (!after || after.key !== before.key || after.boot !== before.boot ||
      after.observation.updatedAt !== input.observedAt || after.observation.handle !== before.observation.handle ||
      after.observation.ptyId !== before.observation.ptyId) return stale
  if (!runtime || runtime.runtimeId === 'offline') return { state: 'unverified', reasonCode: 'unavailable' }
  if ((runtime.daemonGenerationId ?? runtime.runtimeId) !== after.boot) return stale
  const { pane, observation } = after
  const term = findTarget(runtime, pane, observation)
  if (!term && runtime.terminals.some(t => t.handle === observation.handle && (t.worktreeId !== pane.worktreeId ||
      (observation.ptyId && t.ptyId && observation.ptyId !== t.ptyId)))) return stale
  const active = indexActivity(runtime, config)
  if (term && active(pane, term)) return { state: 'confirmed', reasonCode: 'matching_target', focusHandle: term.handle }
  const hooks = loadPaneHookRecords(paths)
  const last = pendingLaunch(observation, runtime, hooks)
  if (term && last?.state === 'queued') return { state: 'queued', reasonCode: 'awaiting_input', focusHandle: term.handle }
  const elsewhere = runtime.terminals.find(t => t !== term && t.handle !== observation.handle && !t.orphaned &&
    t.connected !== false && (!observation.ptyId || t.ptyId !== observation.ptyId) && active(pane, t))
  if (elsewhere) return { state: 'elsewhere', reasonCode: 'different_target', focusHandle: elsewhere.handle }
  if (term && last?.state === 'failed') return { state: 'failed', reasonCode: 'nonzero_exit', focusHandle: term.handle }
  return { state: 'unverified', reasonCode: 'no_evidence', ...(term ? { focusHandle: term.handle } : {}) }
}
