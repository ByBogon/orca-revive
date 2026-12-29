# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [0.6.2] - 2026-12-30

### Fixed

- Bridge Orca `identity:<key>` plugin host workspace IDs and raw `<repoId>::<path>` CLI/PTY worktree IDs across macOS, Linux, and Windows in the worker, CLI, shell hooks, process inspection, location probes, and PowerShell 7 startup.
- Enrich macOS and Linux worker captures with CLI `ptyId`, `tabId`, `leafId`, connection flags, tab titles, and split `visualLayouts` when host workspaces use `identity:` IDs, and preserve compatibility with legacy raw-ID snapshots.
- Normalize `refs/heads/` prefixes during branch comparisons across location verification, snapshot diffs, and copy guards so host short names match CLI Git refs cleanly.

## [0.6.1] - 2026-12-30

### Fixed

- Sanitize worker panel responses, pushed `revive.changed` payloads, and `observed_sessions` storage writes to strict JSON (omitting `undefined` object properties preserved across V8 structured-clone IPC) and omit unset optional fields in core snapshot/preview/restore/copy/journal records, fixing `revive.status answered with a non-JSON value`.
- Bound cold-boot host and CLI metadata probes during worker activation (`startupTimeouts`) so slow Orca startups do not exceed the 10-second worker readiness timeout.

## [0.6.0] - 2026-12-29

### Upgrade note

**Restore CLI commands** is off by default, including after an upgrade. Existing allowlists, even `*`, do not enable command replay. Snapshot capture and exact agent recovery keep their existing settings.

To run saved commands, enable **Restore CLI commands** in Revive settings or set `restore_commands = true` in `config.toml`. List trusted executables under **Allowed programs**. Startup recovery also requires **Auto restore**. Orca may ask you to approve the new setting. Revive requests no new capabilities.

### Windows and WSL2

- Restore local PowerShell 7 panes at the first empty prompt. Install or remove the profile hook in **Setup**. Revive checks the pane, running sessions and effective settings before launching once.
- Discover WSL2 distributions and their shells in **Setup**. Start a stopped guest explicitly and install, update or remove individual Bash, Zsh and Fish hooks.
- Resume eligible WSL2 panes through Windows Node.js. Revive checks the saved distribution, Linux user, installed hook and Orca pane before launch.
- Review connection checks and the last startup decision for each hook. Windows `doctor` reports running guest counts and the latest outcome. Shared summaries include only check IDs and levels for these checks.

### Verification

- Exercise PowerShell 7 startup and disposable WSL2 guests on Windows with Node.js 22.15 and 24. Tests cover interactive capture, changed terminal IDs, pending input, literal arguments, duplicate prevention and hook removal.

