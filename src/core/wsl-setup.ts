import { resolveOrcaUserDataDir, windowsNode, type RevivePaths } from './paths'
import { guestDirectory, validDistro, wslScope } from './wsl'
import { checksum, guestHome, planWslHook, profileRevision, runGuest, runWsl, wslCli, wslProfile } from './wsl-hooks'
import { lastWslOutcome, type WslOutcome } from './wsl-outcome'
import type { WslContext } from './types'

type Shell = WslContext['shell']
type Distro = { name: string; running: boolean; isDefault: boolean }
export type WslInspect = { distro?: string; start?: boolean }
export type WslChange = { distro: string; shell: Shell; action: 'install' | 'uninstall'; revision: string }
export type WslProfileStatus = {
  shell: Shell
  available: boolean
  state: 'installed' | 'missing' | 'update' | 'blocked'
  rcPath: string
  revision: string
  last?: WslOutcome
}
export type WslSetup = {
  distros: Distro[]
  distro?: string
  connection: 'unavailable' | 'empty' | 'stopped' | 'unreachable' | 'ready' | 'interop' | 'missing_node' | 'old_node' | 'no_stty'
  message: string
  loginShell?: Shell
  uid?: string
  shells: WslProfileStatus[]
}

const shells: Shell[] = ['bash', 'zsh', 'fish']
const messages = {
  ready: 'Connected to Windows Node.js through WSL2.',
  interop: 'Windows interop is unavailable. Enable it in WSL and restart the distribution.',
  missing_node: 'Install Windows Node.js 22.15+ and restart Orca so it can find node.exe.',
  old_node: 'Update Windows Node.js to version 22.15 or newer and restart Orca.',
  no_stty: 'Install stty in this distribution to protect pending keyboard input.'
}
const changed = 'The WSL profile or distribution changed. Refresh Setup and review the target again.'

