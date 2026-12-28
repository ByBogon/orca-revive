# Revive (`orca-revive`) Data Contracts

## Paths

- **Config directory:** `--config-dir` > `$ORCA_REVIVE_CONFIG_DIR` > `${XDG_CONFIG_HOME:-~/.config}/orca-revive`
  - `config.toml` (symlinked file rejected; symlinked parent directory allowed)
- **State directory:** `--state-dir` > `$ORCA_REVIVE_STATE_DIR` > `${XDG_STATE_HOME:-~/.local/state}/orca-revive`
  - `latest.json` with `id` and optional `protectedId` and `protectionReason` (`empty` or `large_drop`)
  - `snapshot-index.json`, optional display metadata regenerated during normal saves
  - `snapshots/<snapshot-id>.json`
  - `journal.json`
  - `operation.lock`
  - `spaces/<slug>.json`
  - `panes/<sanitized-handle>.json`
  - `pwsh/<nonce>.ready` and `pwsh/<nonce>.reply` for a pending Windows PowerShell 7 or WSL2 first prompt
  - `wsl/<scope>.json` for the latest WSL2 outcome per installation, with up to 32 records containing only `code` and `at` (Unix milliseconds)
  - `observed-sessions.json`
  - `migrated.json`

## Daemon Generation Identity

`resolveDaemonGenerationId()` produces `daemon-v1:<24-hex-sha256>` from `<platform>:<bootId>:<ptyHostPid>:<startedAtMs>` where `bootId` comes from `sysctl -n kern.bootsessionuuid` (macOS) or `/proc/sys/kernel/random/boot_id` (Linux), and `ptyHostPid`/`startedAtMs` come from `<orca-user-data>/daemon/pty-host-v2.pid`.

On native Windows the PID file is under `%APPDATA%\orca\daemon` unless `ORCA_USER_DATA_PATH` overrides the user data directory. A missing Windows generation disables automatic recovery. If the file provides only a PID, its creation time distinguishes reused PIDs.

## PowerShell startup

- Windows Setup targets `pwsh`. `install.support.powerShellStartup` identifies first-prompt recovery, while `sendShellCommand` remains false. The installer returns `binAction: "direct"` for the script called by `node.exe`. The independent `init pwsh` helper remains session-only.
- The console profile accepts one simple external command from the PowerShell parser. `hook-event --shell pwsh` reads base64-encoded UTF-8 JSON arguments over stdin at start. It marks completion at the next read. Current records require the same generation, workspace, terminal, tab and leaf. The persisted display string is never evaluated.
- A new terminal host may assign a new handle and PTY. The first prompt matches one saved workspace, tab and leaf. The worker checks the current handle, PTY, live agents, connection, branch and directories using a fresh local layout. It applies the merged Orca and file settings after the settle delay.
- The waiting hook and worker independently reconstruct the same launch. A random request expires after 12 seconds. The reply contains a digest bound to that request, snapshot, destination, generation and launch. Requests and replies carry no executable arguments or working directories. The profile receives its own verified argument array through the CLI's stdout.
- The worker records a single unverified launch under the operation lock before replying. Pane, PTY, stable location and launch claims prevent a duplicate. Pending or acknowledged interruptions never authorize retries. Windows uses no generic boot timer or terminal text dispatch.

## WSL2 startup

