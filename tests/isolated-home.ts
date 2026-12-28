import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach } from 'orca/testing'

// Applies to both the worker and any real CLI subprocesses spawned by a test.
export function isolateTestHome(): void {
  let root: string
  let previous: NodeJS.ProcessEnv
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'revive-home-'))
    const overrides: NodeJS.ProcessEnv = {
      HOME: root, USERPROFILE: root, SHELL: '/bin/zsh', ZDOTDIR: root, XDG_CONFIG_HOME: join(root, '.config'), XDG_STATE_HOME: join(root, '.state'),
      APPDATA: join(root, 'AppData', 'Roaming'), LOCALAPPDATA: join(root, 'AppData', 'Local'),
      ORCA_REVIVE_PWSH_PROFILE: join(root, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
      ORCA_REVIVE_PWSH_OWNER: undefined,
      ORCA_USER_DATA_PATH: join(root, 'orca'), ORCA_REVIVE_CONFIG_DIR: join(root, 'config'),
      ORCA_REVIVE_STATE_DIR: join(root, 'state'), CODEX_HOME: join(root, '.codex'),
      CLAUDE_CONFIG_DIR: join(root, '.claude'), PI_CODING_AGENT_DIR: join(root, '.pi'),
      OPENCODE_CONFIG_DIR: undefined, MIMOCODE_CONFIG_DIR: undefined,
      ORCA_BIN: undefined, ORCA_CLI_COMMAND: undefined, ORCA_CLI_BIN_DIR: undefined,
      ORCA_TERMINAL_HANDLE: undefined, ORCA_PTY_ID: undefined, ORCA_PANE_KEY: undefined,
      ORCA_WORKTREE_ID: undefined, ORCA_WORKSPACE_ID: undefined,
      PATH: root + delimiter + dirname(process.execPath)
    }
    // Never inspect real processes during status, save, restore or timer tests.
    for (const tool of ['ps', 'lsof', 'sysctl', 'orca']) {
      const file = join(root, tool)
      const result = tool === 'orca' ? `echo '{"ok":true,"result":{"terminals":[],"visualLayouts":[]}}'` : 'exit 0'
      writeFileSync(file, `#!/bin/sh\n${result}\n`, 'utf8')
      chmodSync(file, 0o755)
    }
    previous = {}
    for (const [key, value] of Object.entries(overrides)) {
      previous[key] = process.env[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  afterEach(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
}