function lines(output: string) {
  return output.replaceAll('\0', '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
}

// Verbose headers and state names are localized. Join the numeric version
// against the complete quiet list, then determine liveness by exact name.
export function parseWslList(quiet: string, verbose: string, running: string): Distro[] {
  const names = lines(quiet).sort((a, b) => b.length - a.length)
  const active = new Set(lines(running).map(s => s.toLowerCase()))
  const unique = new Map<string, Distro | null>()
  for (const row of lines(verbose)) {
    const label = row.replace(/^\*\s*/, '')
    const name = names.find(n => label.startsWith(n) && /\s/.test(label[n.length] ?? ''))
    if (!name || !validDistro(name) || !/\S\s+2$/.test(label.slice(name.length))) continue
    const key = name.toLowerCase()
    unique.set(key, unique.has(key) ? null : { name, running: active.has(key), isDefault: row.startsWith('*') })
  }
  return [...unique.values()].filter((d): d is Distro => d !== null)
}

export async function listWslDistros(): Promise<Distro[]> {
  const quiet = await runWsl(['--list', '--quiet'], undefined, 5000)
  if (!lines(quiet).length) return []
  const [verbose, running] = await Promise.all([
    runWsl(['--list', '--verbose'], undefined, 5000),
    runWsl(['--list', '--running', '--quiet'], undefined, 5000)
  ])
  return parseWslList(quiet, verbose, running)
}

export function selectWslGuest(distros: Distro[], input: WslInspect) {
  if (!input || (input.start !== undefined && typeof input.start !== 'boolean') ||
      (input.start && !input.distro) || (input.distro !== undefined && !validDistro(input.distro))) throw new Error(changed)
  const selected = input.distro !== undefined ? distros.find(d => d.name === input.distro)
    : distros.find(d => d.running && d.isDefault) ?? distros.find(d => d.running) ?? distros.find(d => d.isDefault) ?? distros[0]
  if (!selected) throw new Error(changed)
  return { name: selected.name, probe: selected.running || input.start === true }
}

export function assertWslChange(input: unknown, profile?: WslProfileStatus): void {
  const request = input as WslChange
  if (!request || !profile || !validDistro(request.distro) || !shells.includes(request.shell) ||
      Object.keys(request).some(k => !['distro','shell','action','revision'].includes(k)) ||
      request.shell !== profile.shell || typeof request.revision !== 'string' ||
      !/^[a-f0-9]{64}$/.test(request.revision) || request.revision !== profile.revision) throw new Error(changed)
  if (request.action === 'install' && profile.available && ['missing','update'].includes(profile.state)) return
  if (request.action === 'uninstall' && ['installed','update'].includes(profile.state)) return
  throw new Error(changed)
}

export function parseGuestReport(paths: RevivePaths, distro: string, data: string): Omit<WslSetup, 'distros'> {
  const [name, uid, login, state, node, helper, ...rows] = data.split('\0')
  if (name !== distro || !validDistro(name) || !/^\d{1,10}$/.test(uid) || !Object.hasOwn(messages, state) ||
      !guestDirectory(helper) || (state === 'ready' && !guestDirectory(node)) ||
      rows.length !== 22 || rows.pop() !== '') throw new Error(changed)
  const connection = state as keyof typeof messages
  const profiles: WslProfileStatus[] = []
  for (const shell of shells) {
    const [key, found, rcPath, flag, hash, installId, blockHash] = rows.splice(0, 7)
    if (key !== shell || !['0','1'].includes(found) || !['managed','missing','blocked'].includes(flag)) throw new Error(changed)
    const available = found === '1'
    if (!available && flag === 'missing') continue
    if (flag === 'blocked' || !guestDirectory(rcPath) || !/^[a-f0-9]{64}$/.test(hash)) {
      profiles.push({ shell, available, rcPath: guestDirectory(rcPath) ? rcPath : '', state: 'blocked', revision: '' })
      continue
    }
    const revision = profileRevision(name, uid, shell, rcPath, hash)
    if (flag === 'missing') {
      profiles.push({ shell, available, rcPath, state: 'missing', revision })
      continue
    }
    if (!/^[a-f0-9]{32}$/.test(installId) || !/^[a-f0-9]{64}$/.test(blockHash)) throw new Error(changed)
    const expected = wslProfile({ shell, distro, uid, helper, node, cli: wslCli, paths, userData: resolveOrcaUserDataDir() },
      '# orca-revive-wsl-v1 ' + installId)
    const current = connection !== 'ready' || checksum(expected + '\n') === blockHash
    const last = lastWslOutcome(paths, wslScope({ distro, uid, shell, installId, boot: '' }))
    profiles.push({ shell, available, rcPath, state: current ? 'installed' : 'update', revision, ...(last ? { last } : {}) })
  }
  return { distro, uid, connection, message: messages[connection], shells: profiles,
    ...(shells.includes(login as Shell) ? { loginShell: login as Shell } : {}) }
}

export async function inspectWsl(paths: RevivePaths, input: WslInspect = {}): Promise<WslSetup> {
  let distros: Distro[]
  try { distros = await listWslDistros() } catch {
    return { distros: [], connection: 'unavailable', shells: [], message: 'WSL is unavailable. Check wsl.exe --status in Windows.' }
  }
  if (!distros.length) return { distros, connection: 'empty', shells: [], message: 'No supported WSL2 distribution found. Check wsl.exe --list --verbose.' }
  const { name: distro, probe } = selectWslGuest(distros, input)
  if (!probe) return { distros, distro, connection: 'stopped', shells: [], message: 'Stopped. Start this distribution to inspect its shells.' }
  try {
    const data = await runGuest(distro, ['--inspect', '-', guestHome(), windowsNode() ?? '-'])
    const report = parseGuestReport(paths, distro, data)
    return { ...report, distros: distros.map(d => d.name === distro ? { ...d, running: true } : d) }
  } catch {
    return { distros, distro, connection: 'unreachable', shells: [],
      message: 'Cannot reach this guest. Check /bin/bash, the Windows drive mount and the default Linux user.' }
  }
}

// Reconstruct the target from the current inventory. The panel can select an
// existing profile and an operation but can never supply file contents or paths.
export async function changeWslHook(paths: RevivePaths, input: WslChange): Promise<WslSetup> {
  if (!input || !validDistro(input.distro) || !shells.includes(input.shell)) throw new Error(changed)
  const target = { distro: input.distro }
  const before = await inspectWsl(paths, target)
  assertWslChange(input, before.shells.find(p => p.shell === input.shell))
  const node = windowsNode()
  if (input.action === 'install' && (!node || before.connection !== 'ready')) throw new Error(before.message)
  const plan = await planWslHook(paths, input.distro, input.shell, input.action, node ?? '-')
  if (plan.revision !== input.revision) throw new Error(changed)
  await plan.apply()
  const after = await inspectWsl(paths, target)
  const profile = after.shells.find(p => p.shell === input.shell)
  if (input.action === 'install' ? profile?.state !== 'installed' :
      !after.uid || (profile && profile.state !== 'missing')) throw new Error('Could not verify the WSL hook change. Refresh Setup.')
  return after
}
