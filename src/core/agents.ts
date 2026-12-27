import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type {
  AgentLauncherRule,
  CapturedAgentInfo,
  ObservedAgentSession,
  PaneHookRecord,
  ReviveConfig
} from './types'

const CANONICAL_AGENT_NAMES = new Set([
  'claude',
  'codex',
  'gemini',
  'omp',
  'pi',
  'opencode',
  'opencode2',
  'copilot',
  'cursor',
  'cursor-agent',
  'antigravity',
  'droid',
  'kiro',
  'qwen-code',
  'kimi',
  'codebuddy',
  'qoder',
  'qoder-cn',
  'mimo-code',
  'hermes'
])

const ORCA_RESUME_AGENTS = new Set([
  'claude',
  'codebuddy',
  'codex',
  'qoder',
  'qoder-cn',
  'qwen-code',
  'gemini',
  'antigravity',
  'opencode',
  'opencode2',
  'pi',
  'mimo-code',
  'droid',
  'grok',
  'devin',
  'omp',
  'prime-agent',
  'copilot',
  'cursor',
  'kimi',
  'muse',
  'zcode',
  'dsh',
  'jcode',
  'kiro',
  'hermes'
])

const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{6,128}$/

export function hasControlCharacters(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value
  }
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function splitCommandLine(command: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  let hasToken = false

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      hasToken = true
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      hasToken = true
      continue
    }
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) args.push(current)
  return args
}

export function normalizeAgentName(raw: string | null | undefined): string | null {
  if (!raw) return null
  const base = basename(raw.trim()).toLowerCase()
  if (base === 'claude-code') return 'claude'
  if (base === 'qwen') return 'qwen-code'
  if (base === 'agy') return 'antigravity'
  if (base === 'cursor-agent') return 'cursor-agent'
  if (base === 'gh' || base === 'github-copilot') return null
  if (CANONICAL_AGENT_NAMES.has(base)) return base
  return null
}

export function isRecognizedAgentExecutable(
  executable: string | undefined,
  launchers: AgentLauncherRule[] = []
): boolean {
  if (!executable || !executable.trim()) return false
  if (normalizeAgentName(executable) !== null) return true
  const trimmed = executable.trim()
  const targetBase = basename(trimmed).toLowerCase()
  return launchers.some(
    (rule) => rule.executable === trimmed || basename(rule.executable).toLowerCase() === targetBase
  )
}

export function isValidSessionId(id: string | null | undefined): id is string {
  if (!id) return false
  const trimmed = id.trim()
  return SESSION_ID_PATTERN.test(trimmed)
}

export function extractAgentSessionFromArgv(argv: string[]): { agent: string; sessionId: string } | null {
  if (argv.length === 0) return null
  let exeIndex = 0
  let first = basename(argv[0]).toLowerCase()
  if ((first === 'node' || first === 'bun' || first === 'npx' || first === 'env') && argv.length > 1) {
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i]
      if (token.startsWith('-') || token.includes('=')) continue
      const candidate = normalizeAgentName(token)
      if (candidate) {
        exeIndex = i
        first = candidate
        break
      }
    }
  }

  const agent = normalizeAgentName(first)
  if (!agent) return null

  const rest = argv.slice(exeIndex + 1)

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (token === 'resume' && isValidSessionId(rest[i + 1])) {
      return { agent, sessionId: rest[i + 1] }
    }
    if (
      token === '--resume' ||
      token === '-r' ||
      token === '--session' ||
      token === '--session-id' ||
      token === '--chat-id' ||
      token === '--conversation' ||
      token === '--restore'
    ) {
      if (isValidSessionId(rest[i + 1])) {
        return { agent, sessionId: rest[i + 1] }
      }
    }
    for (const prefix of [
      '--resume=',
      '--session=',
      '--session-id=',
      '--chat-id=',
      '--conversation=',
      '--restore='
    ]) {
      if (token.startsWith(prefix)) {
        const val = token.slice(prefix.length)
        if (isValidSessionId(val)) {
          return { agent, sessionId: val }
        }
      }
    }
  }
  return null
}

