import { captureFilter, permittedSnapshot, wslPolicy } from './exclusions'
import { checkLocation, locationProbe, observedHost } from './location'
import { guestDirectory, isWslTerminal } from './wsl'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readlinkSync } from 'node:fs'
import { basename } from 'node:path'
import { agentCommand, type CodexSessionIndex, isRecognizedAgentExecutable, resolveCapturedAgent, splitCommandLine } from './agents'
import { blockedLaunches, launchClaim, matchTerminals } from './matching'
import { generateSnapshotId } from './storage'
import type {
  DetectedLiveProcess,
  LiveTerminalRecord,
  ObservedAgentSession,
  PaneHookRecord,
  ProcessTableEntry,
  ReviveConfig,
  ReviveSnapshot,
  RuntimeStateSnapshot,
  SavedPaneRecord,
  SavedWorkspaceRecord,
  SnapshotTrigger,
  VisualLayoutNode
} from './types'

const SHELL_NAMES = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh'])

const WHITELISTED_ENV_KEYS = new Set([
  'ORCA_TERMINAL_HANDLE',
  'ORCA_PANE_KEY',
  'ORCA_PTY_ID',
  'ORCA_WORKTREE_ID',
  'ORCA_WORKSPACE_ID',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'OPENCODE_CONFIG_DIR',
  'MIMOCODE_CONFIG_DIR',
  'PI_CODING_AGENT_DIR'
])

export function isShellExecutable(exe: string | undefined): boolean {
  if (!exe) return false
  const clean = basename(exe).replace(/^-/, '').toLowerCase()
  return SHELL_NAMES.has(clean)
}

export function readProcessTable(): ProcessTableEntry[] {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,tpgid=,tty=,stat=,comm=,args='], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024
    })
    const entries: ProcessTableEntry[] = []
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(trimmed)
      if (!match) continue
      entries.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        tpgid: Number(match[4]),
        tty: match[5],
        stat: match[6],
        comm: match[7],
        args: match[8] || match[7]
      })
    }
    return entries
  } catch {
    return []
  }
}

export function readProcessCwds(pids: number[]): Map<number, string> {
  const result = new Map<number, string>()
  const unique = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))]
  if (unique.length === 0) return result

  if (process.platform === 'linux') {
    for (const pid of unique) {
      const link = `/proc/${pid}/cwd`
      if (!existsSync(link)) continue
      try {
        result.set(pid, readlinkSync(link))
      } catch {
        // Process exited or permission denied.
      }
    }
    return result
  }

  try {
    const out = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', unique.join(',')], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024
    })
    let currentPid: number | null = null
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('p')) {
        currentPid = Number(line.slice(1))
      } else if (line.startsWith('n') && currentPid !== null) {
        result.set(currentPid, line.slice(1))
      }
    }
  } catch {
    // lsof may return nonzero if some PIDs vanished; ignore missing entries.
  }
  return result
}

function parseWhitelistedEnvFromTokens(tokens: string[]): Record<string, string> {
  const hints: Record<string, string> = {}
  for (const token of tokens) {
    const eq = token.indexOf('=')
    if (eq <= 0) continue
    const key = token.slice(0, eq)
    if (!WHITELISTED_ENV_KEYS.has(key)) continue
    const val = token.slice(eq + 1)
    if (val) hints[key] = val
  }
  return hints
}

const WHITELISTED_ENV_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ...WHITELISTED_ENV_KEYS
].map((key) => [
  key,
  new RegExp(`(?:^|\\s)${key}=([^\\s]+(?:\\s+(?![A-Z_][A-Z0-9_]*=)[^\\s]+)*)`)
])

function extractWhitelistedHintsFromCommandLine(commandLine: string): Record<string, string> {
  const hints: Record<string, string> = {}
  for (const [key, pattern] of WHITELISTED_ENV_PATTERNS) {
    const match = pattern.exec(commandLine)
    if (match && match[1]) {
      const cleaned = match[1].trim()
      if (cleaned) hints[key] = cleaned
    }
  }
  return hints
}

