import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasControlCharacters, shellQuote } from './agents'
import { resolveOrcaUserDataDir, type RevivePaths } from './paths'
import type { WslContext } from './types'
import { guestDirectory, validDistro } from './wsl'

const START = '# >>> orca-revive-wsl >>>'
const END = '# <<< orca-revive-wsl <<<'
const ID = /^# orca-revive-wsl-v1 ([a-f0-9]{32})$/m

export function editWslProfile(source: string, block: string | null): string {
  if (/[\0\r\ufffd]/.test(source)) throw new Error('WSL profiles must be UTF-8 with Linux line endings.')
  if (block && source.includes('# >>> orca-revive >>>')) {
    throw new Error('A Linux Revive hook is already installed in this shell. Remove it before enabling Windows recovery.')
  }
  const at = source.indexOf(START)
  const end = source.indexOf(END)
  if (at === -1 && end === -1) {
    if (source.includes('# orca-revive-wsl-')) throw new Error('Review the incomplete Revive WSL block first.')
    return block ? source + (source ? '\n' : '') + block + '\n' : source
  }
  const marker = '# orca-revive-wsl-'
  if (at < 0 || end <= at || at !== source.lastIndexOf(START) || end !== source.lastIndexOf(END) ||
      source.indexOf(marker) !== source.lastIndexOf(marker) || !source.startsWith(START + '\n' + marker, at) ||
      !ID.test(source.slice(at, end)) || (at && source[at - 1] !== '\n') || source[end - 1] !== '\n' ||
      !/^(?:\n|$)/.test(source.slice(end + END.length))) throw new Error('Review the existing Revive WSL markers first.')
  const before = source.slice(0, at)
  const after = source.slice(end + END.length)
  if (block) return before + block + after
  const prefix = before.replace(/\n$/, '')
  const suffix = after.replace(/^\n/, '')
  // A file that originally lacked a final newline may now contain additional
  // settings after the managed block. Never join them onto the previous line.
  return prefix + (prefix && suffix && !prefix.endsWith('\n') ? '\n' : '') + suffix
}

type Profile = Pick<WslContext, 'distro' | 'shell' | 'uid'> & {
  helper: string; node: string; cli: string; paths: RevivePaths; userData: string
}

export function wslProfile(p: Profile, source: string): string {
  const id = ID.exec(source)?.[1] ?? randomBytes(16).toString('hex')
  const parts = [p.helper, p.shell, id, p.distro, p.uid, p.node, p.cli, p.paths.configDir, p.paths.stateDir, p.userData]
  if (parts.some(hasControlCharacters)) throw new Error('Invalid WSL bridge path.')
  const quoted = parts.map(value => shellQuote(p.shell === 'fish' ? value.replaceAll('\\', '\\\\') : value))
  const args = quoted.join(' ')
  const run = '/bin/bash --noprofile --norc ' + args
  const heading = START + '\n# orca-revive-wsl-v1 ' + id + '\n'
  if (p.shell === 'fish') return heading + `if status is-interactive; and test -n "$ORCA_TERMINAL_HANDLE"; and test "$ORCA_REVIVE_WSL_OWNER" != "$ORCA_TERMINAL_HANDLE"; and test -r ${quoted[0]}
  set -gx ORCA_REVIVE_WSL_OWNER "$ORCA_TERMINAL_HANDLE"
  function __revive_wsl --no-scope-shadowing
    ${run} $argv
  end
  function __revive_wsl_prompt --on-event fish_prompt
    functions -e __revive_wsl_prompt
    __revive_wsl prompt
  end
  function __revive_wsl_start --on-event fish_preexec
    printf '%s\\0' "$argv[1]" | __revive_wsl start >/dev/null 2>&1
  end
  function __revive_wsl_end --on-event fish_postexec
    __revive_wsl end $status >/dev/null 2>&1
  end
end
${END}`
  const common = heading + `if [[ $- == *i* && -n "\${ORCA_TERMINAL_HANDLE-}" && "\${ORCA_REVIVE_WSL_OWNER-}" != "$ORCA_TERMINAL_HANDLE" && -r ${quoted[0]} ]]; then
  export ORCA_REVIVE_WSL_OWNER="$ORCA_TERMINAL_HANDLE"
  __revive_wsl() { ${run} "$@"; }
  __revive_wsl_start() {
    __revive_wsl_running=1
    printf '%s\\0' "$1" | __revive_wsl start >/dev/null 2>&1 || :
  }
  __revive_wsl_prompt() {
    local code=$?
    if [[ -z "\${__revive_wsl_seen-}" ]]; then
      __revive_wsl_seen=1
      __revive_wsl prompt || :
    elif [[ -n "\${__revive_wsl_running-}" ]]; then
      unset __revive_wsl_running
      __revive_wsl end "$code" >/dev/null 2>&1 || :
    fi
    return "$code"
  }
`
  if (p.shell === 'zsh') return common + `  autoload -Uz add-zsh-hook
  add-zsh-hook precmd __revive_wsl_prompt
  add-zsh-hook preexec __revive_wsl_start
fi
${END}`
  // Avoid replacing another tool's DEBUG trap. Compare with the whole input
  // line to reject a single fragment of a pipeline, chain or redirection.
  return common + `  if declare -p preexec_functions >/dev/null 2>&1; then
    preexec_functions+=(__revive_wsl_start)
    precmd_functions+=(__revive_wsl_prompt)
  else
    __revive_wsl_debug() {
      [[ -n "\${__revive_wsl_armed-}" && $1 != __revive_wsl_* ]] || return 0
      unset __revive_wsl_armed
      local HISTTIMEFORMAT= entry
      entry=$(builtin history 1)
      [[ $entry =~ ^[[:space:]]*[0-9]+[[:space:]][[:space:]](.*)$ && \${BASH_REMATCH[1]} == "$1" ]] || return 0
      __revive_wsl_start "$1"
    }
    __revive_wsl_arm() { __revive_wsl_armed=1; }
    if [[ -z $(trap -p DEBUG) ]]; then trap '__revive_wsl_debug "$BASH_COMMAND"' DEBUG; fi
    PROMPT_COMMAND=(__revive_wsl_prompt "\${PROMPT_COMMAND[@]}" __revive_wsl_arm)
  fi
fi
${END}`
}

