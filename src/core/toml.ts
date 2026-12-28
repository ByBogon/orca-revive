import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { AgentLauncherRule, ReviveConfig } from './types'

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigValidationError'
  }
}

export const DEFAULT_CONFIG: ReviveConfig = {
  auto_restore: false,
  restore_commands: false,
  auto_save: false,
  debounce_ms: 5000,
  settle_ms: 2500,
  timeout_ms: 5000,
  retention: 10,
  interval_seconds: 900,
  allowed_programs: [],
  exclude_roots: [],
  match_program_basename: false,
  resume_agents: true,
  agent_restore_mode: 'fallback',
  agent_extra_args: {},
  agent_launchers: []
}

const KNOWN_TOP_KEYS = new Set([
  'auto_restore',
  'restore_commands',
  'auto_save',
  'debounce_ms',
  'settle_ms',
  'timeout_ms',
  'retention',
  'interval_seconds',
  'allowed_programs',
  'exclude_roots',
  'match_program_basename',
  'resume_agents',
  'agent_restore_mode'
])

const KNOWN_LAUNCHER_KEYS = new Set(['agent', 'executable', 'match_env'])

export const FORBIDDEN_EXTRA_ARGS = new Set([
  '-r',
  '--resume',
  '-c',
  '--continue',
  '--session',
  '--session-id',
  '--fork-session',
  '-p',
  '--prompt',
  '--print',
  '-i',
  '--interactive',
  'resume'
])

export const ALLOWED_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  claude: new Set(['--model', '--effort', '--permission-mode', '--settings', '--max-turns']),
  codex: new Set(['--model', '-m', '--sandbox', '--ask-for-approval', '-a', '--profile', '-p', '-c', '--config']),
  gemini: new Set(['--model', '-m', '--approval-mode']),
  omp: new Set(['--model', '-m', '--thinking', '--mode', '--advisor']),
  pi: new Set(['--model', '--thinking', '--provider']),
  opencode: new Set(['--model', '-m', '--agent']),
  opencode2: new Set(['--model', '-m', '--agent']),
  copilot: new Set(['--model', '--reasoning-effort']),
  cursor: new Set(['--model']),
  'cursor-agent': new Set(['--model']),
  antigravity: new Set(['--model']),
  droid: new Set(['--model', '-m']),
  kiro: new Set(['--model', '-m']),
  'qwen-code': new Set(['--model', '-m']),
  kimi: new Set(['--model', '-m']),
  codebuddy: new Set(['--model', '-m']),
  qoder: new Set(['--model', '-m']),
  'qoder-cn': new Set(['--model', '-m']),
  'mimo-code': new Set(['--model', '-m']),
  hermes: new Set(['--model', '-m'])
}

export const ALLOWED_BOOLEAN_FLAGS: Record<string, ReadonlySet<string>> = {
  claude: new Set(['--dangerously-skip-permissions', '--verbose']),
  codex: new Set(['--full-auto', '--search']),
  gemini: new Set(['--yolo', '--sandbox']),
  omp: new Set([]),
  pi: new Set([]),
  opencode: new Set([]),
  opencode2: new Set(['--standalone']),
  copilot: new Set([]),
  cursor: new Set([]),
  'cursor-agent': new Set([]),
  antigravity: new Set([]),
  droid: new Set([]),
  kiro: new Set([]),
  'qwen-code': new Set([]),
  kimi: new Set([]),
  codebuddy: new Set([]),
  qoder: new Set([]),
  'qoder-cn': new Set([]),
  'mimo-code': new Set([]),
  hermes: new Set([])
}

function stripInlineComment(line: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (inDouble) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') {
      inDouble = true
    } else if (ch === "'") {
      inSingle = true
    } else if (ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let escaped = false
  let depth = 0

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (inDouble) {
      current += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inDouble = false
      }
      continue
    }
    if (inSingle) {
      current += ch
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') {
      inDouble = true
      current += ch
    } else if (ch === "'") {
      inSingle = true
      current += ch
    } else if (ch === '[' || ch === '{') {
      depth += 1
      current += ch
    } else if (ch === ']' || ch === '}') {
      depth -= 1
      if (depth < 0) throw new ConfigValidationError(`Unbalanced closing bracket in: ${input}`)
      current += ch
    } else if (ch === delimiter && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }

  if (inSingle || inDouble || depth !== 0) {
    throw new ConfigValidationError(`Unterminated string or bracket in: ${input}`)
  }
  parts.push(current)
  return parts
}