export function matchAgentLauncher(
  agent: string,
  envHints: Record<string, string> | undefined,
  launchers: AgentLauncherRule[]
): AgentLauncherRule | null {
  if (!envHints || launchers.length === 0) return null
  const matches: AgentLauncherRule[] = []
  for (const rule of launchers) {
    if (rule.agent !== agent) continue
    const entries = Object.entries(rule.match_env)
    if (entries.length === 0) continue
    const allMatch = entries.every(([k, expected]) => envHints[k] === expected)
    if (allMatch) matches.push(rule)
  }
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous agent_launchers rules for "${agent}": matched ${matches.map((m) => m.executable).join(', ')}`
    )
  }
  return matches[0] ?? null
}

export function isProgramAllowed(
  executable: string | undefined,
  config: ReviveConfig
): boolean {
  if (!executable || !executable.trim()) return false
  const allow = config.allowed_programs
  if (allow.length === 0) return false
  if (allow.includes('*')) return true
  if (allow.includes(executable)) return true
  if (config.match_program_basename) {
    const targetBase = basename(executable).toLowerCase()
    return allow.some((entry) => basename(entry).toLowerCase() === targetBase)
  }
  return false
}

export function isAgentAllowed(
  info: CapturedAgentInfo,
  config: ReviveConfig
): boolean {
  if (!config.resume_agents) return false
  if (config.allowed_programs.includes('*')) return true
  const exe = info.launcherExecutable ?? info.agent
  if (isProgramAllowed(exe, config)) return true
  if (info.launcherExecutable) {
    // Custom launcher rules explicitly require the wrapper executable to be allowlisted.
    return false
  }
  if (info.agent === 'cursor' && isProgramAllowed('cursor-agent', config)) return true
  if (info.agent === 'cursor-agent' && isProgramAllowed('cursor', config)) return true
  if (info.agent === 'antigravity' && isProgramAllowed('agy', config)) return true
  return false
}

export function canUseOrcaAgentResume(agent: string): boolean {
  const mapped = agent === 'cursor-agent' ? 'cursor' : agent
  return ORCA_RESUME_AGENTS.has(mapped)
}

export function orcaResumeAgentId(agent: string): string {
  return agent === 'cursor-agent' ? 'cursor' : agent
}

function resolveInstalledExecutable(candidates: string[], envPath?: string): string | null {
  const pathEnv = envPath ?? process.env.PATH ?? ''
  const sep = process.platform === 'win32' ? ';' : ':'
  const dirs = pathEnv.split(sep).filter(Boolean)
  for (const name of candidates) {
    for (const dir of dirs) {
      try {
        accessSync(join(dir, name), constants.X_OK)
        return name
      } catch {
        // Continue scanning PATH entries.
      }
    }
  }
  return null
}

export function buildAgentResumeCommand(
  info: CapturedAgentInfo,
  config: ReviveConfig,
  options: { envPath?: string } = {}
): string {
  const exe =
    info.launcherExecutable ??
    (info.agent === 'antigravity'
      ? (resolveInstalledExecutable(['antigravity', 'agy'], options.envPath) ?? 'antigravity')
      : info.agent)
  const extra = config.agent_extra_args[info.agent] ?? []
  const args: string[] = []

  if (info.agent === 'codex') {
    args.push(exe, 'resume', info.sessionId, ...extra)
  } else if (info.agent === 'omp' || info.agent === 'pi') {
    args.push(exe, `--resume=${info.sessionId}`, ...extra)
  } else if (info.agent === 'opencode' || info.agent === 'opencode2') {
    args.push(exe, '--session', info.sessionId, ...extra)
  } else {
    args.push(exe, '--resume', info.sessionId, ...extra)
  }

  const cmd = args.map(shellQuote).join(' ')
  if (info.profileDir && info.profileExplicit && info.agent === 'claude' && !info.launcherExecutable) {
    return `CLAUDE_CONFIG_DIR=${shellQuote(info.profileDir)} ${cmd}`
  }
  return cmd
}

const CODEX_OPEN_SESSION_RE =
  /\/sessions\/.*\/rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
const OMP_PI_OPEN_SESSION_RE = /\/sessions\/(?:[^/]+\/)*([^/]+)\.jsonl$/
const CLAUDE_OPEN_SESSION_RE = /\/projects\/[^/]+\/([^/]+)\.jsonl$/
const TIMESTAMP_SESSION_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+Z_/

export function extractSessionIdFromOpenFiles(agent: string, openFiles: string[]): string | null {
  const ids = new Set<string>()
  for (const rawFile of openFiles) {
    const file = rawFile.replaceAll('\\', '/')
    if (agent === 'codex') {
      const m = CODEX_OPEN_SESSION_RE.exec(file)
      if (m && isValidSessionId(m[1])) ids.add(m[1])
    } else if (agent === 'omp' || agent === 'pi') {
      const m = OMP_PI_OPEN_SESSION_RE.exec(file)
      if (m) {
        const id = m[1].replace(TIMESTAMP_SESSION_PREFIX_RE, '')
        if (isValidSessionId(id)) ids.add(id)
      }
    } else if (agent === 'claude') {
      const m = CLAUDE_OPEN_SESSION_RE.exec(file)
      if (m && isValidSessionId(m[1])) ids.add(m[1])
    }
  }
  return ids.size === 1 ? ([...ids][0] ?? null) : null
}

export function readOpenFilesForPid(pid: number): string[] {
  if (!Number.isInteger(pid) || pid <= 0) return []
  if (process.platform === 'linux') {
    const fdDir = `/proc/${pid}/fd`
    if (!existsSync(fdDir)) return []
    const files: string[] = []
    try {
      for (const entry of readdirSync(fdDir)) {
        try {
          const target = readlinkSync(join(fdDir, entry))
          if (target.startsWith('/')) files.push(target)
        } catch {
          // Descriptor closed while scanning.
        }
      }
    } catch {
      return []
    }
    return files
  }

  let output = ''
  try {
    output = execFileSync('lsof', ['-Fn', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 2 * 1024 * 1024
    })
  } catch (err) {
    const stdout = (err as { stdout?: unknown })?.stdout
    if (typeof stdout === 'string') {
      output = stdout
    } else {
      return []
    }
  }
  const files: string[] = []
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('n/')) {
      files.push(line.slice(1))
    }
  }
  return files
}

function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

export function findUniqueSessionFromFiles(
  agent: string,
  cwd: string,
  options: {
    homeDir?: string
    claudeConfigDir?: string
    codexHome?: string
    piCodingAgentDir?: string
    pid?: number
    startedAtMs?: number
    windowMs?: number
    readOpenFiles?: (pid: number) => string[]
  } = {}
): { sessionId: string; profileDir?: string; profileExplicit?: boolean } | null {
  const home = options.homeDir ?? process.env.HOME ?? homedir()
  const windowMs = options.windowMs ?? 60_000
  const getOpenFiles = (): string[] =>
    options.pid ? (options.readOpenFiles ?? readOpenFilesForPid)(options.pid) : []

  if (agent === 'claude') {
    const profileExplicit = Boolean(options.claudeConfigDir)
    const configDir = options.claudeConfigDir ?? join(home, '.claude')

    // First check ~/.claude/sessions/<pid>.json if available.
    if (options.pid) {
      const pidRecord = join(configDir, 'sessions', `${options.pid}.json`)
      if (existsSync(pidRecord)) {
        try {
          const parsed = JSON.parse(readFileSync(pidRecord, 'utf8')) as { sessionId?: string; cwd?: string }
          if (isValidSessionId(parsed.sessionId) && (!parsed.cwd || parsed.cwd === cwd)) {
            return { sessionId: parsed.sessionId, profileDir: configDir, profileExplicit }
          }
        } catch {
          // Fall through to open-FD and strict unique transcript checks.
        }
      }
      const fdSession = extractSessionIdFromOpenFiles('claude', getOpenFiles())
      if (fdSession) {
        return { sessionId: fdSession, profileDir: configDir, profileExplicit }
      }
    }

    // Strict project-dir match: return only if exactly one transcript matches the start window.
    if (!options.startedAtMs) return null
    const projectDir = join(configDir, 'projects', encodeClaudeProjectDir(cwd))
    if (!existsSync(projectDir)) return null
    let files: string[]
    try {
      files = readdirSync(projectDir).filter((f) => f.endsWith('.jsonl'))
    } catch {
      return null
    }
    const candidates: string[] = []
    for (const file of files) {
      try {
        const st = statSync(join(projectDir, file))
        const refMs = st.birthtimeMs || st.mtimeMs
        if (Math.abs(refMs - options.startedAtMs) <= windowMs) {
          const id = file.slice(0, -'.jsonl'.length)
          if (isValidSessionId(id)) candidates.push(id)
        }
      } catch {
        // Skip unreadable file.
      }
    }
    if (candidates.length === 1) {
      return { sessionId: candidates[0], profileDir: configDir, profileExplicit }
    }
    return null
  }

  if (agent === 'omp' || agent === 'pi') {
    const baseDir = options.piCodingAgentDir ?? join(home, agent === 'pi' ? '.pi' : '.omp', 'agent')
    const profileExplicit = Boolean(options.piCodingAgentDir)
    if (options.pid) {
      const fdSession = extractSessionIdFromOpenFiles(agent, getOpenFiles())
      if (fdSession) {
        return { sessionId: fdSession, profileDir: baseDir, profileExplicit }
      }
    }
    if (!options.startedAtMs) return null
    const sessionsDir = join(baseDir, 'sessions')
    if (!existsSync(sessionsDir)) return null
    const matched: string[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 4 || matched.length > 1) return
      let entries: string[]
      try {
        entries = readdirSync(dir)
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry)
        try {
          const st = statSync(full)
          if (st.isDirectory()) {
            walk(full, depth + 1)
          } else if (entry.endsWith('.json') || entry.endsWith('.jsonl')) {
            const refMs = st.birthtimeMs || st.mtimeMs
            if (Math.abs(refMs - options.startedAtMs!) > windowMs) continue
            const id = entry.replace(/\.(jsonl|json)$/, '').replace(TIMESTAMP_SESSION_PREFIX_RE, '')
            if (isValidSessionId(id)) {
              matched.push(id)
            }
          }
        } catch {
          // Skip unreadable file.
        }
      }
    }
    walk(sessionsDir, 0)
    if (matched.length === 1) {
      return {
        sessionId: matched[0],
        profileDir: baseDir,
        profileExplicit
      }
    }
    return null
  }

  if (agent === 'codex') {
    const codexHome = options.codexHome ?? join(home, '.codex')
    const profileExplicit = Boolean(options.codexHome)
    if (options.pid) {
      const fdSession = extractSessionIdFromOpenFiles('codex', getOpenFiles())
      if (fdSession) {
        return { sessionId: fdSession, profileDir: codexHome, profileExplicit }
      }
    }
    // Only match when a session file explicitly matches the exact cwd and start window uniquely.
    const startedAtMs = options.startedAtMs
    if (!startedAtMs) return null
    const sessionsRoot = join(codexHome, 'sessions')
    if (!existsSync(sessionsRoot)) return null
    const matched: string[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 4 || matched.length > 1) return
      let entries: string[]
      try {
        entries = readdirSync(dir)
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry)
        try {
          const st = statSync(full)
          if (st.isDirectory()) {
            walk(full, depth + 1)
          } else if (entry.startsWith('rollout-') && entry.endsWith('.jsonl')) {
            const firstLine = readFileSync(full, 'utf8').split('\n', 1)[0]
            if (!firstLine) continue
            const meta = JSON.parse(firstLine) as {
              timestamp?: string
              payload?: { id?: string; timestamp?: string; cwd?: string }
            }
            const rawTs = meta.payload?.timestamp ?? meta.timestamp
            const parsedTs = rawTs ? Date.parse(rawTs) : NaN
            const refMs = Number.isFinite(parsedTs) ? parsedTs : (st.birthtimeMs || st.mtimeMs)
            if (Math.abs(refMs - startedAtMs) > windowMs) continue
            if (meta.payload?.cwd === cwd && isValidSessionId(meta.payload.id)) {
              matched.push(meta.payload.id)
            }
          }
        } catch {
          // Skip unreadable file.
        }
      }
    }
    walk(sessionsRoot, 0)
    if (matched.length === 1) {
      return { sessionId: matched[0], profileDir: codexHome, profileExplicit }
    }
    return null
  }

  return null
}

export function resolveCapturedAgent(params: {
  terminalHandle: string
  worktreeId: string
  cwd: string
  executable?: string
  argv?: string[]
  agentIdentity?: string | null
  observed?: ObservedAgentSession | null
  hook?: PaneHookRecord | null
  envHints?: Record<string, string>
  historySessions?: Array<{
    sessionId: string
    agent: string
    title: string
    workspaceId: string | null
    branch: string | null
    updatedAt: number
    running: boolean
  }>
  launchers: AgentLauncherRule[]
  allowSessionFileLookup?: boolean
  pid?: number
  startedAtMs?: number
  readOpenFiles?: (pid: number) => string[]
}): CapturedAgentInfo | undefined {
  const envHints = params.envHints ?? params.hook?.envHints
  const argvHit = params.argv ? extractAgentSessionFromArgv(params.argv) : null
  const identityAgent = normalizeAgentName(params.agentIdentity)
  const exeAgent = normalizeAgentName(params.executable)
  const hookAgent = normalizeAgentName(params.hook?.agent)
  const obsAgent = normalizeAgentName(params.observed?.agent)

  const agent = obsAgent ?? argvHit?.agent ?? hookAgent ?? identityAgent ?? exeAgent
  if (!agent) return undefined

  let sessionId: string | undefined
  let source: CapturedAgentInfo['source'] | undefined
  let profileDir: string | undefined
  let profileExplicit: boolean | undefined
  let title: string | undefined = params.observed?.title ?? undefined

  if (isValidSessionId(params.observed?.sessionId)) {
    sessionId = params.observed.sessionId
    source = 'orca-live'
  } else if (argvHit && isValidSessionId(argvHit.sessionId)) {
    sessionId = argvHit.sessionId
    source = 'argv'
  } else if (isValidSessionId(params.hook?.sessionId)) {
    sessionId = params.hook.sessionId
    source = 'hook'
  } else if (params.historySessions && params.historySessions.length > 0) {
    const runningMatches = params.historySessions.filter(
      (s) =>
        s.running &&
        s.workspaceId === params.worktreeId &&
        normalizeAgentName(s.agent) === agent &&
        isValidSessionId(s.sessionId)
    )
    if (runningMatches.length === 1) {
      sessionId = runningMatches[0].sessionId
      source = 'orca-history'
      title = title ?? runningMatches[0].title
    }
  }

  if ((!sessionId || !source) && params.allowSessionFileLookup) {
    const fileMatch = findUniqueSessionFromFiles(agent, params.cwd, {
      claudeConfigDir: envHints?.CLAUDE_CONFIG_DIR,
      codexHome: envHints?.CODEX_HOME,
      piCodingAgentDir: envHints?.PI_CODING_AGENT_DIR,
      pid: params.pid,
      startedAtMs: params.startedAtMs,
      readOpenFiles: params.readOpenFiles
    })
    if (fileMatch) {
      sessionId = fileMatch.sessionId
      source = 'session-file'
      profileDir = fileMatch.profileDir
      profileExplicit = fileMatch.profileExplicit
    }
  }

  if (!sessionId || !source) return undefined

  const launcher = matchAgentLauncher(agent, envHints, params.launchers)
  if (launcher) {
    profileExplicit = true
    profileDir = envHints?.CLAUDE_CONFIG_DIR ?? envHints?.CODEX_HOME ?? envHints?.PI_CODING_AGENT_DIR ?? profileDir
  }

  return {
    agent,
    sessionId,
    source,
    ...(launcher ? { launcherExecutable: launcher.executable } : {}),
    ...(profileDir ? { profileDir } : {}),
    ...(profileExplicit !== undefined ? { profileExplicit } : {}),
    ...(title ? { title } : {})
  }
}