export function checksum(source: string) {
  return createHash('sha256').update(source).digest('hex')
}

export const wslCli = fileURLToPath(new URL('../../bin/orca-revive.mjs', import.meta.url))

export function runWsl(args: string[], input?: string, timeout = 15000): Promise<string> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw new Error('Run --wsl from Windows Node.js.')
  const exe = join(process.env.SystemRoot, 'System32', 'wsl.exe')
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, {
      windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024,
      env: { ...process.env, WSL_UTF8: '1' }
    }, (error, stdout) => {
      if (!error) resolve(stdout)
      else reject(new Error(args[0] === '--list' ? 'Cannot list WSL distributions. Check wsl.exe --status.'
        : 'Cannot verify the WSL2 guest. Check Bash, the Windows drive mount, interop and profile permissions.'))
    })
    child.stdin?.on('error', () => reject(new Error('WSL closed the profile input before the change was written.')))
    child.stdin?.end(input)
  })
}

export function guestHome() {
  const home = process.env.ORCA_REVIVE_WSL_HOME
  if (home && !guestDirectory(home)) throw new Error('Invalid redirected WSL home.')
  return home || '-'
}

export function runGuest(distro: string, args: string[], input?: string) {
  if (!validDistro(distro)) throw new Error('Specify one WSL2 distribution name.')
  const helper = fileURLToPath(new URL('../../bin/orca-revive-wsl.bash', import.meta.url))
  const start = 'exec /bin/bash --noprofile --norc "$(wslpath -u "$1")" "${@:2}"'
  return runWsl(['--distribution', distro, '--cd', '/', '--exec', '/bin/bash', '--noprofile', '--norc',
    '-c', start, 'revive', helper, ...args], input, 30000)
}

export function profileRevision(distro: string, uid: string, shell: string, path: string, hash: string) {
  return checksum(JSON.stringify([distro, uid, shell, path, hash]))
}

export async function planWslHook(
  paths: RevivePaths, distro: string, shell: string, action: 'install' | 'uninstall', nodeExe = process.execPath
) {
  if (process.platform !== 'win32') throw new Error('Run --wsl from Windows Node.js.')
  if (shell !== 'bash' && shell !== 'zsh' && shell !== 'fish') throw new Error('Select --shell bash, zsh or fish for WSL2.')
  if (action !== 'install' && action !== 'uninstall') throw new Error('Unknown WSL profile action.')
  const home = guestHome()
  const [name, uid, rcPath, node, script, source, ...extra] =
    (await runGuest(distro, ['--probe', shell, home, nodeExe, action])).split('\0')
  if (extra.length || source === undefined || !validDistro(name) || name.toLowerCase() !== distro.toLowerCase() ||
      !/^\d{1,10}$/.test(uid) || ![rcPath, script].every(guestDirectory) ||
      (action === 'install' && !guestDirectory(node))) throw new Error('Could not verify the WSL2 profile.')
  const block = action === 'install' ? wslProfile({ shell, distro: name, uid, helper: script, node, cli: wslCli, paths,
    userData: resolveOrcaUserDataDir() }, source) : null
  const next = editWslProfile(source, block)
  const change = { shell, distro: name, rcPath, action: source === next ? 'unchanged' :
    action === 'uninstall' ? 'remove' : source.includes(START) ? 'update' : 'install' }
  const hash = checksum(source)
  return { change, revision: profileRevision(name, uid, shell, rcPath, hash), async apply() {
    if (next !== source) await runGuest(distro, ['--update', shell, home, uid, rcPath, hash, checksum(next)], next)
  } }
}