- Windows Setup and CLI `install|uninstall --wsl <distro> --shell bash|zsh|fish` manage one marked profile block per guest shell. The hook passes a bounded NUL-separated record on stdin to Windows Node.js. The worker uses the existing Windows first-prompt handoff.
- `revive.wsl.inspect` accepts optional `distro` and `start` fields. Discovery joins installed, running and version lists by name. Only a named guest with `start: true` can be selected for inspection while stopped. The result describes the selected guest, connection, shell availability, profile status and last outcome.
- `revive.wsl.change` accepts `distro`, `shell`, `action` (`install` also updates a managed block, `uninstall` removes it) and the exact `revision` from inspection. The worker rechecks the profile, derives all paths, verifies the prior contents before replacement and inspects the result.
- A rejected WSL2 reply may include a fixed `reason` code. Only matching proofs authorize a launch. The guest reports local prompt skips separately from the exit of a restored program. Windows `doctor` reports `wsl` and, if available, `wsl-startup`. Shared summaries omit the reason and timestamp.
- Optional `wsl` metadata on a schema 1 pane or hook records distribution, numeric Linux UID, shell, installation ID and a digest of the VM boot UUID plus PID 1 start ticks. The request binds the installation and boot with digests. The response identifies exactly one matching local launch. Ordinary commands use a canonical display string and a separate argument array. Agent launches require a verified selector.
- Some WSL panes expose only `ORCA_TERMINAL_HANDLE`. The worker joins a unique handle to the live CLI layout, checks every supplied identifier and requires the saved workspace, tab and leaf. For a managed host, only `environment list` records with `orcadDeployment.kind = wsl` establish the distribution. A missing or conflicting host record blocks the handoff.
- PowerShell, generic shell dispatch and worktree copies cannot launch a WSL payload. The guest resolves the approved executable and changes directory before passing individual arguments to it. The worker never transports executable text in a ready or reply file.

## Whitelisted Process Environment Hints

Only the following non-secret keys are extracted from live foreground processes during hookless capture:

- `ORCA_TERMINAL_HANDLE`, `ORCA_PANE_KEY`, `ORCA_PTY_ID`, `ORCA_WORKTREE_ID`, `ORCA_WORKSPACE_ID`
- `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG_DIR`, `MIMOCODE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`

## Matching Priority

Live targets must belong to the saved workspace. Conflicting persistent PTY IDs rule out a match even when the runtime handle is reused. Resolve the complete snapshot before filtering by pane. A stronger match reserves its terminal. Ties and ambiguous candidates stay blocked. Creating a tab requires a live workspace. Bare selectors prefer an exact ID. The prefixes `id:`, `name:`, `path:` and `branch:` restrict the field. Multiple matches are rejected.

- **Capture previous pane & Restore live target:** `ptyId` → `handle` → `worktreeId + tabId + leafId` (or `leafId`).
- **Hook rehydration:** `ptyId` → `handle` → `paneKey` (`tabId:leafId`).
- **Agent session resolution:** `orca-live` → `argv` → `hook` → unique running `orca-history` → strict unique `session-file` (open-FD `.jsonl` path inspection via `lsof -Fn` / `/proc/<pid>/fd` ahead of timestamp-window directory walks across `~/.claude`, `~/.codex`, `~/.omp/agent/sessions`, and `~/.pi/agent/sessions`).

A cached or completed agent must agree with the current provider, session selector and process lifetime. An observation from a previous process cannot supply a new session's identity. Codex fallback builds an in-memory index per sessions root for one capture and filters by exact working directory and process start window. Ambiguous matches produce no ID.

## Preview and execution

- `restore_commands` (Orca `restoreCommands`) is a boolean that defaults to `false`, including for older configuration files. Only explicit `true` permits ordinary commands to proceed to allowlist and destination checks. Command capture, snapshot history and exact agent recovery remain independent.
- Status exposes `config.restore_commands`. The next-start report uses `commands_disabled` for a blocked ordinary command. An explicit pane selection, a stage or a confirmed preview cannot override a disabled policy. Windows uses the worker's effective setting before issuing a startup proof.

