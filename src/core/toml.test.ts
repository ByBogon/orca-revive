import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  ConfigValidationError,
  DEFAULT_CONFIG,
  formatConfigToml,
  loadConfigFile,
  parseConfigToml
} from './toml'

test('existing allowlists and auto restore never opt a user into CLI command replay', () => {
  const old = parseConfigToml('auto_restore = true\nallowed_programs = ["*"]\n')
  assert.equal(old.restore_commands, false)
  assert.equal(DEFAULT_CONFIG.restore_commands, false)
  assert.equal(parseConfigToml('restore_commands = true').restore_commands, true)
  assert.equal(parseConfigToml(formatConfigToml({ ...old, restore_commands: true })).restore_commands, true)
  assert.throws(() => parseConfigToml('restore_commands = "true"'), /must be a boolean/)
})

test('parses valid config with extra args and agent launchers', () => {
  const raw = `
auto_restore = true
auto_save = true
debounce_ms = 2000
retention = 5
allowed_programs = ["ssh", "claude", "claude-local", "codex"]
match_program_basename = true
resume_agents = true

[agent_extra_args]
claude = ["--model", "sonnet"]
codex = ["--sandbox", "workspace-write", "--full-auto"]

[[agent_launchers]]
agent = "claude"
executable = "claude-local"
match_env = { CLAUDE_CONFIG_DIR = "/opt/profiles/claude-local" }
`
  const cfg = parseConfigToml(raw)
  assert.equal(cfg.auto_restore, true)
  assert.equal(cfg.auto_save, true)
  assert.equal(cfg.debounce_ms, 2000)
  assert.equal(cfg.retention, 5)
  assert.deepEqual(cfg.allowed_programs, ['ssh', 'claude', 'claude-local', 'codex'])
  assert.equal(cfg.match_program_basename, true)
  assert.deepEqual(cfg.agent_extra_args.claude, ['--model', 'sonnet'])
  assert.deepEqual(cfg.agent_extra_args.codex, ['--sandbox', 'workspace-write', '--full-auto'])
  assert.equal(cfg.agent_launchers.length, 1)
  assert.equal(cfg.agent_launchers[0].executable, 'claude-local')

  // Round-trip format -> parse
  const roundTripped = parseConfigToml(formatConfigToml(cfg))
  assert.deepEqual(roundTripped, cfg)
})

test('accepts reviewed extra args for newly supported agents', () => {
  const cfg = parseConfigToml(`
[agent_extra_args]
droid = ["--model", "sonnet"]
kiro = ["-m", "auto"]
qwen-code = ["--model", "qwen3-coder"]
hermes = ["--model", "default"]
`)
  assert.deepEqual(cfg.agent_extra_args.droid, ['--model', 'sonnet'])
  assert.deepEqual(cfg.agent_extra_args.kiro, ['-m', 'auto'])
  assert.deepEqual(cfg.agent_extra_args['qwen-code'], ['--model', 'qwen3-coder'])
  assert.deepEqual(cfg.agent_extra_args.hermes, ['--model', 'default'])
})

const isConfigErr = (err: unknown): boolean => err instanceof ConfigValidationError

test('rejects unknown keys and invalid types', () => {
  assert.throws(() => parseConfigToml('unknown_option = true'), isConfigErr)
  assert.throws(() => parseConfigToml('retention = 0'), isConfigErr)
  assert.throws(() => parseConfigToml('auto_save = "yes"'), isConfigErr)
})

test('rejects forbidden session selectors and unknown extra args', () => {
  assert.throws(
    () => parseConfigToml('[agent_extra_args]\nclaude = ["--resume", "abc"]\n'),
    isConfigErr
  )
  assert.throws(
    () => parseConfigToml('[agent_extra_args]\ncodex = ["--prompt", "hi"]\n'),
    isConfigErr
  )
  assert.throws(
    () => parseConfigToml('[agent_extra_args]\nclaude = ["--model"]\n'),
    isConfigErr
  )
  assert.throws(
    () => parseConfigToml('[agent_extra_args]\nclaude = ["--not-a-flag"]\n'),
    isConfigErr
  )
})

test('rejects non-absolute or duplicate agent launcher rules', () => {
  assert.throws(
    () =>
      parseConfigToml(`
[[agent_launchers]]
agent = "claude"
executable = "claude-local"
match_env = { CLAUDE_CONFIG_DIR = "~/.claude-local" }
`),
    isConfigErr
  )
  assert.throws(
    () =>
      parseConfigToml(`
[[agent_launchers]]
agent = "claude"
executable = "claude-a"
match_env = { CLAUDE_CONFIG_DIR = "/opt/a" }

[[agent_launchers]]
agent = "claude"
executable = "claude-b"
match_env = { CLAUDE_CONFIG_DIR = "/opt/a" }
`),
    isConfigErr
  )
})

test('refuses symlinked config.toml while returning defaults when missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-revive-toml-'))
  try {
    const missing = loadConfigFile(join(dir, 'config.toml'))
    assert.equal(missing.exists, false)
    assert.deepEqual(missing.config, DEFAULT_CONFIG)

    const target = join(dir, 'real.toml')
    const link = join(dir, 'config.toml')
    writeFileSync(target, 'auto_save = true\n', 'utf8')
    symlinkSync(target, link)
    assert.throws(() => loadConfigFile(link), isConfigErr)
    rmSync(target)
    assert.throws(() => loadConfigFile(link), isConfigErr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agent recovery modes are explicit, round-trip and default to fallback', () => {
  assert.equal(parseConfigToml('resume_agents = true').agent_restore_mode, 'fallback')
  for (const mode of ['orca', 'manual', 'fallback']) {
    const config = parseConfigToml('agent_restore_mode = "' + mode + '"')
    assert.equal(config.agent_restore_mode, mode)
    assert.deepEqual(parseConfigToml(formatConfigToml(config)), config)
  }
  for (const value of ['"auto"', 'true', '"manual only"']) {
    assert.throws(() => parseConfigToml('agent_restore_mode = ' + value), /agent_restore_mode/)
  }
})

test('exclude_roots only accepts absolute paths and round-trips user configuration', () => {
  const roots = [join(tmpdir(), '한글 폴더'), join(tmpdir(), 'other')]
  assert.deepEqual(parseConfigToml(formatConfigToml({ ...DEFAULT_CONFIG, exclude_roots: roots })).exclude_roots, roots)
  assert.deepEqual(parseConfigToml('').exclude_roots, [])
})
