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

### Local files written

- `~/.local/state/orca-revive/` (owner-only `0700` directories and `0600` files, written atomically via temp file + `fsync` + `rename`).
- Only when you explicitly run `orca-revive install` or click **Install CLI & hook**:
  - `~/.local/bin/orca-revive` symlink (never overwrites an unrelated file).
  - Starter `~/.config/orca-revive/config.toml` (only if missing; defaults have `auto_save = false`, `auto_restore = false`, `allowed_programs = []`).
  - Managed `# >>> orca-revive >>>` ... `# <<< orca-revive <<<` block in your chosen shell rc file (`~/.zshrc`, `~/.bashrc`, or `~/.config/fish/config.fish`).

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

- Automation (`auto_save`, `auto_restore`) starts **off**, and `allowed_programs` starts **empty** (`[]`).
- The allowlist decides what may relaunch; it is **not** a sandbox.
- Recognized agent binaries have raw launch flags and initial prompt arguments scrubbed from snapshots and `panes/*.json` hook records, and are never replayed when a `sessionId` is unavailable.
- Commands containing ASCII control characters or newlines are refused during restore.
- Interrupted or partial restores remain in `journal.json` and block further saves/restores until explicitly acknowledged (`recovery acknowledge <generation>`).
- Tests, `orca plugin check` scenarios, and marketplace artwork use sample fixtures only (`/projects/app`), never real user sessions.