export function parsePsEwwBatchOutput(output: string): Map<number, Record<string, string>> {
  const result = new Map<number, Record<string, string>>()
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    if (!Number.isInteger(pid) || pid <= 0) continue
    result.set(pid, extractWhitelistedHintsFromCommandLine(match[2]))
  }
  return result
}

export function readProcessEnvHintsBatch(pids: number[]): Map<number, Record<string, string>> {
  const result = new Map<number, Record<string, string>>()
  const unique = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))]
  if (unique.length === 0) return result

  if (process.platform === 'linux') {
    for (const pid of unique) {
      const environPath = `/proc/${pid}/environ`
      if (!existsSync(environPath)) continue
      try {
        const raw = readFileSync(environPath, 'utf8')
        result.set(pid, parseWhitelistedEnvFromTokens(raw.split('\0')))
      } catch {
        // Process exited or permission denied.
      }
    }
    return result
  }

  try {
    const out = execFileSync('ps', ['eww', '-o', 'pid=,command=', '-p', unique.join(',')], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024
    })
    return parsePsEwwBatchOutput(out)
  } catch {
    return result
  }
}

export function readProcessEnvHints(pid: number): Record<string, string> {
  return readProcessEnvHintsBatch([pid]).get(pid) ?? {}
}

export function parsePsLstartBatchOutput(output: string): Map<number, number> {
  const result = new Map<number, number>()
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    if (!Number.isInteger(pid) || pid <= 0) continue
    const parsed = Date.parse(match[2])
    if (Number.isFinite(parsed)) {
      result.set(pid, parsed)
    }
  }
  return result
}

export function readProcessStartTimesBatch(pids: number[]): Map<number, number> {
  const result = new Map<number, number>()
  const unique = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))]
  if (unique.length === 0) return result
  try {
    const out = execFileSync('ps', ['-o', 'pid=,lstart=', '-p', unique.join(',')], {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' }
    })
    return parsePsLstartBatchOutput(out)
  } catch {
    return result
  }
}

