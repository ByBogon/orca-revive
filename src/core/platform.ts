import type { PlatformSupport, SupportedShell } from './types'

export function supportedShell(shell?: string): SupportedShell | undefined {
  const name = shell?.split(/[\\/]/).pop()
  if (name && /^pwsh(?:\.exe)?$/i.test(name)) return 'pwsh'
  return name === 'bash' || name === 'zsh' || name === 'fish' ? name : undefined
}

export function platformSupport(
  platform: string, shell: string | undefined, host: 'local' | 'remote' | 'unknown'
): PlatformSupport {
  const inspectProcesses = host === 'local' && (platform === 'linux' || platform === 'darwin')
  const kind = supportedShell(shell)
  const supported = inspectProcesses && Boolean(kind && kind !== 'pwsh')
  if (host === 'local' && platform === 'win32' && kind === 'pwsh') {
    return {
      offlineSnapshots: true, inspectProcesses: false, installHook: true, sendShellCommand: false,
      powerShellStartup: true,
      reason: 'Windows recovery uses PowerShell 7 or an installed WSL2 guest hook at the first prompt. Requires Windows Node.js 22.15+ and Orca. CMD and WSL1 are unsupported.'
    }
  }
  const reason = host !== 'local' ? 'Remote or unknown host. Only local workspaces can receive shell commands.'
    : platform === 'win32' ? 'Windows automatic recovery requires the local PowerShell 7 startup hook.'
    : !inspectProcesses ? 'Live recovery is unavailable on this platform.'
    : !supported ? 'Unknown shell. Select Zsh, Bash or Fish explicitly to install hooks.'
    : 'Local process inspection and shell recovery supported.'
  return { offlineSnapshots: true, inspectProcesses, installHook: supported, sendShellCommand: supported, reason }
}

export function localSupport(env: NodeJS.ProcessEnv = process.env) {
  // A Windows desktop process need not inherit SHELL. Setup targets pwsh explicitly.
  return platformSupport(process.platform, process.platform === 'win32' ? 'pwsh' : env.SHELL, 'local')
}

export function destinationSupport(...ids: (string | null | undefined)[]) {
  return platformSupport(process.platform, process.env.SHELL,
    ids.some(id => id && id !== 'local') ? 'remote' : 'local')
}

export function installationShells(shells: SupportedShell[] | undefined, env: NodeJS.ProcessEnv): SupportedShell[] {
  const selected = shells?.length ? shells : [process.platform === 'win32' ? 'pwsh' : supportedShell(env.SHELL)]
  for (const shell of selected) {
    const support = platformSupport(process.platform, shell, 'local')
    if (!shell || !support.installHook || shell !== supportedShell(shell)) throw new Error(support.reason)
  }
  return selected as SupportedShell[]
}
