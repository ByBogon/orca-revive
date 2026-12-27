# Revive (`orca-revive`) Data Contracts

## Paths

- **Config directory:** `--config-dir` > `$ORCA_REVIVE_CONFIG_DIR` > `${XDG_CONFIG_HOME:-~/.config}/orca-revive`
  - `config.toml` (symlinked file rejected; symlinked parent directory allowed)
- **State directory:** `--state-dir` > `$ORCA_REVIVE_STATE_DIR` > `${XDG_STATE_HOME:-~/.local/state}/orca-revive`
  - `latest.json`
  - `snapshots/<snapshot-id>.json`
  - `journal.json`
  - `operation.lock`
  - `spaces/<slug>.json`
  - `panes/<sanitized-handle>.json`
  - `observed-sessions.json`
  - `migrated.json`

## Daemon Generation Identity

`resolveDaemonGenerationId()` produces `daemon-v1:<24-hex-sha256>` from `<platform>:<bootId>:<ptyHostPid>:<startedAtMs>` where `bootId` comes from `sysctl -n kern.bootsessionuuid` (macOS) or `/proc/sys/kernel/random/boot_id` (Linux), and `ptyHostPid`/`startedAtMs` come from `<orca-user-data>/daemon/pty-host-v2.pid`.

## Whitelisted Process Environment Hints

Only the following non-secret keys are extracted from live foreground processes during hookless capture:

- `ORCA_TERMINAL_HANDLE`, `ORCA_PANE_KEY`, `ORCA_PTY_ID`, `ORCA_WORKTREE_ID`, `ORCA_WORKSPACE_ID`
- `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG_DIR`, `MIMOCODE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`

## Matching Priority

- **Capture previous pane & Restore live target:** `ptyId` → `handle` → `worktreeId + tabId + leafId` (or `leafId`).
- **Hook rehydration:** `ptyId` → `handle` → `paneKey` (`tabId:leafId`).
- **Agent session resolution:** `orca-live` → `argv` → `hook` → unique running `orca-history` → strict unique `session-file` (open-FD `.jsonl` path inspection via `lsof -Fn` / `/proc/<pid>/fd` ahead of timestamp-window directory walks across `~/.claude`, `~/.codex`, `~/.omp/agent/sessions`, and `~/.pi/agent/sessions`).

## `orca-revive status --json`

Returns `{ "result": ReviveStatusResult }`, or `{ "status": "operation_in_progress" }` when another live process holds `operation.lock`.

## Snapshot, Journal & Migration Schemas (`schemaVersion: 1`)

- **Snapshot:** `id`, `createdAt`, `createdAtMs`, `runtimeId` (daemon generation ID when available), `trigger` (`manual | autosave | hook | timer`), `workspaces[]` (with `panes[]` including optional `ptyId`, `tabId`, `leafId`, `executable`, `argv`, `command`, `agent` — raw launch `argv`/`command` prompts are scrubbed for recognized agent executables), and `summary`.
- **Journal (`journal.json`):** `pending` (`generation`, `mode`, `state`, `startedAt`, `runtimeId`, `targets[]`) | `null`, `claims[generationId]`, and `acknowledgedHistory[]`.
- **Migration Ledger (`migrated.json`):** `entries["<sourceWorktreeId>::<targetKey>"]` with `fingerprint`, `targetWorktreeId`, `targetName`, `copiedAt`, and counts.

## Reviewed `[agent_extra_args]` Allowlist

Session selectors (`-r`, `--resume`, `-c`, `--continue`, `--session`, `--session-id`, `--fork-session`, `resume`) and prompt flags (`-p`, `--prompt`, `--print`) are always rejected. Only reviewed per-agent options in `ALLOWED_VALUE_FLAGS` / `ALLOWED_BOOLEAN_FLAGS` (`src/core/toml.ts`) are accepted.