export function analyzeProcessTree(
  entries: ProcessTableEntry[],
  options: {
    ptyHostPids?: number[]
    readEnvHints?: (pid: number) => Record<string, string>
    cwds?: Map<number, string>
    startTimes?: Map<number, number>
  } = {}
): DetectedLiveProcess[] {
  const byPid = new Map<number, ProcessTableEntry>()
  const childrenByPpid = new Map<number, ProcessTableEntry[]>()
  const byTtyAndPgid = new Map<string, ProcessTableEntry[]>()
  for (const entry of entries) {
    byPid.set(entry.pid, entry)
    const list = childrenByPpid.get(entry.ppid) ?? []
    list.push(entry)
    childrenByPpid.set(entry.ppid, list)
    if (entry.tty && entry.tty !== '??' && entry.tty !== '?') {
      const key = `${entry.tty}\0${entry.pgid}`
      const fgList = byTtyAndPgid.get(key) ?? []
      fgList.push(entry)
      byTtyAndPgid.set(key, fgList)
    }
  }

  const hostPids = options.ptyHostPids && options.ptyHostPids.length > 0
    ? options.ptyHostPids
    : entries.filter((e) => e.args.includes('orca-terminal-host')).map((e) => e.pid)

  const shells: ProcessTableEntry[] = []
  const seenShells = new Set<number>()

  for (const hostPid of hostPids) {
    const directChildren = childrenByPpid.get(hostPid) ?? []
    for (const child of directChildren) {
      if (isShellExecutable(child.comm) || isShellExecutable(child.args.split(/\s+/)[0])) {
        if (!seenShells.has(child.pid)) {
          seenShells.add(child.pid)
          shells.push(child)
        }
        continue
      }
      // On macOS, orca-terminal-host spawns /usr/bin/login which spawns the login shell.
      const grandChildren = childrenByPpid.get(child.pid) ?? []
      for (const grand of grandChildren) {
        if (isShellExecutable(grand.comm) || isShellExecutable(grand.args.split(/\s+/)[0])) {
          if (!seenShells.has(grand.pid)) {
            seenShells.add(grand.pid)
            shells.push(grand)
          }
        }
      }
    }
  }

  const results: DetectedLiveProcess[] = []
  const readEnv = options.readEnvHints

  for (const shell of shells) {
    const hasTty = Boolean(shell.tty && shell.tty !== '??' && shell.tty !== '?')
    const fgMembers = hasTty && shell.tpgid > 0
      ? (byTtyAndPgid.get(`${shell.tty}\0${shell.tpgid}`) ?? [])
      : []

    const envFromShell = readEnv ? readEnv(shell.pid) : {}
    let isIdle = false
    let isStartup = false
    let foregroundPid: number | undefined
    let executable: string | undefined
    let argv: string[] | undefined
    let command: string | undefined
    let envHints: Record<string, string> = { ...envFromShell }

    if (shell.tpgid <= 0 || fgMembers.length === 0) {
      isIdle = true
    } else if (shell.tpgid === shell.pgid) {
      const nonShell = fgMembers.filter((m) => m.pid !== shell.pid && !isShellExecutable(m.comm))
      if (nonShell.length === 0) {
        isIdle = true
      } else {
        isStartup = true
        isIdle = false
      }
    } else {
      const leader =
        fgMembers.find((m) => m.pid === shell.tpgid) ??
        fgMembers.filter((m) => !isShellExecutable(m.comm)).sort((a, b) => a.pid - b.pid)[0] ??
        fgMembers[0]
      if (leader) {
        foregroundPid = leader.pid
        const cmdStr = leader.args.trim()
        const parsed = splitCommandLine(cmdStr)
        if (parsed.length > 0) {
          argv = parsed
          executable = parsed[0]
          command = cmdStr
        }
        if (readEnv) {
          const childEnv = readEnv(leader.pid)
          envHints = { ...envHints, ...childEnv }
        }
        isIdle = false
      } else {
        isIdle = true
      }
    }

    const cwdPid = foregroundPid ?? shell.pid
    const cwd = options.cwds?.get(cwdPid) ?? options.cwds?.get(shell.pid)
    const foregroundStartedAtMs =
      foregroundPid !== undefined ? options.startTimes?.get(foregroundPid) : undefined

    const worktreeId = envHints.ORCA_WORKTREE_ID ?? envHints.ORCA_WORKSPACE_ID
    results.push({
      ...(envHints.ORCA_TERMINAL_HANDLE !== undefined ? { handle: envHints.ORCA_TERMINAL_HANDLE } : {}),
      ...(envHints.ORCA_PANE_KEY !== undefined ? { paneKey: envHints.ORCA_PANE_KEY } : {}),
      ...(envHints.ORCA_PTY_ID !== undefined ? { ptyId: envHints.ORCA_PTY_ID } : {}),
      ...(worktreeId !== undefined ? { worktreeId } : {}),
      tty: shell.tty,
      shellPid: shell.pid,
      shellPgid: shell.pgid,
      tpgid: shell.tpgid,
      isIdle,
      isStartup,
      ...(foregroundPid !== undefined ? { foregroundPid } : {}),
      ...(foregroundStartedAtMs !== undefined ? { foregroundStartedAtMs } : {}),
      ...(executable ? { executable } : {}),
      ...(argv ? { argv } : {}),
      ...(command ? { command } : {}),
      ...(cwd ? { cwd } : {}),
      ...(Object.keys(envHints).length > 0 ? { envHints } : {})
    })
  }

  return results
}

export function inspectLiveOrcaProcesses(ptyHostPids?: number[], roots: readonly string[] = []): DetectedLiveProcess[] {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return []
  const table = readProcessTable()
  if (table.length === 0) return []
  const pre = analyzeProcessTree(table, { ptyHostPids })
  const pidsToStat = pre.flatMap((p) => (p.foregroundPid ? [p.shellPid, p.foregroundPid] : [p.shellPid]))
  const fgPids = pre.flatMap((p) => (p.foregroundPid ? [p.foregroundPid] : []))
  const cwds = readProcessCwds(pidsToStat)
  const check = captureFilter(roots)
  const eligible = (pid: number) => check(cwds.get(pid), cwds.get(pid)) === 'allow'
  const envByPid = readProcessEnvHintsBatch(pidsToStat.filter(eligible))
  const startTimes = readProcessStartTimesBatch(fgPids.filter(eligible))
  return analyzeProcessTree(table, {
    ptyHostPids,
    readEnvHints: (pid) => envByPid.get(pid) ?? {},
    cwds,
    startTimes
  }).filter(p => eligible(p.shellPid) && (!p.foregroundPid || eligible(p.foregroundPid)))
}

