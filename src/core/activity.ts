import {
  agentCommand,
  agentProfileHints,
  extractAgentSessionFromArgv,
  normalizeAgentName,
  orcaResumeAgentId
} from './agents'
import { commandClaim, launchClaim } from './matching'
import { currentPaneHook, findLiveProcessForTerminal } from './capture'
import type {
  DetectedLiveProcess,
  LaunchObservation,
  PaneHookRecord,
  ReviveConfig,
  RuntimeStateSnapshot,
  SavedPaneRecord
} from './types'

type Location = { handle?: string; ptyId?: string; worktreeId?: string }
type Activity = Location & { provider?: string }

// A history match can suppress a duplicate, but only an observation tied to the
// intended terminal can verify a send. Cached sessions never establish liveness.
export function indexActivity(runtime: RuntimeStateSnapshot, config: ReviveConfig, hooks?: Map<string, PaneHookRecord>) {
  const sessions = new Map<string, Activity[]>()
  const commands = new Map<string, Activity[]>()
  const rawToCanonical = new Map<string, string | null>()
  for (const w of runtime.workspaces) {
    if (!w.rawId || w.rawId === w.id) continue
    rawToCanonical.set(w.rawId, rawToCanonical.has(w.rawId) ? null : w.id)
  }
  const canonicalWs = (id: string | undefined) => {
    if (!id) return undefined
    const mapped = rawToCanonical.get(id)
    return typeof mapped === 'string' ? mapped : id
  }
  function add(index: Map<string, Activity[]>, key: string, activity: Activity) {
    const list = index.get(key) ?? []
    list.push(activity)
    index.set(key, list)
  }
  function session(id: string, provider: string | null | undefined, location: Location = {}) {
    const agent = normalizeAgentName(provider)
    add(sessions, id, { ...location, provider: agent ? orcaResumeAgentId(agent) : '*' })
  }
  for (const a of runtime.observedAgents) {
    if (!a.cached && a.sessionId && a.state !== 'done') {
      session(a.sessionId, a.agent, a.state ? { handle: a.terminalId, worktreeId: a.workspaceId ?? undefined } : {})
    }
  }
  function foreground(proc: DetectedLiveProcess, worktreeId: string | undefined, location: Location) {
    if (proc.isIdle || proc.isStartup) return
    const invocation = agentCommand(proc.command, proc.argv, config.agent_launchers)
    if (invocation) {
      const hints = agentProfileHints(invocation.argv, config.agent_launchers, proc.envHints)
      const hit = extractAgentSessionFromArgv(invocation.argv, config.agent_launchers, hints)
      if (hit) session(hit.sessionId, hit.agent, location)
      return
    }
    const key = commandClaim(worktreeId, proc)
    if (key) add(commands, key, location)
  }
  const seen = new Set<DetectedLiveProcess>()
  for (const term of runtime.terminals) {
    const proc = findLiveProcessForTerminal(term, runtime.liveProcesses)
    if (proc) {
      seen.add(proc)
      foreground(proc, term.worktreeId, { worktreeId: term.worktreeId, handle: term.handle, ptyId: term.ptyId ?? proc.ptyId })
    }
    const hook = currentPaneHook(term, runtime, hooks)
    if (!hook || hook.state !== 'running' || proc?.isIdle || proc?.isStartup ||
        term.orphaned || term.connected === false || hook.runtimeId !== (runtime.daemonGenerationId ?? runtime.runtimeId) ||
        (proc?.foregroundStartedAtMs && Date.parse(hook.updatedAt) + 1000 < proc.foregroundStartedAtMs)) continue
    const location = { handle: term.handle, ptyId: term.ptyId, worktreeId: term.worktreeId }
    if (hook.sessionId) session(hook.sessionId, hook.agent, location)
    else {
      const key = commandClaim(term.worktreeId, hook)
      if (key) add(commands, key, location)
    }
  }
  for (const proc of runtime.liveProcesses ?? []) {
    if (!seen.has(proc)) {
      const worktreeId = canonicalWs(proc.worktreeId)
      foreground(proc, worktreeId, { worktreeId, handle: proc.handle, ptyId: proc.ptyId })
    }
  }
  for (const a of runtime.detachedAgents ?? []) session(a.sessionId, a.agent)
  for (const s of runtime.historySessions) if (s.running) session(s.sessionId, s.agent)
  return (pane: SavedPaneRecord, target?: Location): Activity | undefined => {
    const provider = pane.agent && orcaResumeAgentId(pane.agent.agent)
    const locations = pane.agent ? sessions.get(pane.agent.sessionId) : commands.get(launchClaim(pane) ?? '')
    return locations?.find((item) =>
      (!provider || item.provider === provider || (!target && item.provider === '*')) &&
      (!target || (item.handle === target.handle && (!item.worktreeId || canonicalWs(item.worktreeId) === canonicalWs(target.worktreeId)) &&
        (!target.ptyId || !item.ptyId || item.ptyId === target.ptyId))))
  }
}

// A prompt event after a shell hook handoff clears a queued input, including
// when the user edited or discarded it. An idle process alone proves neither.
export function pendingLaunch(
  observation: LaunchObservation | undefined, runtime: RuntimeStateSnapshot, hooks?: Map<string, PaneHookRecord>
): LaunchObservation | undefined {
  if (!observation || observation.state === 'verified') return
  const byPty = observation.ptyId && runtime.terminals.find((t) => t.ptyId === observation.ptyId)
  const term = byPty || runtime.terminals.find((t) => t.handle === observation.handle &&
    (!observation.ptyId || !t.ptyId || t.ptyId === observation.ptyId))
  if (!term) return observation.state === 'queued' ? undefined : observation
  const current = { ...observation, handle: term.handle }
  const hook = currentPaneHook(term, runtime, hooks)
  if (hook && hook.runtimeId === (runtime.daemonGenerationId ?? runtime.runtimeId) &&
      Date.parse(hook.updatedAt) > Date.parse(observation.updatedAt)) {
    if (hook.state === 'idle' && hook.exitCode) return { ...current, state: 'failed' }
    return
  }
  if (current.state === 'queued') {
    const process = findLiveProcessForTerminal(term, runtime.liveProcesses)
    if (process && !process.isIdle && !process.isStartup) return { ...current, state: 'unverified' }
  }
  return current
}
