# Security

## Reporting a vulnerability

Please report security issues privately rather than in a public issue or pull request. Open a GitHub issue titled `Security: private channel request` asking [@ByBogon](https://github.com/ByBogon) for a private reporting channel without including vulnerability details, transcripts, tokens, or real local paths.

## What Revive can do

Revive runs as a `trusted-worker` Orca plugin (a Node.js process on the Orca host running with your user account's access). It makes **zero network requests**, collects **no telemetry or analytics**, and does **not** request `terminal:read` (so it never reads terminal scrollback or conversation transcripts through Orca).

### Local files read

- `~/.config/orca-revive/config.toml` (refused if `config.toml` itself is a symlink; a symlinked parent directory is allowed).
- `~/.local/state/orca-revive/` (snapshots, recovery journal, named spaces, migration ledger, hook state, observed session metadata).
- `<orca-user-data>/daemon/pty-host-v2.pid` (only `pid` and `startedAtMs`, to compute daemon boot generation identity).
- Whitelisted non-secret process environment hints (`ORCA_TERMINAL_HANDLE`, `ORCA_PANE_KEY`, `ORCA_PTY_ID`, `ORCA_WORKTREE_ID`, `ORCA_WORKSPACE_ID`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG_DIR`, `MIMOCODE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`).
- Strict local session metadata fallback (read-only open-FD `.jsonl` path inspection via `lsof -Fn` / `/proc/<pid>/fd` and PID/directory checks under `~/.claude`, `~/.codex`, `~/.omp/agent/sessions`, or `~/.pi/agent/sessions` only when live metadata is absent).

Codex fallback looks at the first JSONL metadata line of regular `rollout-*.jsonl` files. It reads in 4 KiB chunks up to 256 KiB per file. Bytes after the first newline are never decoded. The temporary index keeps only directories, timestamps, and session IDs for one capture. Symbolic links inside the sessions tree, oversized headers and ambiguous matches are skipped.

### Local files written

- `~/.local/state/orca-revive/` (POSIX modes `0700` for directories and `0600` for files, inherited user-directory permissions on Windows). State files use a temporary file, `fsync` and `rename`.
- Only when you explicitly run `orca-revive install` or click **Install CLI & hook**:
  - `~/.local/bin/orca-revive` symlink (never overwrites an unrelated file).
  - Starter `~/.config/orca-revive/config.toml` (only if missing; defaults have `auto_save = false`, `auto_restore = false`, `restore_commands = false`, `allowed_programs = []`).
  - Managed `# >>> orca-revive >>>` ... `# <<< orca-revive <<<` block in your chosen shell rc file (`~/.zshrc`, `~/.bashrc`, or `~/.config/fish/config.fish`).
- On Windows, **Install PowerShell 7 hook** or `install --shell pwsh` targets the current user's PowerShell 7 console profile. The block calls the local Revive CLI through `node.exe`. Setup can create a commented starter config. No symlink, machine-wide profile or execution policy change is required. Removal uses `uninstall --shell pwsh`.

### Declared Orca capabilities

| Capability | Why |
| --- | --- |
| `workspace:read` | List projects, workspaces, branches, and terminals to build snapshots and restore/clone plans. |
| `workspace:write` | Focus a live terminal when you activate a row in the Restore decisions table. |
| `workspace:create` | Create a new Git worktree when opening a Named Space or cloning into a new worktree. |
| `agent:read` | Observe `agent.status.changed` events and read live agent metadata for exact session IDs. |
| `agent:launch` | Resume saved AI agent conversations through Orca's native `agent.resume` host API. |
| `terminal:send` | Send allowlisted relaunch commands to idle panes and open missing terminals/tabs. |
| `history:read` | Match running agent sessions uniquely from Orca Agent Session History metadata (titles/IDs only, never transcripts). |
| `notifications:show` | Show desktop notifications after palette actions (`Save Snapshot Now`, `Relaunch Idle Panes`, `Install CLI & Shell Hook`). |
| `storage:own` | Persist observed `terminalId -> sessionId` mappings across worker restarts and run sandboxed check fixtures. |
| `settings:own` | Read and persist the plugin's own Settings values (`autoSave`, `autoRestore`, `allowedPrograms`, etc.). |

## Safety defaults and limitations

- Local diagnostics read configuration, executable availability, shell markers, access permissions and saved state. They never invoke Orca or install hooks. Diagnostic messages omit file contents. Snapshot comparisons name workspaces, pane handles and changed fields without printing raw commands, profile paths or session IDs.
- Pinned snapshots stay on disk outside the retention limit and may include ordinary commands in plain text. Unpinning permits deletion or automatic pruning on a later save. Boot claims for programs and sessions, unresolved launch keys and per-pane copy decisions use digests. These digests provide no encryption.
- An explicit `false` or empty array in the file overrides Orca Settings. Invalid configuration or unreadable latest or journal data prevents automatic execution. Status may show an older valid snapshot for inspection with a warning.
- Automatic saving, automatic recovery and ordinary command replay all start **off**. The program allowlist starts **empty**.
- **Restore CLI commands** (`restore_commands`) controls replay of ordinary commands even during manual recovery and copies. Installing a hook or allowing an executable cannot turn this on. Disabling replay does not remove recorded arguments or stop a command that already started.
- Only opt in for trusted commands and projects. An allowed executable can run scripts that changed since the snapshot. Exact agent recovery is controlled separately.
- Recognized agent binaries have raw launch flags and initial prompt arguments scrubbed from snapshots and `panes/*.json` hook records, and are never replayed when a `sessionId` is unavailable.
- The CLI hook and the snapshot engine share agent detection, including configured launchers, common package runners and simple shell chains such as `cd api && codex`. This detection cannot resolve arbitrary scripts, aliases or shell expansions. Older on-disk records are not rewritten retroactively. Ordinary commands and their arguments can be saved in plain text. Avoid secrets in command lines.
- A copy remaps working directories inside the source tree. A directory outside that tree opens a blank shell when copying to another workspace. Literal paths in program arguments or scripts are preserved.
- Disconnected, read-only, orphaned and busy terminals cannot receive a relaunch. Each accepted send is recorded immediately. A dispatch refusal or exception stops further sends. Later verification uses process metadata, live session observations and limited shell exit events. Missing evidence leaves an unverified launch out of bulk restore.
- Unix shell hooks leave agent recovery to the worker. PowerShell and WSL2 startup hooks require worker authorization. Agent recovery checks live Orca state, exact session IDs and the allowlist. Choose `agent_restore_mode = "orca"` or `resume_agents = false` to disable Revive agent launches. Use the file for a policy shared with the CLI.
- Commands containing ASCII control characters or newlines are refused during restore.
- Interrupted or partial restores remain in `journal.json` and block further saves/restores until explicitly acknowledged (`recovery acknowledge <generation>`).
- Tests, `orca plugin check` scenarios, and marketplace artwork use sample fixtures only (`/projects/app`), never real user sessions.

### Project exclusions

Set `exclude_roots` in your own `config.toml` to absolute local directories. Revive does not read a repository's settings. An empty list preserves the default behavior. With rules configured, Revive checks directory boundaries and resolves symlinks before capturing workspace or pane details. Ambiguous locations are omitted. A partially excluded workspace loses its saved layout to keep private titles out of the file. Remote or unverifiable targets are counted without recording their details.

The rules cover new snapshots, previous-command carryover, shell hook records, agent caches, named spaces and copying. They also block sending older excluded commands. Existing files are not retroactively sanitized. Review `orca-revive list` and `orca-revive space list` locally, then use `delete <id> --dry-run` or `space delete <name> --dry-run` to preview removal. Exclusion is location-based. Text typed in an allowed directory can still contain sensitive information.

### Diagnostic sharing

`doctor --share --json` and Setup’s **Shareable summary** build a local preview from explicit fields. The preview contains the Revive version, OS family, Node major version, support flags, fixed diagnostic IDs and levels, and optional counts for the most recent recovery. It omits free text, paths, timestamps, commands, session IDs and generation IDs. Revive does not save the preview, change the clipboard, open an issue or send it. Review the text before copying it yourself.

### Recovery records and manual input

The optional snapshot index stores file identity digests and summary metadata without commands, paths or session IDs. The last 20 recovery summaries contain operation identifiers, modes, times, outcomes and counts. Existing snapshots and the pending recovery journal can hold sensitive details. Share only a reviewed diagnostic summary.

Recovery requires a verified local host, matching working directory and a fresh target check. A branch change requires individual review. A stage draft stays in panel memory. Rechecking an uncertain launch never sends input or changes a pending operation.

### Windows and WSL2

Use trusted WSL2 distributions. Windows interop lets guest programs run Windows applications with your account's permissions. Opening Setup lists distributions and runs a fixed inspection helper in the selected running guest. It checks shell availability, node.exe interop and profile metadata. Stopped guests require **Start and inspect**. The Windows CLI commands `install --wsl` and `uninstall --wsl` start the named distribution, including previews.

An edit or CLI preview reads the selected profile into Windows memory. The panel sends only the distribution, shell, operation and reviewed revision. Revive refuses symlinked, non-UTF-8 or ambiguous profile blocks and checks the previous contents before replacement. Keep the guest profile, Windows helper paths and state directory protected.

Windows diagnostics list distributions without probing guest profiles. Revive retains the latest WSL2 startup code and time in `wsl/` under the Windows state directory, keyed by a digest of the installation identity. It keeps up to 32 records. Shared diagnostic summaries include only the ID and level of these checks. Startup codes cannot authorize launches or clear journal entries.

The hook sends the typed line over stdin to Windows Node.js for parsing. It also passes the distribution, Linux UID, shell, installation ID, guest boot data, terminal identifiers, working directory, exit status and supported profile selectors. Ordinary command arguments may contain sensitive information. Agent prompt text is discarded. Only enable programs and projects you trust. PATH resolution and project scripts run with the guest user's permissions. An interrupted handoff can leave an unverified claim. Inspect the pane before taking manual action.

The worker checks the same workspace, tab and leaf and verifies the distro for managed WSL hosts using the local Orca environment list. SSH, unverified hosts and WSL1 are excluded. Saved WSL commands run only through the matching guest hook. Removal leaves existing snapshots and journal entries in place.

### Windows PowerShell startup

At the first empty prompt in a local Orca PowerShell 7 pane, the optional hook asks the active worker to verify the current host, pane, workspace, program policy and journal. Revive writes short-lived request and reply files under `pwsh/` in the state directory. They contain opaque identifiers, timestamps and digests. Both processes derive the launch from the local snapshot. A reply cannot supply a command. Protect the state directory and profile from other writers.

The profile records simple external commands as argument arrays. Recognized agent prompts are discarded. Ordinary arguments may contain sensitive values. Use `exclude_roots` for private workspaces and avoid secrets in command arguments. The hook invokes the approved program with separate arguments. It never evaluates the saved PowerShell source or types into another terminal. Interpreters and package runners can run code with your permissions, so allow only trusted programs and projects.

The worker claims the pane before replying. A crash or new keyboard input can leave an unverified claim. Check the pane before any manual action. Recovery skips ambiguous targets, redirected input, unavailable workers, pending journals and changed locations. It does not inspect the Windows process tree. CMD, legacy Windows PowerShell, WSL and remote panes cannot use this hook.

The separate `init pwsh` helper inserts one reviewed program into an empty PSReadLine prompt on request. Loading it leaves profiles unchanged. Inspect the command and working directory before pressing Enter.
