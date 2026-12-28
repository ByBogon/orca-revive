import { isAbsolute } from 'node:path'
import {
  agentCommand, buildAgentResumeCommand, hasControlCharacters, isAgentAllowed,
  isProgramAllowed, isRecognizedAgentExecutable, isValidSessionId
} from './agents'
import { blockedLaunches, launchClaim } from './matching'
import { powerShellLaunch } from './pwsh'
import { wslLaunch } from './wsl'
import type {
  LocationState, PolicyReason, ReadinessReason, ReadinessReport, ReadinessState, ReviveConfig,
  ReviveSnapshot, SavedPaneRecord
} from './types'

export type PolicyDecision = { allowed: boolean; managed: boolean; reasonCode: PolicyReason }

function policyReason(pane: SavedPaneRecord, config: ReviveConfig): PolicyReason {
  if (pane.agent) {
    const info = pane.agent
    if (!isValidSessionId(info.sessionId)) return 'invalid_session'
    if (info.profileExplicit && !info.launcherExecutable && (!info.profileDir || !isAbsolute(info.profileDir))) {
      return 'invalid_profile'
    }
    if (!config.resume_agents) return 'agents_disabled'
    if (config.agent_restore_mode === 'orca') return 'managed'
    if (!isAgentAllowed(info, config)) return 'not_allowed'
    if (hasControlCharacters(buildAgentResumeCommand(info, config))) return 'unsafe_input'
  } else {
    if (pane.isIdleShell || !pane.command || !pane.executable) return 'idle'
    if (isRecognizedAgentExecutable(pane.executable, config.agent_launchers) ||
        agentCommand(pane.command, pane.argv, config.agent_launchers)) return 'raw_agent'
    // Even legacy wildcard allowlists do not grant permission to replay shell text.
    if (config.restore_commands !== true) return 'commands_disabled'
    if (!isProgramAllowed(pane.executable, config)) return 'not_allowed'
    if (hasControlCharacters(pane.command)) return 'unsafe_input'
  }
  return hasControlCharacters(pane.cwd) ? 'unsafe_input' : 'allowed'
}

export function evaluatePolicy(pane: SavedPaneRecord, config: ReviveConfig): PolicyDecision {
  const reasonCode = policyReason(pane, config)
  return { allowed: reasonCode === 'allowed', managed: reasonCode === 'managed', reasonCode }
}

export type ReadinessFacts = {
  scope: ReadinessReport['scope']
  supported: boolean
  powerShellStartup?: boolean
  wslStartup?: boolean
  pending?: boolean
  configError?: boolean
  acknowledged?: ReadonlySet<string>
  destinations: ReadonlyMap<string, { location: LocationState; available: boolean; unavailable?: boolean }>
}

const advice: Record<ReadinessReason, string> = {
  allowed: 'Eligible if this pane returns idle.',
  idle: 'No saved command.',
  invalid_session: 'Save again with a valid session ID.',
  invalid_profile: 'Check the profile directory and save again.',
  managed: 'Orca manages this session.',
  agents_disabled: 'Agent recovery is disabled.',
  commands_disabled: 'Restore CLI commands is off. Only enable it for trusted commands.',
  not_allowed: 'Review allowed_programs in Setup.',
  raw_agent: 'Save the session with an ID. Raw agent launches cannot be replayed.',
  unsafe_input: 'Save a single-line command with a valid working folder.',
  config: 'Correct the configuration error in Setup.',
  pending: 'Review the recovery lock or damaged state before restarting.',
  unsupported: 'Check platform and shell support in Setup.',
  missing: 'Working folder missing. Check the location and save again.',
  host_changed: 'Host changed. Check the destination.',
  path_changed: 'Workspace moved. Review a destination in Worktree Clone.',
  unknown: 'Check the host and working folder in Orca.',
  branch_changed: 'Branch changed. Review this pane individually.',
  new_tab: 'Use Restore missing to open a tab after restart.',
  selected: 'Historical snapshot. Select panes manually to restore.',
  manual_agent: 'Review this agent individually after restart.',
  auto_off: 'Automatic restore is off. Select panes manually.',
  acknowledged: 'Inspect the interrupted command before a manual retry.',
  duplicate: 'Same launch as another pane. Review only one copy.',
  destination_unavailable: 'Check the terminal identity and connection.'
}

export function assessReadiness(snapshot: ReviveSnapshot, config: ReviveConfig, facts: ReadinessFacts): ReadinessReport {
  const report: ReadinessReport = { snapshotId: snapshot.id, scope: facts.scope, rows: [],
    counts: { candidate: 0, manual: 0, managed: 0, blocked: 0 } }
  const blocked = blockedLaunches(snapshot.workspaces.flatMap(w => w.panes), facts.acknowledged)
  const scheduled = new Set<string>()
  for (const ws of snapshot.workspaces) for (const pane of ws.panes) {
    const key = ws.worktreeId + '::' + pane.handle
    const policy = evaluatePolicy(pane, config)
    if (policy.reasonCode === 'idle') continue
    const destination = facts.destinations.get(key)
    const identity = launchClaim(pane)
    function add(state: ReadinessState, reasonCode: ReadinessReason) {
      const nextAction = reasonCode === 'allowed' && pane.wsl
        ? `Eligible at the first empty ${pane.wsl.shell} prompt with the same WSL2 hook in ${pane.wsl.distro}.`
        : facts.powerShellStartup && reasonCode === 'allowed'
          ? 'Eligible at the first empty PowerShell 7 prompt.' : advice[reasonCode]
      report.rows.push({ key, state, reasonCode, nextAction })
      report.counts[state]++
    }
    if (policy.managed) add('managed', 'managed')
    else if (facts.configError) add('blocked', 'config')
    else if (facts.pending) add('blocked', 'pending')
    else if (!policy.allowed) add('blocked', policy.reasonCode)
    else if (pane.wsl ? !facts.wslStartup : !facts.supported) add('blocked', 'unsupported')
    else if (!destination) add('blocked', 'unknown')
    else if (destination.location !== 'same' && destination.location !== 'branch_changed') add('blocked', destination.location)
    else if (destination.unavailable) add('blocked', 'destination_unavailable')
    else if (pane.autoRestoreBlocked || facts.acknowledged?.has(key) || (identity && blocked.has(identity))) add('manual', 'acknowledged')
    else if (destination.location === 'branch_changed') add('manual', 'branch_changed')
    else if (facts.scope === 'selected') add('manual', 'selected')
    else if (!config.auto_restore) add('manual', 'auto_off')
    else if (pane.agent && config.agent_restore_mode === 'manual') add('manual', 'manual_agent')
    else if (facts.powerShellStartup && (!pane.tabId || !pane.leafId || !destination.available)) add('blocked', 'destination_unavailable')
    else if (pane.wsl ? !wslLaunch(pane, config) : facts.powerShellStartup && !powerShellLaunch(pane, config)) add('blocked', 'unsafe_input')
    else if (!destination.available) add('manual', 'new_tab')
    else if (identity && scheduled.has(identity)) add('manual', 'duplicate')
    else {
      add('candidate', 'allowed')
      if (identity) scheduled.add(identity)
    }
  }
  return report
}