See the [setup guide](https://github.com/ByBogon/orca-revive/blob/v0.6.0/docs/GUIDE.md) for platform requirements and recovery settings.

## [0.5.0] - 2026-12-28

### Recovery

- See automatic candidates, manual actions, Orca-managed sessions and blockers in **Next start**. Live decisions show where the saved task can run. Changing branches requires individual confirmation.
- Use **Check again** for uncertain launches without sending another command. Review up to 20 recovery summaries or prepare a local, shareable diagnostic summary.
- Split dependent work into up to five manually confirmed stages. Each stage rechecks its targets before dispatch.
- Keep one protected comparison snapshot after a sudden automatic drop. Set `exclude_roots` in local TOML to omit private directories from future captures.
- Browse snapshot history in pages of 20. A disposable summary index limits full reads to the displayed and protected snapshots when up to date.

### Compatibility

- Check local host, shell and working directory support before launch. Windows automatic recovery and hook installation remain disabled. PowerShell 7 has an experimental manual input helper.
- Read existing schema 1 state without conversion. Defaults and requested Orca permissions are unchanged. See the [guide](https://github.com/ByBogon/orca-revive/blob/v0.5.0/docs/GUIDE.md) for the new controls.

## [0.4.0] - 2026-12-28

### Updating from 0.3.0

Orca asks for approval because this release adds the **Agent recovery** setting. The plugin requests the same capabilities and execution level as 0.3.0.

### Added

- Group recovery by workspace, highlight missing, failed and unverified panes, and jump to the tab that is already running a program.
- Choose how Revive handles agents. The default `fallback` mode waits for Orca at startup and checks again before resuming. Use `orca` to leave all agent recovery to Orca or `manual` to select individual panes.
- Verify the expected foreground command or exact session in the target terminal after dispatch. Review unverified attempts before retrying. Zsh and Fish show **Awaiting Enter** for queued input.

### Fixed

- Skip duplicate launches when the same command and arguments are already running in the same worktree and directory, or an exact agent session is active elsewhere.
- Preserve recovery decisions across shell hooks and the worker. Existing hook users can update their managed block from Setup to report the shell that queued a command.

### Platform coverage

- Test offline snapshot status, listing, pinning, comparison and preview on Windows, macOS and Linux with Node 22.15 and 24. Native Windows live recovery remains unverified. PowerShell and CMD hooks are unavailable.

## [0.3.0] - 2026-12-27

### Added

- Pin snapshots beyond normal retention, compare saved panes and layouts, and run read-only diagnostics in the panel or with `pin`, `unpin`, `diff` and `doctor`.
- Preview snapshot and named space deletion with `--dry-run`. Review changed launch decisions after a clone and open selected commands in new tabs.
- Select individual restore rows in the panel or repeat `--pane` in CLI preview and restore. Review exact commands and reasons, then confirm idle relaunches separately from missing tabs.
- Check for changed terminal state at `interval_seconds` and after terminal additions or removals when automatic saves are enabled. Skip duplicate captures and incomplete host lists.

### Fixed

- Honor explicit file settings, preserve provider-specific profiles and carry acknowledged interruptions through automatic saves. Pause automation when configuration, the latest snapshot or the recovery journal is unreadable.
- Reserve each live terminal once, suppress duplicate agent sessions and block missing workspaces. Account for unattempted targets after a failure.
- Reject unknown CLI options and ambiguous workspace selectors before execution. Preserve Unicode space names and never silently replace a different name.
- Validate destinations during copy planning. Record per-pane launch decisions without storing raw commands in the migration ledger.
- Scrub recognized agent launch arguments at the CLI hook and during startup retention. Keep session IDs tied to the current process and provider.
- Keep snapshot selection, preview, confirmation and deletion aligned across background saves. Recheck changed targets, commands and copy plans before mutation.
- Refuse unavailable terminals, honor rejected sends and persist successful claims before processing the next pane. Serialize hook claims and recovery acknowledgement. Keep acknowledged interruptions out of automatic retries.
- Record a pending copy before workspace creation, preserve all available panes and nested splits, and map local working directories into the destination. Never split a live source session.
- Bound Codex metadata reads and share the session index within each capture.

## [0.2.1] - 2026-12-27

### Fixed

- Emit `--resume=<sessionId>` for `omp` and `pi` instead of the invalid `--session` flag (`opencode` and `opencode2` continue to use `--session <sessionId>`).
- Map `agy` to `antigravity` in agent normalization, `--conversation` / `--restore` argv extraction, allowlist cross-matching, and `PATH`-aware resume binary selection.
- Extract exact live session IDs from open `.jsonl` file descriptors (`lsof -Fn` on macOS/BSD and `/proc/<pid>/fd` on Linux) for `codex`, `omp`, `pi`, and `claude`, strip `<ISO-timestamp>_` prefixes from `omp`/`pi` session filenames, and pass batched `ps lstart` foreground start times (`codex` line-1 `timestamp` fallback) into session-file matching.
- Scrub raw launch flags and prompt arguments from `SavedPaneRecord` and `panes/<handle>.json` for recognized agent executables, and refuse raw launch replay in `buildCommandForPane` when an agent's `sessionId` is unresolved (even if the executable or `"*"` is allowlisted).
- Fix `Rule 1` pre-boot retention `commandPaneCount` to count retained agent-only panes without raw `command`.
- Map `paneKey` (`tabId:leafId`) to terminal handles in CLI `orca agent list` parsing (ignoring chat agents and never treating internal `orcaSessionId` as provider `sessionId`), and mirror worker `agents.list` observations into `observed-sessions.json` for immediate CLI visibility.

## [0.2.0] - 2026-12-27

### Added

- Manual snapshot deletion across core storage (`deleteSnapshot`), locked engine helper (`performDeleteSnapshot`), CLI (`orca-revive delete <snapshot-id>` / `orca-revive snapshot delete <snapshot-id>`), worker request (`revive.snapshot.delete`), and 2-step **Delete snapshot** button in the Restore tab.
- AI agent instructions ([`AGENTS.md`](AGENTS.md)), official Orca release/tagging rules ([`docs/RELEASING.md`](docs/RELEASING.md)), and static verification script (`.github/scripts/release-check.mjs`) enforcing locked tag immutability, SemVer monotonicity, runtime diff classification, and re-approval trigger checks.
- Expanded `[agent_extra_args]` and CLI `argv` session-ID extraction for `droid`, `kiro`, `qwen-code` (`qwen`), `kimi`, `codebuddy`, `qoder`, `qoder-cn`, `mimo-code`, and `hermes`, plus generic `resume <session-id>` and `--chat-id` matching.
- Automatic `--experimental-strip-types` re-exec fallback in `bin/orca-revive.mjs` for Node.js `22.15.0`–`22.17.x`.
- Bounded state garbage collection for closed-terminal `panes/*.json` hook records, `observed-sessions.json` / worker `storage`, and `journal.json` claim/acknowledged histories.
- Interactive confirmation prompts (respecting `--yes`) for `orca-revive restore` and `orca-revive space open`.

### Fixed

- Use `daemonGenerationId ?? runtimeId` consistently when reading boot claims in `performSave` and writing journal mutations in `openNamedSpace` / `applyClone`.
- Honor configured `debounce_ms` in the worker's `scheduleDebouncedSave` timer instead of a hardcoded `5000ms` delay.
- Reject ASCII control characters and newlines in agent resume commands (matching regular CLI relaunches).
- Parse quoted arguments in `hook-event` using `splitCommandLine()` instead of whitespace splitting.
- Default the **Spaces** tab to Orca's focused workspace (`workspace.readContext`) with an explicit workspace selector when multiple workspaces are open.
- Preserve explicit `config.toml` values (`resume_agents`, `match_program_basename`, `retention`, `auto_save`, `auto_restore`, `allowed_programs`) over untouched Orca Settings defaults, and refresh panel status live via `orca.settings.onDidChange`.
- Updated `homepage` in `orca-plugin.json` and `package.json` to the canonical Orca plugin directory page (`https://orca.dev/plugins/ByBogon/orca-revive`).

## [0.1.0] - 2026-12-27

### Added

- Dual-surface zero-dependency package: **Revive** Orca plugin (`id: "revive"`, `manifestVersion: 2`, `execution: "trusted-worker"`, build-less TSX `components` panel) + `orca-revive` CLI (`Node >= 22.15` native TS execution) + Zsh/Bash/Fish shell hooks.
- Allowlist-controlled CLI program restoration (`allowed_programs`, `match_program_basename`, explicit `"*"`) and exact AI agent session resumption (`claude`, `codex`, `gemini`, `omp`, `pi`, `opencode`, `opencode2`, `copilot`, `cursor`, `cursor-agent`, `antigravity`).
- Strict zero-dependency TOML config parser validating `[agent_extra_args]` and `[[agent_launchers]]` and rejecting symlinked `config.toml` files.
- Hookless OS process-tree & foreground process-group (`tpgid`) inspection (`analyzeProcessTree` / `inspectLiveOrcaProcesses`) with whitelisted non-secret env hint extraction.
- `ptyId`-first matching across `pty-host` daemon crashes and OS reboots, daemon boot generation identity (`kern.bootsessionuuid` / `/proc/sys/kernel/random/boot_id` + `pty-host-v2.pid`), and duplicate running agent suppression.
- Retained snapshot history, dry-run preview, PID-checked exclusive operation lock, and synced mutation recovery journal (`recovery inspect` / `recovery acknowledge <generation>`).
- Control-character rejection for relaunch commands.
- Named Spaces (`save`, `preview`, `open`, `list`, `delete`) and idempotent Worktree Clone / Migration (`clone` / `migrate` with `migrated.json`).
- One-click CLI symlink + shell hook installer (`installCliAndHooks`, **Install CLI & hook** button, `Revive: Install orca-revive CLI & Shell Hook` command).
- Zero-dependency `src/node.d.ts` ambient typings (`tsc -p . --noEmit` clean), GitHub Actions CI, `SECURITY.md`, marketplace icon/cover/light+dark screenshots, and full test suite.