function indexVisualLayout(node: VisualLayoutNode | undefined): Map<string, { tabId?: string; tabTitle?: string; paneIndex: number }> {
  const map = new Map<string, { tabId?: string; tabTitle?: string; paneIndex: number }>()
  let counter = 0

  const visit = (cur: VisualLayoutNode, tabId?: string, tabTitle?: string): void => {
    if (cur.type === 'group') {
      for (const tab of cur.tabs) {
        visit(tab.panes, tab.tabId, tab.title)
      }
    } else if (cur.type === 'split') {
      visit(cur.first, tabId, tabTitle)
      visit(cur.second, tabId, tabTitle)
    } else if (cur.type === 'terminal' && cur.handle) {
      map.set(cur.handle, { tabId: cur.tabId ?? tabId, tabTitle, paneIndex: counter })
      counter += 1
    }
  }

  if (node) visit(node)
  return map
}

export function currentPaneHook(
  term: LiveTerminalRecord, runtime: RuntimeStateSnapshot, records?: Map<string, PaneHookRecord>
): PaneHookRecord | null {
  const hook = records?.get(term.handle)
  if (!hook) return null
  if (hook.worktreeId) {
    if (hook.wsl) {
      if (hook.worktreeId !== (term.rawWorktreeId || term.worktreeId)) return null
    } else if (hook.worktreeId !== term.worktreeId && (!term.rawWorktreeId || hook.worktreeId !== term.rawWorktreeId)) {
      return null
    }
  }
  if (hook.wsl && (hook.shell || !isWslTerminal(term, hook.wsl) || !guestDirectory(hook.cwd) ||
      !runtime.daemonGenerationId || hook.runtimeId !== runtime.daemonGenerationId ||
      !term.connected || !term.writable || term.orphaned || !term.ptyId || !term.tabId || !term.leafId ||
      (hook.paneKey && hook.paneKey !== term.tabId + ':' + term.leafId) ||
      runtime.terminals.filter(t => t.handle === term.handle || t.ptyId === term.ptyId).length !== 1)) return null
  if (hook.shell === 'pwsh' && (!runtime.daemonGenerationId?.startsWith('daemon-v1:') ||
      hook.runtimeId !== runtime.daemonGenerationId ||
      !hook.worktreeId || (hook.worktreeId !== term.worktreeId && (!term.rawWorktreeId || hook.worktreeId !== term.rawWorktreeId)) ||
      !term.tabId || !term.leafId || hook.paneKey !== term.tabId + ':' + term.leafId ||
      !term.connected || !term.writable || term.orphaned || term.executionHostId !== 'local')) return null
  if (term.ptyId && hook.ptyId && hook.ptyId !== term.ptyId) return null
  // A daemon generation is authoritative. Older hooks may carry only a transient runtime ID.
  if (hook.runtimeId?.startsWith('daemon-v1:') && runtime.daemonGenerationId &&
      hook.runtimeId !== runtime.daemonGenerationId) return null
  return hook
}

export function findLiveProcessForTerminal(
  term: LiveTerminalRecord,
  liveProcesses: DetectedLiveProcess[] | undefined
): DetectedLiveProcess | null {
  if (!liveProcesses || liveProcesses.length === 0) return null
  const compatible = liveProcesses.filter((p) =>
    (!p.worktreeId || p.worktreeId === term.worktreeId ||
      (term.rawWorktreeId !== undefined && p.worktreeId === term.rawWorktreeId)) &&
    (!term.ptyId || !p.ptyId || term.ptyId === p.ptyId))
  if (term.ptyId) {
    const byPty = compatible.find((p) => p.ptyId === term.ptyId)
    if (byPty) return byPty
  }
  const byHandle = compatible.find((p) => p.handle === term.handle)
  if (byHandle) return byHandle
  if (term.tabId && term.leafId) {
    const key = `${term.tabId}:${term.leafId}`
    return compatible.find((p) => p.paneKey === key) ?? null
  }
  return null
}