function parseBasicString(raw: string): string {
  const inner = raw.slice(1, -1)
  let out = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    i += 1
    if (i >= inner.length) throw new ConfigValidationError(`Invalid trailing escape in string: ${raw}`)
    const esc = inner[i]
    if (esc === '"') out += '"'
    else if (esc === '\\') out += '\\'
    else if (esc === 'n') out += '\n'
    else if (esc === 'r') out += '\r'
    else if (esc === 't') out += '\t'
    else throw new ConfigValidationError(`Unsupported escape sequence \\${esc} in string: ${raw}`)
  }
  return out
}

function parseKey(raw: string): string {
  const key = raw.trim()
  if (!key) throw new ConfigValidationError('Empty TOML key')
  if (key.startsWith('"') && key.endsWith('"') && key.length >= 2) {
    return parseBasicString(key)
  }
  if (key.startsWith("'") && key.endsWith("'") && key.length >= 2) {
    return key.slice(1, -1)
  }
  if (!/^[A-Za-z0-9_-]+$/.test(key)) {
    throw new ConfigValidationError(`Invalid TOML key: ${key}`)
  }
  return key
}

function parseValue(raw: string): unknown {
  const v = raw.trim()
  if (!v) throw new ConfigValidationError('Missing TOML value')
  if (v === 'true') return true
  if (v === 'false') return false
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    return parseBasicString(v)
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
    return v.slice(1, -1)
  }
  if (/^-?[0-9_]+$/.test(v)) {
    const num = Number(v.replaceAll('_', ''))
    if (!Number.isSafeInteger(num)) {
      throw new ConfigValidationError(`Integer out of safe range: ${v}`)
    }
    return num
  }
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim()
    if (!inner) return []
    const items = splitTopLevel(inner, ',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
    return items.map((item) => parseValue(item))
  }
  if (v.startsWith('{') && v.endsWith('}')) {
    const inner = v.slice(1, -1).trim()
    if (!inner) return {}
    const obj: Record<string, unknown> = Object.create(null)
    const pairs = splitTopLevel(inner, ',')
      .map((pair) => pair.trim())
      .filter((pair) => pair.length > 0)
    for (const pair of pairs) {
      const eqParts = splitTopLevel(pair, '=')
      if (eqParts.length !== 2) {
        throw new ConfigValidationError(`Invalid inline table entry: ${pair}`)
      }
      const k = parseKey(eqParts[0])
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        throw new ConfigValidationError(`Forbidden key name: ${k}`)
      }
      obj[k] = parseValue(eqParts[1])
    }
    return { ...obj }
  }
  throw new ConfigValidationError(`Unsupported TOML value: ${v}`)
}

function assertStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
    throw new ConfigValidationError(`${label} must be an array of strings`)
  }
  return value.map((s) => s)
}

function assertNonNegativeInt(value: unknown, label: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new ConfigValidationError(`${label} must be an integer >= ${min}`)
  }
  return value
}

export function validateExtraArgs(agent: string, args: string[]): void {
  const valueFlags = ALLOWED_VALUE_FLAGS[agent]
  const boolFlags = ALLOWED_BOOLEAN_FLAGS[agent]
  if (!valueFlags || !boolFlags) {
    throw new ConfigValidationError(`agent_extra_args: unsupported agent "${agent}"`)
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (FORBIDDEN_EXTRA_ARGS.has(flagName)) {
      throw new ConfigValidationError(`agent_extra_args.${agent}: forbidden session/prompt flag "${flagName}"`)
    }
    if (boolFlags.has(arg)) {
      continue
    }
    if (valueFlags.has(flagName)) {
      if (arg.includes('=')) {
        const val = arg.slice(arg.indexOf('=') + 1)
        if (!val) {
          throw new ConfigValidationError(`agent_extra_args.${agent}: missing value for "${flagName}"`)
        }
      } else {
        const next = args[i + 1]
        if (next === undefined || next.length === 0 || next.startsWith('-')) {
          throw new ConfigValidationError(`agent_extra_args.${agent}: missing value for "${flagName}"`)
        }
        i += 1
      }
      continue
    }
    throw new ConfigValidationError(`agent_extra_args.${agent}: unknown or unreviewed flag "${arg}"`)
  }
}

