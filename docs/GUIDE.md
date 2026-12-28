# Revive (`orca-revive`) Guide

## Architecture

`orca-revive` keeps a single shared TypeScript core engine in `src/core/` with zero runtime npm dependencies:

- **`src/core/toml.ts`**: Strict zero-dependency TOML parser/formatter rejecting unknown keys, invalid types, symlinked `config.toml` files, forbidden session/prompt flags in `[agent_extra_args]`, and non-absolute or ambiguous `[[agent_launchers]]` rules.
- **`src/core/storage.ts`**: Atomic JSON persistence (`temp -> fsync -> rename`), exclusive PID-checked operation locks (`operation.lock`), retained snapshot store, synced recovery journal (`journal.json`), named spaces (`spaces/`), hook state (`panes/`), and clone ledger (`migrated.json`).
- **`src/core/agents.ts`**: Agent identification (including `agy` ↔ `antigravity` mapping), control-character validation (`hasControlCharacters`), exact session-ID extraction (`orca-live`, `argv`, `hook`, unique `orca-history`, open-FD `.jsonl` inspection via `lsof -Fn` / `/proc/<pid>/fd`, and strict unique timestamp-window checks across `~/.claude`, `~/.codex`, `~/.omp/agent/sessions`, and `~/.pi/agent/sessions`), wrapper launcher matching, allowlist enforcement, and shell-quoted resume command generation.
- **`src/core/capture.ts`**: Hookless OS process-tree inspection (`analyzeProcessTree` / `inspectLiveOrcaProcesses` reading `tpgid`, `tty`, whitelisted non-secret env hints, `cwd`s, and batched `ps lstart` foreground start times), `ptyId`-first previous-pane lookup, raw launch prompt/flag scrubbing for recognized agent executables, autosave agent-session retention, and startup shell-init protection.
- **`src/core/activity.ts`** indexes running foreground commands and sessions for recovery and copy plans. **`src/core/verification.ts`** checks accepted launches against the intended destinations.
- **`src/core/restore.ts`**: Pure `previewRestore` classifier (`ptyId`-first matching, `tpgid` busy check, duplicate running agent suppression, control-character rejection, and raw launch replay refusal when a recognized agent's `sessionId` is unavailable), journaled `runRestore` executor (`rehydrate`, `restore`, `recreate`), Named Space materialization, and idempotent worktree clone/migration.
- **`src/core/hooks.ts`**: Idempotent `# >>> orca-revive >>>` rc-file installer/uninstaller and `zsh`/`bash`/`fish` init scripts passing `--pty-id` / `--pane-key` with shutdown exit-code guards (`129`, `137`, `143`).
- **`src/core/install-cli.ts`**: Safe symlink installer (`~/.local/bin/orca-revive`), non-clobbering starter `config.toml` creator, and rc hook installer shared by the panel and palette command.
- **`src/worker.ts` & `src/panel.tsx`**: **Revive** `trusted-worker` plugin (opportunistic `orca` CLI enrichment for `ptyId` and `visualLayouts`, `splitTerminal` with `terminal.create` fallback, and once-per-boot `auto_restore` after `settle_ms`) and build-less TSX `components` panel with click-to-focus live rows (`terminal.focus`) and one-click CLI/hook setup.
- **`bin/orca-revive.mjs` & `src/cli/main.ts`**: Native Node >= 22.15 CLI entrypoint using `node:module` `registerHooks` to resolve extensionless relative `.ts` imports without a build step.

## Daemon Boot Generation & `ptyId` Matching

When Orca's UI reloads while `pty-host` stays alive, `resolveDaemonGenerationId()` hashes `<platform>:<bootId>:<ptyHostPid>:<startedAtMs>` into a stable `daemon-v1:<sha256>` ID so boot claims stay valid and nothing relaunches twice. When `pty-host` crashes or the OS reboots, the generation ID changes and `ptyId` (`<worktreeId>@@<hash>`) matches each saved pane to its fresh runtime handle (`term_...`).

## Choosing what to recover

The **Restore** tab follows the latest save until you choose a historical snapshot. The selection stays on screen across saves until you select the newest entry, save manually, or the selected snapshot is removed. History shows the UTC time and the last six characters of the ID. Recovery and deletion confirmations show the full ID.

Check **Recovery** for missing and failed panes, queued shell input and unverified launches. Each workspace has its own selection. **Commands and reasons** explains the visible decisions. Expand **No action needed** to review running programs, Orca-managed sessions and empty shells. **Focus pane** opens a known live terminal without selecting it for relaunch.

Check one or more rows. **Relaunch idle panes** sends only to selected idle prompts. **Restore missing** opens only selected missing panes. A confirmation lists the target and command. Orca can resume a supported agent in a new tab by the same exact ID via its native API. If the snapshot, target or command changes, review the new plan before confirming. Revive cannot see unsent text at a shell prompt.

```sh
orca-revive list
orca-revive preview --snapshot SNAPSHOT_ID --rehydrate
orca-revive restore --snapshot SNAPSHOT_ID --pane term_1 --pane term_4 --dry-run
orca-revive restore --snapshot SNAPSHOT_ID --pane term_1 --pane term_4
```

After **Acknowledge without retry**, the panel marks affected panes **Manual retry** and leaves them unchecked. Inspect the command and select a pane to retry it. Automatic saves preserve this protection for the same command or agent session. A manual CLI restore can include those panes, so use `--pane` to limit a retry.

Use the **saved** handle even if the live handle has rotated. The CLI accepts a full row key as well. A missing or ambiguous selector fails before any send. CLI restore includes idle and missing panes by default. Add `--rehydrate` for existing prompts only. A normal interactive restore asks for confirmation. Both `--yes` and `--json` skip that prompt, so use `--dry-run` when reviewing JSON.

## Agent recovery and verification

Choose **Agent recovery** under Revive in Orca Settings, or set `agent_restore_mode` in `config.toml`. Setup shows the worker's effective choice. To apply a choice to the CLI as well, use the file. A file value overrides the corresponding Orca setting.

| Choice | TOML | When Revive resumes an exact saved session |
| --- | --- | --- |
| Fallback (default) | `"fallback"` | On automatic recovery the worker waits `settle_ms` (2500 by default), checks Orca again before dispatch and skips active sessions. Manual restore also checks current activity. |
| Orca managed | `"orca"` | Never. Revive can still capture the session and recover ordinary programs. |
| Manual only | `"manual"` | Select the individual pane in Restore or pass `--pane` to `restore`. Batch recovery, named spaces and clones omit the agent command. |

`resume_agents = false` always leaves agents to Orca. The allowlist and exact session ID checks apply in every mode. Startup hooks leave agent panes to the worker. An unavailable or incomplete live agent list blocks agent recovery until the host can be checked again.

Revive checks for the same ordinary command in other terminals of the destination worktree. It compares the absolute working directory, executable and full arguments. A different folder or port remains eligible. Shell expressions require matching text. A duplicate in the same plan runs at most once, preferring an existing eligible pane. When copying, the check uses the destination folder. Missing process metadata, aliases, shell functions and wrappers can prevent an exact match.

After sending commands or opening tabs, the worker and CLI check for the expected foreground command or agent session in the intended terminal. The group shares one `timeout_ms` observation window (5000 by default, maximum 10000). With `0`, launches stay unverified. Checks stop early if the host cannot supply evidence. A verified process can still exit later. A brief command that finishes before observation can remain unverified.

- **Awaiting Enter** means Zsh or Fish received a command for the input line. Inspect the line there. Press Enter to run it or clear the text and submit an empty line, then refresh. Bash starts its command directly. Older installed hooks can be refreshed with `orca-revive install` after reviewing `--dry-run`.
- **Unverified** means Revive could not verify the accepted launch. Inspect the terminal first. Choose its individual row or use `--pane` to retry deliberately.
- **Failed** can indicate an explicit refusal or a nonzero shell exit observed after a send. Inspect the recovery record before acknowledging it. Acknowledgement sends nothing.

## Keeping and comparing snapshots

Choosing a snapshot changes what you see. To keep it on disk, choose **Pin snapshot**. Revive keeps all pins plus the newest `retention` unpinned snapshots. **Unpin snapshot** makes it eligible for deletion, including pruning on the next save. You can preview deletion without changing anything.

```sh
orca-revive pin SNAPSHOT_ID
orca-revive diff
orca-revive diff FROM_ID
orca-revive diff FROM_ID TO_ID --json
orca-revive unpin SNAPSHOT_ID
orca-revive delete SNAPSHOT_ID --dry-run
orca-revive space delete "API 개발" --dry-run
```

With no arguments, `diff` compares the previous valid record to the latest one. One ID chooses the starting record. Two IDs specify the direction explicitly. In **Compare snapshots**, choose the starting record under **Compare from**. The displayed history entry is the destination. The comparison includes empty workspaces, pane additions and removals, folder changes, launch and session changes and the layout. It omits the raw commands and session IDs. Use **Commands and reasons** for the actual launch text.

## Checking setup and damaged state

**Setup → Run diagnostics** and `orca-revive doctor` check local files and executable availability without invoking Orca, creating directories, modifying hooks, sending commands or clearing recovery evidence. Warnings cover optional setup and conditions such as an active lock. Errors include an invalid configuration, an interrupted recovery or unreadable latest data. The command exits with 1 for an error. With `--json`, read the individual results under `result.checks`.

The panel evaluates plugin settings. The CLI and shell hooks use TOML and built-in defaults. A file value always takes precedence, even `false`, `[]` or the default number. The installer comments out starter values so omitted plugin keys can follow Orca Settings. Existing files are preserved. To use Settings for an existing key, comment out that line and refresh. Invalid configuration stops automatic execution.

When `latest.json` or its snapshot cannot be read, the status view shows a warning and the last valid record if available. Automatic saves, shell relaunches and automatic recovery stop. Inspect a specific ID with `preview --snapshot SNAPSHOT_ID` and explicitly select the record before restoring it. A manual save from a verified workspace writes a new latest reference. Preserve damaged files, especially an unreadable `journal.json`, for inspection. A fresh save cannot bypass a pending or invalid journal.

## Automatic saves

Enable `auto_save` in the plugin or config file. Terminal additions and removals, workspace creation and removal, and agent events trigger a save after `debounce_ms`. Changing focus by itself does not trigger a save. The worker also checks for changes every `interval_seconds` (900 by default, minimum 1), including changes to shell commands without an agent event. Short-lived commands between checks can be missed.

Unchanged captures preserve retention slots. **Save now**, `orca-revive save`, and `orca-revive autosave --force` explicitly write snapshots. Timers stop when the worker deactivates. After editing TOML, use **Refresh** to apply timing changes. A pending recovery, incomplete workspace or terminal list, or an active operation prevents an automatic save.

## Copying into a worktree

```sh
orca-revive clone --from main --to feature --dry-run
orca-revive space open backend --new-worktree feature-copy --dry-run
```

Review the listed commands and any panes that will open as plain shells. For a pane saved in `/ws/main/api`, a copy into `/ws/feature` uses `/ws/feature/api`. When Orca returns only the new worktree ID, Revive uses `./api` relative to the new terminal's starting directory. Working directories outside the source tree open as empty shells when copied to a different workspace. This mapping applies to the working directory only. Check absolute paths in command arguments and scripts yourself.

Revive keeps known split directions. For missing layout metadata it groups panes by tab and uses horizontal splits, falling back to new tabs when no split executor is available. If an agent already runs elsewhere, the copy gets a fresh shell. A failed split stops the operation and leaves recovery evidence.

An existing destination or a new worktree name is required in both the preview and execution. Creating a worktree requires a project. Use `id:`, `path:`, `name:` or `branch:` to limit a selector to one field. If several workspaces match, choose one of the listed IDs. The panel shows paths and IDs for workspaces with the same display name. Named spaces support Unicode. Existing ASCII filenames still work when the stored display name matches. If two different names normalize to the same filename, choose a distinct name.

When the layout was already copied, a later change to the allowlist or agent arguments may change which commands would launch. Review the changed decisions with **Plan copy** or a dry run. Choose **Review** for one pane and confirm, or repeat `--pane` for several changed handles. Revive opens each selected command in a new tab in the previous destination and leaves existing terminals alone. A previous ledger without per-pane decisions is reported as unverifiable.

```sh
orca-revive clone --from branch:main --to branch:feature --dry-run
orca-revive clone --from branch:main --to branch:feature --pane term_1 --dry-run
orca-revive clone --from branch:main --to branch:feature --pane term_1
```

## Shell Hooks

Run `orca-revive install` (or click **Install CLI & hook** in the **Setup** tab):

- **Zsh:** `${ZDOTDIR:-~}/.zshrc` — `preexec`/`precmd` hooks queuing boot relaunches via `print -z -- " <cmd>"`.
- **Bash:** `~/.bashrc` — `DEBUG` trap and `PROMPT_COMMAND`.
- **Fish:** `${XDG_CONFIG_HOME:-~/.config}/fish/config.fish` — `fish_preexec`, `fish_postexec`, and `fish_prompt`.

All three hooks are no-ops outside Orca terminals (`ORCA_TERMINAL_HANDLE` / `ORCA_PANE_KEY` unset) and ignore shutdown exit statuses `129` (SIGHUP), `137` (SIGKILL), and `143` (SIGTERM).

## Custom Agent Launchers (`[[agent_launchers]]`)

```toml
allowed_programs = ["claude-local"]

[[agent_launchers]]
agent = "claude"
executable = "claude-local"
match_env = { CLAUDE_CONFIG_DIR = "/absolute/path/to/.claude-local" }
```

Captured profile directories such as `CODEX_HOME` and `CLAUDE_CONFIG_DIR` are retained even when the session ID comes from arguments. Revive uses the explicit wrapper or a quoted provider-specific environment assignment when the native resume API cannot specify a profile. Paths in `match_env` must be absolute (no `~` or `$HOME`), the wrapper must be allowlisted, and ambiguous rules fail explicitly.

## Safety & Recovery Journal

Before sending any command or creating any terminal/worktree, **Revive** persists a `pending` entry in `~/.local/state/orca-revive/journal.json`. After each target succeeds or fails, the journal is updated and fsynced.

- If a target fails or the process stops mid-flight, `pending` stays set (`partial` or `in_progress`).
- Further `save` and `restore` operations refuse with `RecoveryPendingError` until you run:

```sh
orca-revive recovery inspect
orca-revive recovery acknowledge <generation>
```

Inspect the affected terminals and worktree first. The journal records a newly assigned worktree ID before the first tab is opened. Both the panel and `recovery inspect` show this destination if the copy stops. Each accepted send records its handle and persistent PTY ID together. A rejected send stops the operation. Remaining targets count as skipped in the result and remain planned in the journal.

Acknowledgement uses the same operation lock as restoration. It clears `pending` and records the incident in `acknowledgedHistory` without sending anything. Automatic recovery skips those targets for that snapshot, even after a daemon restart. To retry, preview and explicitly choose the affected panes. An automatic capture that retains the same session or command carries this block forward. A fresh manual save or a genuinely new session starts a new recovery decision.

## Publishing to GitHub & `orca.dev/plugins`

See [`RELEASING.md`](RELEASING.md) for the full catalog-lock, SemVer, and re-approval checklist.

1. Keep `"id": "revive"`, `"name": "Revive"`, and omit `"publisher"` in `orca-plugin.json` (complies with Orca's *No impersonation* review policy).
2. Push publicly to `https://github.com/ByBogon/orca-revive`.
3. Add the GitHub repository topic **`orca-plugin`**.
4. Tag and push a strictly newer `vX.Y.Z` release on `main` (never move or force-push an indexed tag).
5. Run `npm run release:check` and `npm run release-entry` to verify locked tag integrity and inspect the pinned commit/content hash entry.