function mapObservedByTerminal(list: ObservedAgentSession[]): Map<string, ObservedAgentSession> {
  const map = new Map<string, ObservedAgentSession>()
  for (const item of list) {
    const existing = map.get(item.terminalId)
    if (!existing || item.updatedAt >= existing.updatedAt) {
      map.set(item.terminalId, item)
    }
  }
  return map
}

export type CaptureSnapshotInput = {
  runtime: RuntimeStateSnapshot
  config: ReviveConfig
  trigger: SnapshotTrigger
  previousSnapshot?: ReviveSnapshot | null
  hookRecords?: Map<string, PaneHookRecord>
  claimedPanesForRuntime?: Record<string, string>
  awaitingLaunch?: ReadonlyMap<string, string>
  acknowledgedPreviousKeys?: ReadonlySet<string>
  nowMs?: number
  allowSessionFileLookup?: boolean
}

/** Exclude before agent enrichment, previous-pane matching or layout serialization. */
export function captureRuntime(runtime: RuntimeStateSnapshot, roots: readonly string[], hooks?: Map<string, PaneHookRecord>) {
  if (!roots.length) return { runtime, excluded: 0, unknown: 0 }
  const check = captureFilter(roots)
  const byId = new Map(runtime.workspaces.map(w => [w.id, w]))
  const changed = new Set<string>()
  const visible = new Map<string, number>()
  let excluded = 0
  let unknown = 0
  const terminals = runtime.terminals.filter(t => {
    const ws = byId.get(t.worktreeId)
    const local = ws?.hostId === 'local' && (!t.executionHostId || t.executionHostId === 'local')
    const process = findLiveProcessForTerminal(t, runtime.liveProcesses)
    const hook = currentPaneHook(t, runtime, hooks)
    const policies = hook?.wsl && ws && ws.hostId === t.executionHostId ? [
      wslPolicy(hook.wsl, ws.path, hook.cwd, roots), wslPolicy(hook.wsl, t.worktreePath, hook.cwd, roots)
    ] : local ? [
      check(ws.path, t.worktreePath),
      // Windows has no process inspector. Only a running PowerShell record
      // tied to this boot and exact pane can supply the launch directory.
      check(ws.path, process?.cwd ?? (hook?.shell === 'pwsh' && hook.state === 'running' ? hook.cwd : undefined)),
      ...(hook?.cwd ? [check(ws.path, hook.cwd)] : [])
    ] : ['unknown']
    if (policies.every(v => v === 'allow')) {
      visible.set(t.worktreeId, (visible.get(t.worktreeId) ?? 0) + 1)
      return true
    }
    changed.add(t.worktreeId)
    if (policies.includes('exclude')) excluded++
    else unknown++
    return false
  })
  const handles = new Map(terminals.map(t => [t.handle, t.worktreeId]))
  const workspaces = runtime.workspaces.filter(w => visible.has(w.id) ||
    (w.hostId === 'local' && check(w.path, w.path) === 'allow' && !changed.has(w.id)))
    .map(w => ({ ...w, terminalCount: visible.get(w.id) ?? 0 }))
  const ids = new Set(workspaces.map(w => w.id))
  return { excluded, unknown, runtime: {
    ...runtime, workspaces, terminals,
    visualLayouts: runtime.visualLayouts.filter(layout => ids.has(layout.worktreeId) && !changed.has(layout.worktreeId)),
    observedAgents: runtime.observedAgents.filter(a => !a.cached && a.workspaceId && handles.get(a.terminalId) === a.workspaceId),
    historySessions: runtime.historySessions.filter(s => s.workspaceId && ids.has(s.workspaceId) && !changed.has(s.workspaceId))
  } }
}