function validateLauncherRule(raw: Record<string, unknown>, index: number): AgentLauncherRule {
  for (const key of Object.keys(raw)) {
    if (!KNOWN_LAUNCHER_KEYS.has(key)) {
      throw new ConfigValidationError(`agent_launchers[${index}]: unknown key "${key}"`)
    }
  }
  const agent = raw.agent
  const executable = raw.executable
  const matchEnvRaw = raw.match_env
  if (typeof agent !== 'string' || !agent.trim()) {
    throw new ConfigValidationError(`agent_launchers[${index}].agent must be a non-empty string`)
  }
  if (typeof executable !== 'string' || !executable.trim()) {
    throw new ConfigValidationError(`agent_launchers[${index}].executable must be a non-empty string`)
  }
  if (!matchEnvRaw || typeof matchEnvRaw !== 'object' || Array.isArray(matchEnvRaw)) {
    throw new ConfigValidationError(`agent_launchers[${index}].match_env must be a non-empty inline table`)
  }
  const entries = Object.entries(matchEnvRaw as Record<string, unknown>)
  if (entries.length === 0) {
    throw new ConfigValidationError(`agent_launchers[${index}].match_env cannot be empty`)
  }
  const match_env: Record<string, string> = {}
  for (const [k, v] of entries) {
    if (typeof v !== 'string' || !v.trim()) {
      throw new ConfigValidationError(`agent_launchers[${index}].match_env.${k} must be a non-empty string`)
    }
    if (v.startsWith('~') || v.includes('$HOME') || v.includes('${HOME}')) {
      throw new ConfigValidationError(
        `agent_launchers[${index}].match_env.${k} must use an absolute path without ~ or $HOME`
      )
    }
    if (/(DIR|HOME|PATH|FILE)$/i.test(k) && !isAbsolute(v)) {
      throw new ConfigValidationError(
        `agent_launchers[${index}].match_env.${k} must be an absolute path`
      )
    }
    match_env[k] = v
  }
  return { agent: agent.trim(), executable: executable.trim(), match_env }
}

function launcherSignature(rule: AgentLauncherRule): string {
  const keys = Object.keys(rule.match_env).sort()
  return `${rule.agent}::${keys.map((k) => `${k}=${rule.match_env[k]}`).join('&')}`
}

export function parseConfigToml(source: string): ReviveConfig {
  return parseConfigDocument(source).config
}

function parseConfigDocument(source: string) {
  const config: ReviveConfig = {
    ...DEFAULT_CONFIG,
    allowed_programs: [],
    exclude_roots: [],
    agent_extra_args: {},
    agent_launchers: []
  }

  let section: 'root' | 'agent_extra_args' | 'agent_launchers' = 'root'
  let currentLauncher: Record<string, unknown> | null = null
  const rawLaunchers: Record<string, unknown>[] = []
  const seenRootKeys = new Set<string>()
  const seenExtraArgsKeys = new Set<string>()

  const lines = source.split(/\r?\n/)
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const cleaned = stripInlineComment(lines[lineIdx]).trim()
    if (!cleaned) continue

    if (cleaned.startsWith('[[') && cleaned.endsWith(']]')) {
      const name = cleaned.slice(2, -2).trim()
      if (name !== 'agent_launchers') {
        throw new ConfigValidationError(`Line ${lineIdx + 1}: unknown table array "[[${name}]]"`)
      }
      section = 'agent_launchers'
      currentLauncher = Object.create(null) as Record<string, unknown>
      rawLaunchers.push(currentLauncher)
      continue
    }

    if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
      const name = cleaned.slice(1, -1).trim()
      if (name !== 'agent_extra_args') {
        throw new ConfigValidationError(`Line ${lineIdx + 1}: unknown table "[${name}]"`)
      }
      section = 'agent_extra_args'
      currentLauncher = null
      continue
    }

    const eqParts = splitTopLevel(cleaned, '=')
    if (eqParts.length !== 2) {
      throw new ConfigValidationError(`Line ${lineIdx + 1}: invalid assignment "${cleaned}"`)
    }
    const key = parseKey(eqParts[0])
    const value = parseValue(eqParts[1])

    if (section === 'root') {
      if (!KNOWN_TOP_KEYS.has(key)) {
        throw new ConfigValidationError(`Line ${lineIdx + 1}: unknown key "${key}"`)
      }
      if (seenRootKeys.has(key)) {
        throw new ConfigValidationError(`Line ${lineIdx + 1}: duplicate key "${key}"`)
      }
      seenRootKeys.add(key)
      if (key === 'auto_restore' || key === 'restore_commands' || key === 'auto_save' ||
          key === 'match_program_basename' || key === 'resume_agents') {
        if (typeof value !== 'boolean') {
          throw new ConfigValidationError(`Line ${lineIdx + 1}: "${key}" must be a boolean`)
        }
        config[key] = value
      } else if (key === 'agent_restore_mode') {
        if (value !== 'orca' && value !== 'fallback' && value !== 'manual') {
          throw new ConfigValidationError(`Line ${lineIdx + 1}: "${key}" must be "orca", "fallback" or "manual"`)
        }
        config.agent_restore_mode = value
      } else if (key === 'exclude_roots') {
        const roots = assertStringArray(value, key)
        if (roots.some(root => !root.trim() || !isAbsolute(root) || /[\x00-\x1f\x7f]/.test(root))) {
          throw new ConfigValidationError('exclude_roots must contain absolute directory paths')
        }
        config.exclude_roots = [...new Set(roots)]
      } else if (key === 'allowed_programs') {
        config.allowed_programs = assertStringArray(value, key)
      } else if (key === 'retention') {
        config.retention = assertNonNegativeInt(value, key, 1)
      } else if (key === 'interval_seconds') {
        config.interval_seconds = assertNonNegativeInt(value, key, 1)
      } else if (key === 'debounce_ms' || key === 'settle_ms' || key === 'timeout_ms') {
        config[key] = assertNonNegativeInt(value, key, 0)
      }
    } else if (section === 'agent_extra_args') {
      if (seenExtraArgsKeys.has(key)) {
        throw new ConfigValidationError(`Line ${lineIdx + 1}: duplicate agent_extra_args key "${key}"`)
      }
      seenExtraArgsKeys.add(key)
      const args = assertStringArray(value, `agent_extra_args.${key}`)
      validateExtraArgs(key, args)
      config.agent_extra_args[key] = args
    } else if (section === 'agent_launchers' && currentLauncher) {
      if (Object.hasOwn(currentLauncher, key)) {
        throw new ConfigValidationError(`Line ${lineIdx + 1}: duplicate agent_launchers key "${key}"`)
      }
      currentLauncher[key] = value
    }
  }

  const seenSigs = new Set<string>()
  for (let i = 0; i < rawLaunchers.length; i += 1) {
    const rule = validateLauncherRule(rawLaunchers[i], i)
    const sig = launcherSignature(rule)
    if (seenSigs.has(sig)) {
      throw new ConfigValidationError(`agent_launchers[${i}]: duplicate match_env selector for "${rule.agent}"`)
    }
    seenSigs.add(sig)
    config.agent_launchers.push(rule)
  }

  return { config, fileKeys: [...seenRootKeys] }
}

