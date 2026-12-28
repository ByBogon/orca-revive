import type { PlatformSupport, SupportedShell } from './types'

export function supportedShell(shell?: string): SupportedShell | undefined {
  const name = shell?.split(/[\\/]/).pop()
  return name === 'bash' || name === 'zsh' || name === 'fish' ? name : undefined
}

export function platformSupport(
  platform: string, shell: string | undefined, host: 'local' | 'remote' | 'unknown'
): PlatformSupport {
  const inspectProcesses = host === 'local' && (platform === 'linux' || platform === 'darwin')
  const supported = inspectProcesses && Boolean(supportedShell(shell))
  const reason = host !== 'local' ? 'Remote or unknown host. Only local workspaces can receive shell commands.'
    : platform === 'win32' ? 'Windows supports offline snapshots. Automatic shell recovery and hook installation are unavailable.'
    : !inspectProcesses ? 'Live recovery is unavailable on this platform.'
    : !supported ? 'Unknown shell. Select Zsh, Bash or Fish explicitly to install hooks.'
    : 'Local process inspection and shell recovery supported.'
  return { offlineSnapshots: true, inspectProcesses, installHook: supported, sendShellCommand: supported, reason }
}

export function localSupport(env: NodeJS.ProcessEnv = process.env) {
  return platformSupport(process.platform, env.SHELL, 'local')
}

export function destinationSupport(...ids: (string | null | undefined)[]) {
  return platformSupport(process.platform, process.env.SHELL,
    ids.some(id => id && id !== 'local') ? 'remote' : 'local')
}

export function installationShells(shells: SupportedShell[] | undefined, env: NodeJS.ProcessEnv): SupportedShell[] {
  const selected = shells?.length ? shells : [supportedShell(env.SHELL)]
  for (const shell of selected) {
    const support = platformSupport(process.platform, shell, 'local')
    if (!shell || !support.installHook || shell !== supportedShell(shell)) throw new Error(support.reason)
  }
  return selected as SupportedShell[]
}