export function buildSnapshotFromInputs(input: CaptureSnapshotInput): ReviveSnapshot {
  const roots = input.config.exclude_roots
  if (roots.length) {
    input = { ...input, runtime: captureRuntime(input.runtime, roots, input.hookRecords).runtime,
      previousSnapshot: input.previousSnapshot && permittedSnapshot(input.previousSnapshot, roots) }
  }
  const nowMs = input.nowMs ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const hookRecords = input.hookRecords ?? new Map<string, PaneHookRecord>()
  const observedMap = mapObservedByTerminal(input.runtime.observedAgents)
  const codexIndex: CodexSessionIndex = new Map()
  const layoutByWorktree = new Map(
    input.runtime.visualLayouts.map((entry) => [entry.worktreeId, entry.root])
  )
  const wsMetaById = new Map(input.runtime.workspaces.map((ws) => [ws.id, ws]))
  const bootId = input.runtime.daemonGenerationId ?? input.runtime.runtimeId

  const isAuto = input.trigger !== 'manual'
  const previousPanes = isAuto ? input.previousSnapshot?.workspaces.flatMap((ws) => ws.panes) ?? [] : []
  const previousByTerminal = new Map<LiveTerminalRecord, SavedPaneRecord>()
  if (previousPanes.length) {
    const probe = locationProbe(input.runtime)
    const prior = new Map(input.previousSnapshot?.workspaces.map(w => [w.worktreeId, w]))
    const mode = process.platform === 'win32' ? 'tab-leaf' : 'standard'
    for (const [pane, match] of matchTerminals(previousPanes, input.runtime.terminals, mode)) {
      const saved = prior.get(pane.worktreeId)
      const live = wsMetaById.get(pane.worktreeId)
      // Never relabel an old command with a new branch while a startup shell is idle.
      if (saved && match.terminal && (!match.terminal.executionHostId || match.terminal.executionHostId === saved.hostId) &&
          (pane.wsl ? probe(saved, pane, match.terminal).state : checkLocation(saved, live, pane, 'present')) === 'same') {
        previousByTerminal.set(match.terminal, pane)
      }
    }
  }
  const interrupted = blockedLaunches(previousPanes, input.acknowledgedPreviousKeys)

  const grouped = new Map<string, LiveTerminalRecord[]>()
  for (const term of input.runtime.terminals) {
    const list = grouped.get(term.worktreeId) ?? []
    list.push(term)
    grouped.set(term.worktreeId, list)
  }

  // Ensure empty registered workspaces with visual layouts are still preserved.
  for (const ws of input.runtime.workspaces) {
    if (!grouped.has(ws.id)) {
      grouped.set(ws.id, [])
    }
  }

  const workspaces: SavedWorkspaceRecord[] = []
  let paneCount = 0
  let commandPaneCount = 0
  let agentPaneCount = 0

  for (const [worktreeId, terminals] of grouped.entries()) {
    const meta = wsMetaById.get(worktreeId)
    const layout = layoutByWorktree.get(worktreeId) ?? null
    const layoutIndex = indexVisualLayout(layout ?? undefined)
    const panes: SavedPaneRecord[] = []

    const sortedTerminals = [...terminals].sort((a, b) => {
      const idxA = layoutIndex.get(a.handle)?.paneIndex ?? Number.MAX_SAFE_INTEGER
      const idxB = layoutIndex.get(b.handle)?.paneIndex ?? Number.MAX_SAFE_INTEGER
      return idxA - idxB || a.handle.localeCompare(b.handle)
    })

    for (let i = 0; i < sortedTerminals.length; i += 1) {
      const term = sortedTerminals[i]
      let hook = currentPaneHook(term, input.runtime, hookRecords)
      const liveProc = findLiveProcessForTerminal(term, input.runtime.liveProcesses)
      if (!isAuto && hook?.state === 'running' && liveProc?.isIdle && !liveProc.isStartup) hook = null
      if (hook?.state === 'running' && liveProc && !liveProc.isIdle && !liveProc.isStartup) {
        const foregroundAgent = agentCommand(liveProc.command, liveProc.argv, input.config.agent_launchers)
        const oldProcess = liveProc.foregroundStartedAtMs &&
          Date.parse(hook.updatedAt) + 1000 < liveProc.foregroundStartedAtMs
        if (oldProcess || foregroundAgent) {
          // Prefer an exact ID in the foreground argv to a sanitized or stale hook command.
          const sameLaunch = !oldProcess && foregroundAgent?.executable === hook.executable
          hook = sameLaunch ? { ...hook, argv: liveProc.argv, command: liveProc.command } : null
        }
      }
      const observation = observedMap.get(term.handle)
      const observed = observation && (!observation.workspaceId || observation.workspaceId === term.worktreeId)
        ? observation
        : null
      const previous = previousByTerminal.get(term)
      const layoutInfo = layoutIndex.get(term.handle)
      let cwd =
        (hook?.state === 'running' ? hook.cwd : undefined) ||
        liveProc?.cwd ||
        hook?.cwd ||
        term.worktreePath ||
        meta?.path ||
        process.cwd()

      let argv: string[] | undefined =
        hook?.state === 'running' ? hook.argv : liveProc && !liveProc.isIdle && !liveProc.isStartup ? liveProc.argv : undefined
      let command: string | undefined =
        hook?.state === 'running' ? hook.command : liveProc && !liveProc.isIdle && !liveProc.isStartup ? liveProc.command : undefined
      let executable: string | undefined =
        hook?.state === 'running' ? hook.executable : liveProc && !liveProc.isIdle && !liveProc.isStartup ? liveProc.executable : undefined

      if (!argv && command) {
        argv = splitCommandLine(command)
      }
      if (!executable && argv && argv.length > 0) {
        executable = argv[0]
      }
      const invocation = agentCommand(command, argv, input.config.agent_launchers)
      if (invocation) executable = invocation.executable

      const mergedEnvHints: Record<string, string> = {
        ...(hook?.envHints ?? {}),
        ...(liveProc?.envHints ?? {})
      }

      const isHookIdle = hook?.state === 'idle'
      const liveSession = observed && !observed.cached && observed.sessionId
      const isIdleShell = liveProc
        ? liveProc.isIdle && !liveSession
        : isHookIdle
          ? !liveSession
          : !command && !liveSession && !term.agentIdentity

      const agent = resolveCapturedAgent({
        terminalHandle: term.handle,
        worktreeId: term.worktreeId,
        cwd,
        executable,
        argv: invocation?.argv ?? argv,
        agentIdentity: term.agentIdentity,
        observed,
        hook,
        envHints: Object.keys(mergedEnvHints).length > 0 ? mergedEnvHints : undefined,
        historySessions: hook?.wsl ? [] : input.runtime.historySessions,
        launchers: input.config.agent_launchers,
        allowSessionFileLookup: !hook?.wsl && (input.allowSessionFileLookup ?? false),
        codexIndex,
        pid: liveProc?.foregroundPid,
        startedAtMs: liveProc?.foregroundStartedAtMs
      })

      let finalAgent = agent
      let retainedFromPrevious = false

      // Rule 1: Startup shell-init protection — before a pane has checked in for this daemon boot
      // (or while the shell is actively executing rc commands), autosave retains the pre-boot command.
      const claimKey = term.ptyId ?? term.handle
      const bootClaimed = Boolean(
        input.claimedPanesForRuntime?.[claimKey] || input.claimedPanesForRuntime?.[term.handle]
      )
      const hookFromCurrentBoot = hook?.runtimeId === bootId
      const awaiting = input.awaitingLaunch?.get(claimKey)
      if (
        isAuto &&
        (isIdleShell || liveProc?.isStartup) &&
        previous &&
        (previous.command || previous.agent) &&
        ((input.config.auto_restore && !bootClaimed && (!hookFromCurrentBoot || liveProc?.isStartup)) ||
          (awaiting && awaiting === launchClaim(previous)))
      ) {
        cwd = previous.cwd || cwd
        command = previous.command
        argv = previous.argv
        const oldInvocation = agentCommand(command, argv, input.config.agent_launchers)
        executable = oldInvocation?.executable ?? previous.executable
        finalAgent = previous.agent
        retainedFromPrevious = true
      } else if (
        // Rule 2: retain an exact session when the agent briefly returns to the shell.
        isAuto &&
        !finalAgent &&
        isIdleShell &&
        previous?.agent &&
        previous.cwd === cwd &&
        previous.worktreeId === term.worktreeId
      ) {
        finalAgent = previous.agent
        retainedFromPrevious = true
      }

      if (finalAgent && !executable) {
        executable = finalAgent.launcherExecutable ?? finalAgent.agent
      }

      // Never persist raw launch flags or initial prompt text for recognized agents.
      const recognizedAgentExe = isRecognizedAgentExecutable(executable, input.config.agent_launchers)
      if (finalAgent) {
        argv = undefined
        command = undefined
      } else if (recognizedAgentExe && executable) {
        argv = [executable]
        command = executable
      }

      const finalIsIdle = !finalAgent && (!command || isShellExecutable(executable))
      // A timer changes the snapshot ID even when the pane is carried over untouched.
      // Keep the user's acknowledgement with that work across handle and daemon changes.
      const wsl = retainedFromPrevious ? previous?.wsl : hook?.wsl
      const identity = interrupted.size && launchClaim({ agent: finalAgent, worktreeId: term.worktreeId, cwd, executable, command, argv, wsl })
      const autoRestoreBlocked = identity ? interrupted.has(identity)
        : !finalAgent && previous && !previous.agent && command && command === previous.command && cwd === previous.cwd &&
          (previous.autoRestoreBlocked || input.acknowledgedPreviousKeys?.has(`${previous.worktreeId}::${previous.handle}`))

      const tabId = term.tabId ?? layoutInfo?.tabId
      panes.push({
        handle: term.handle,
        ...(term.ptyId !== undefined ? { ptyId: term.ptyId } : {}),
        ...(term.incarnationId !== undefined ? { incarnationId: term.incarnationId } : {}),
        worktreeId: term.worktreeId,
        worktreePath: term.worktreePath || meta?.path || cwd,
        workspaceName: meta?.name ?? basename(term.worktreePath || cwd),
        branch: term.branch ?? meta?.branch ?? null,
        ...(tabId !== undefined ? { tabId } : {}),
        ...(layoutInfo?.tabTitle !== undefined ? { tabTitle: layoutInfo.tabTitle } : {}),
        ...(term.leafId !== undefined ? { leafId: term.leafId } : {}),
        paneIndex: layoutInfo?.paneIndex ?? i,
        ...(term.title !== undefined ? { title: term.title } : {}),
        cwd,
        isIdleShell: finalIsIdle,
        ...(wsl ? { wsl } : {}),
        ...(!finalIsIdle && executable ? { executable } : {}),
        ...(!finalIsIdle && argv ? { argv: [...argv] } : {}),
        ...(!finalIsIdle && command ? { command } : {}),
        ...(finalAgent ? { agent: { ...finalAgent } } : {}),
        capturedAt: nowIso,
        ...(autoRestoreBlocked ? { autoRestoreBlocked: true } : {}),
        ...(retainedFromPrevious ? { retainedFromPrevious: true } : {})
      })

      paneCount += 1
      if (!finalIsIdle && (command || finalAgent)) commandPaneCount += 1
      if (finalAgent) agentPaneCount += 1
    }

    const worktreePath = meta?.path ?? terminals[0]?.worktreePath ?? ''
    if (worktreePath || panes.length > 0) {
      workspaces.push({
        worktreeId,
        ...(meta?.rawId && meta.rawId !== worktreeId ? { rawWorktreeId: meta.rawId } : {}),
        worktreePath,
        name: meta?.name ?? (worktreePath ? basename(worktreePath) : worktreeId),
        projectId: meta?.projectId ?? null,
        project: meta?.project ?? null,
        branch: meta?.branch ?? terminals[0]?.branch ?? null,
        hostId: observedHost(meta?.hostId, terminals),
        kind: meta?.kind ?? 'worktree',
        layout: layout ? JSON.parse(JSON.stringify(layout)) : null,
        panes
      })
    }
  }

  return {
    schemaVersion: 1,
    id: generateSnapshotId(nowMs),
    createdAt: nowIso,
    createdAtMs: nowMs,
    runtimeId: bootId,
    trigger: input.trigger,
    workspaces,
    summary: {
      workspaceCount: workspaces.length,
      paneCount,
      commandPaneCount,
      agentPaneCount
    }
  }
}