export function loadConfigFile(configFile: string): {
  config: ReviveConfig
  exists: boolean
  fileKeys: string[]
} {
  let stat
  try {
    stat = lstatSync(configFile)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...parseConfigDocument(''), exists: false }
    throw err
  }
  if (stat.isSymbolicLink()) {
    throw new ConfigValidationError(
      `Refusing symlinked config file: ${configFile} (symlink the parent directory instead)`
    )
  }
  if (!stat.isFile()) {
    throw new ConfigValidationError(`Config path is not a regular file: ${configFile}`)
  }
  const content = readFileSync(configFile, 'utf8')
  return {
    ...parseConfigDocument(content),
    exists: true
  }
}

// Read-only inspection should stay available without echoing rejected TOML values.
export function inspectConfigFile(configFile: string): ReturnType<typeof loadConfigFile> & { error?: string } {
  try {
    return loadConfigFile(configFile)
  } catch {
    return {
      config: DEFAULT_CONFIG, fileKeys: [], exists: true,
      error: 'config.toml is invalid or unreadable. Check file access, syntax and allowed keys.'
    }
  }
}

function escapeTomlString(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')}"`
}

export function formatConfigToml(config: ReviveConfig): string {
  const lines: string[] = [
    `auto_restore = ${config.auto_restore}`,
    `restore_commands = ${config.restore_commands}`,
    `auto_save = ${config.auto_save}`,
    `debounce_ms = ${config.debounce_ms}`,
    `settle_ms = ${config.settle_ms}`,
    `timeout_ms = ${config.timeout_ms}`,
    `retention = ${config.retention}`,
    `interval_seconds = ${config.interval_seconds}`,
    `exclude_roots = [${config.exclude_roots.map(escapeTomlString).join(', ')}]`,
    `allowed_programs = [${config.allowed_programs.map(escapeTomlString).join(', ')}]`,
    `match_program_basename = ${config.match_program_basename}`,
    `resume_agents = ${config.resume_agents}`,
    `agent_restore_mode = ${escapeTomlString(config.agent_restore_mode)}`
  ]

  const extraAgents = Object.keys(config.agent_extra_args).sort()
  if (extraAgents.length > 0) {
    lines.push('', '[agent_extra_args]')
    for (const agent of extraAgents) {
      lines.push(`${agent} = [${config.agent_extra_args[agent].map(escapeTomlString).join(', ')}]`)
    }
  }

  for (const rule of config.agent_launchers) {
    const envPairs = Object.entries(rule.match_env)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k} = ${escapeTomlString(v)}`)
      .join(', ')
    lines.push(
      '',
      '[[agent_launchers]]',
      `agent = ${escapeTomlString(rule.agent)}`,
      `executable = ${escapeTomlString(rule.executable)}`,
      `match_env = { ${envPairs} }`
    )
  }

  return `${lines.join('\n')}\n`
}