- A panel row key is `<worktreeId>::<saved-handle>`. Treat it as opaque because worktree IDs themselves can contain `::`.
- `revive.status({ snapshotId })` returns the selected snapshot as `latest` and its decisions in `panes`. The first 20 summaries are in `snapshots`. Request `revive.snapshots.page({ cursor: nextCursor })` until `nextCursor` is null. A removed cursor requires a refresh. The selected snapshot may lie outside this page. The worker assigns `statusSequence` before asynchronous host calls so the panel can reject older replies and pushes. With no selector the latest valid snapshot is displayed. CLI `list --json` still returns all valid entries.
- Status and preview rows can carry `autoRestoreBlocked: true` after an acknowledged interruption. The panel leaves those rows unselected initially. Manual recovery still checks the allowlist and the live destination.
- `revive.preview` and `revive.restore` take optional `paneKeys`. Omitting the field includes all matching rows. An empty array includes none. A worktree filter and pane selection are intersected.
- The panel sends the displayed snapshot ID, action-specific keys and `expectedTargets` (key, command, target handle, target PTY, location with host, worktree path, branch and boot identity, and `requiresSelection` when present). Execution checks the current eligible set and identities under the operation lock before creating a journal entry.
- The CLI accepts repeatable `--pane <saved-handle>` or a full key. Preview, dry run and execution consult the same local hook records. Invalid or ambiguous handles fail without running commands.
- Named space and clone plans include `planId`. Sending it as `expectedPlanId` binds confirmation to the source layout, target and command decisions. A changed plan requires a new preview.

- `manual_only` rows count toward `counts.manualOnly` until explicitly chosen. A selection promotes an eligible row to a launch or missing-pane decision. Automatic agent recovery in manual mode stays blocked even if keys are supplied. The panel excludes individual-only rows from bulk selection.
- A row can include `recoveryState` (`running`, `managed`, `queued`, `unverified`, `failed`). `focusHandle` can identify another tab running the saved program. Only `targetHandle` and `targetPtyId` participate in dispatch.
- Restore results include `verified`, `unverified`, `skipped` and `failed`. The legacy `executed` counter is the sum of verified and unverified launches. Only `verified` counts confirmed activity. Outcome `status` records transport progress. An accepted launch adds `verification` with `verified`, `unverified` or `failed`. A failed verification also sets `status` to `failed` and preserves the partial journal.

- `locationState` distinguishes `same`, `branch_changed`, `path_changed`, `host_changed`, `missing` and `unknown`. A changed branch requires an individual selection. Unverified local identity prevents automatic shell execution.
- `revive.stages.plan` validates a selected snapshot and one to five groups of unique keys in `rehydrate` or `restore` mode. Each group uses the normal `revive.restore` request after confirmation. The draft has no persisted queue.
- `revive.recovery.recheck({ snapshotId, paneKey, observedAt })` returns `state`, `reasonCode` and an optional `focusHandle`. States are `confirmed`, `elsewhere`, `queued`, `unverified`, `failed` and `stale`. The observation cannot update the journal or dispatch a command.

## `orca-revive status --json`

Returns `{ "result": ReviveStatusResult }`, or `{ "status": "operation_in_progress" }` when another live process holds `operation.lock`.

Status can include `snapshotWarning` when the last valid record is displayed for inspection. Both `latest` and history entries expose `pinned`. A malformed journal sets `recovery.error` and blocks execution. The plugin reports `config.fileKeys`, `config.settingsKeys` and an optional `config.error`. Explicit TOML wins over plugin settings even when equal to built-in defaults.

Optional `readiness` has a `snapshotId`, `scope` (`latest` or `selected`), counts by `candidate`, `manual`, `managed` and `blocked`, and rows with a key, state, reason code and next action. This estimate is independent of the live recovery decisions. `install.support` describes available platform operations. With `exclude_roots` configured, status includes exclusion and unknown-location counts.

## Local operations

- The CLI validates options, arity, exclusivity and required values before host access. A malformed invocation with `--json` returns `error.code = "invalid_params"` and exits with 1.
- `pin ID`, `unpin ID` and `diff [FROM] [TO]` also accept a `snapshot` command prefix. They only accept retained IDs. `revive.snapshot.pin({ snapshotId, pinned })` returns the ID, flag and refreshed status. Pinning leaves the latest reference and capture time untouched. Unpinning defers pruning until the next save. A deletion dry run returns `dryRun`, `wouldDelete` and `deleted: false`.
- `revive.snapshot.diff({ fromId, toId })` and `diff --json` expose both IDs, pane counts (`added`, `removed`, `changed`, `unchanged`), `workspaces`, `panes` and `warnings`. Changes include field names without command or profile values.
- `revive.doctor` and `doctor --json` return `counts` plus `checks[]` with `id`, `level` (`ok`, `warning`, `error`), `message` and optional `hint`. A completed check with errors still returns a result, with CLI exit code 1.
- `revive.snapshot.release` and `snapshot release ID --yes` remove automatic protection without deleting a file. Converting to a pin also clears the protection reference. Protection is independent of the active snapshot and of ordinary retention.
- `revive.doctor.share` and `doctor --share --json` expose only a fixed diagnostic summary. They preserve the regular diagnostic error semantics.
- A repeat clone with different launch decisions reports `changedPanes` for newly executable or changed commands. Pass `paneHandles` to `revive.clone.plan` and `revive.clone.apply` or repeat CLI `--pane`. Only the chosen commands create fresh tabs. `selectedPanes` records the selection.

