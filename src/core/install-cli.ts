import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { installHooks } from './hooks'
import { resolvePaths } from './paths'
import { DEFAULT_CONFIG, formatConfigToml } from './toml'
import type { SupportedShell } from './types'

export type InstallCliAndHooksResult = {
  binPath: string
  binAction: 'linked' | 'unchanged' | 'conflict'
  configPath: string
  configCreated: boolean
  hooks: Array<{
    shell: SupportedShell
    rcPath: string
    action: 'install' | 'update' | 'unchanged'
    block: string
  }>
}

function detectDefaultShells(env: NodeJS.ProcessEnv): SupportedShell[] {
  const shell = env.SHELL ?? ''
  if (shell.endsWith('/zsh')) return ['zsh']
  if (shell.endsWith('/fish')) return ['fish']
  return ['bash']
}

export function installCliAndHooks(options: {
  repoRoot: string
  shells?: SupportedShell[]
  binDir?: string
  configDir?: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
  dryRun?: boolean
}): InstallCliAndHooksResult {
  const env = options.env ?? process.env
  const home = options.homeDir ?? env.HOME ?? homedir()
  const binDir = options.binDir ?? join(home, '.local', 'bin')
  const binPath = join(binDir, 'orca-revive')
  const targetScript = resolve(options.repoRoot, 'bin', 'orca-revive.mjs')
  const paths = resolvePaths({
    configDir: options.configDir,
    env,
    homeDir: home
  })

  let binAction: InstallCliAndHooksResult['binAction'] = 'linked'
  let binExists = false
  let existingIsSymlink = false
  try {
    const stat = lstatSync(binPath)
    binExists = true
    existingIsSymlink = stat.isSymbolicLink()
  } catch {
    binExists = false
  }

  if (binExists) {
    if (existingIsSymlink) {
      const currentTarget = readlinkSync(binPath)
      if (resolve(currentTarget) === targetScript) {
        binAction = 'unchanged'
      } else if (!existsSync(binPath)) {
        // Broken symlink pointing elsewhere — replace safely unless dryRun.
        if (!options.dryRun) {
          unlinkSync(binPath)
          symlinkSync(targetScript, binPath)
        }
        binAction = 'linked'
      } else {
        binAction = 'conflict'
      }
    } else {
      binAction = 'conflict'
    }
  } else {
    if (!options.dryRun) {
      mkdirSync(binDir, { recursive: true })
      symlinkSync(targetScript, binPath)
    }
    binAction = 'linked'
  }

  let configCreated = false
  try {
    lstatSync(paths.configFile)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    configCreated = true
    if (!options.dryRun) {
      mkdirSync(paths.configDir, { recursive: true, mode: 0o700 })
      const starter = [
        '# Uncomment a setting to override Orca Settings. Omitted keys use the CLI defaults in hooks.',
        '# See config.example.toml for [agent_extra_args] and [[agent_launchers]].',
        '',
        formatConfigToml(DEFAULT_CONFIG).trimEnd().replace(/^/gm, '# '),
        ''
      ].join('\n')
      writeFileSync(paths.configFile, starter, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    }
  }

  const shells = options.shells && options.shells.length > 0 ? options.shells : detectDefaultShells(env)
  const hooks = installHooks({
    shells,
    binPath,
    env,
    homeDir: home,
    dryRun: options.dryRun
  })

  return {
    binPath,
    binAction,
    configPath: paths.configFile,
    configCreated,
    hooks
  }
}