## Snapshot, Journal & Migration Schemas (`schemaVersion: 1`)

- **Snapshot:** `id`, optional `pinned`, `createdAt`, `createdAtMs`, `runtimeId` (daemon generation ID when available), `trigger` (`manual | autosave | hook | timer`), `workspaces[]` (with `panes[]` including optional `autoRestoreBlocked`, `ptyId`, `tabId`, `leafId`, `executable`, `argv`, `command`, `agent` — raw launch `argv`/`command` prompts are scrubbed for recognized agent executables), and `summary`.
- **Journal (`journal.json`):** `pending` (`generation`, `mode`, `state`, `startedAt`, `runtimeId`, `targets[]`) | `null`, `claims[generationId]`, and `acknowledgedHistory[]`.
- Optional journal `reports` keep the 20 latest operation summaries, newest first, keyed by generation. Each records mode, start and end time, outcome (`complete`, `partial` or `acknowledged`) and `verified`, `unverified`, `failed`, `skipped` and `notAttempted` counts. A malformed reports section produces `reportsWarning` while a valid pending operation stays locked. `recovery history --json` reads this history.
- **Migration Ledger (`migrated.json`):** `entries["<sourceWorktreeId>::<targetKey>"]` with `fingerprint`, optional `layoutFingerprint` and `launchFingerprints` (one digest per command, null for a plain shell), `targetWorktreeId`, `targetName`, `copiedAt`, and counts.

The disposable snapshot index stores file identity digests, times, trigger, pin flags and counts. The worker validates file metadata before reuse. Missing, changed or damaged metadata falls back to the original snapshot. Reads never repair this file. Mutations and launches validate original records. Schema 1 files without optional fields remain readable.

An accepted send and its handle/PTY claims share an atomic journal write. A newly created terminal uses the returned handle. Opaque launch keys cover the agent provider, explicit profile and session ID, or the worktree, absolute folder, executable and arguments for an ordinary command. Optional `claims[boot].launches` stores unresolved observations by digest with state, handle, optional PTY and update time. These records contain no command text. A bound observation includes `snapshotId` and `paneKey`. A later recovery of that pane marks the earlier observation `superseded` before dispatch, preserving duplicate protection while disabling stale rechecks. A shell handoff reserves the pane and launch key with `queued` or `unverified`. Hooks defer agents without reserving the pane. Unattempted targets after a failure count as skipped in the result and remain planned in the journal. An explicit refusal is a failed target. For a new worktree the initial target is `new:<name>`. Its actual ID replaces the placeholder before any tab is created. An acknowledged recovery can include `snapshotId` and `targetKeys` so later boots skip those automatic retries. Older entries without these optional fields remain readable.

A worker or CLI automatic save sampled before the latest ID changed cannot overwrite the newer save. A debounced or unchanged automatic save returns the previous snapshot and an empty `filePath`. An explicit manual or forced save writes a new snapshot.

## Reviewed `[agent_extra_args]` Allowlist

Session selectors (`-r`, `--resume`, `-c`, `--continue`, `--session`, `--session-id`, `--fork-session`, `resume`) and prompt flags (`-p`, `--prompt`, `--print`) are always rejected. Only reviewed per-agent options in `ALLOWED_VALUE_FLAGS` / `ALLOWED_BOOLEAN_FLAGS` (`src/core/toml.ts`) are accepted.
