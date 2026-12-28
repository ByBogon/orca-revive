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

## Choose what may run

**Restore CLI commands** is off by default, including after an upgrade. This blocks ordinary command replay during automatic and manual recovery, shell startup, staged restores, named spaces and worktree copies. The PowerShell input helper also leaves the prompt alone. You can still save and compare snapshots. Copies can still open blank shells. Exact agent sessions follow **Agent recovery** and **Resume agents**.

| Goal | Restore CLI commands | Auto restore |
| --- | --- | --- |
| Keep ordinary commands off | Off | Either |
| Review and run allowed commands manually on supported terminals | On | Off |
| Recover allowed commands at startup on a matching idle pane | On | On |

In **Orca Settings → Revive**, list exact trusted executables in **Allowed programs** before enabling command replay. A runner like `npm` can execute scripts in the current checkout. Review the saved arguments and the project before opting in. An empty list prevents launches. Selecting a pane or using `--yes` never overrides this policy.

For the standalone CLI and Unix shell hooks, use `config.toml`. An explicit value, including `false`, overrides the corresponding Orca setting. Remove or comment out the key to let the plugin follow Orca Settings. Use **Setup → Configuration** to see which values the worker uses. Windows startup hooks also require authorization from that worker.

## Before restarting

Save a snapshot and open **Next start** or run `orca-revive status --json`. Each saved job appears once. Empty shells do not count. The estimate uses your current policy and available destinations, even if the job is running now. A candidate still needs an idle, matching pane after restart. Choose the blocked count to review the reason and next step. `status --snapshot ID` inspects a retained selection without making it the startup snapshot.

**Setup** shows platform support. Live shell recovery requires local macOS or Linux, Zsh, Bash or Fish, and a verified host and location. If the branch changed, review both names and select that pane individually. For a moved worktree, review a destination in **Worktree Clone**. Revive never changes branches as part of recovery. A changed destination, PTY or boot invalidates prior approval.

To omit private projects, set `exclude_roots` in your local `config.toml`.

```toml
exclude_roots = ["/work/private", "/work/client data"]
```

Use existing absolute directories. Revive checks both path components and real paths. With rules enabled, an unresolvable root or unknown working directory can prevent capture. Check the excluded and unknown counts in status. Partial workspace layouts are dropped. The rules cover future saves, hooks, session caches, spaces and reuse of saved commands. Review older files separately. Removing a rule can make old commands eligible again.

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

`resume_agents = false` always leaves agents to Orca. The allowlist and exact session ID checks apply in every mode. Unix hooks leave agent recovery to the worker. Windows hooks wait for its authorization before resuming an agent. An unavailable or incomplete live agent list blocks agent recovery until the host can be checked again.

Revive checks for the same ordinary command in other terminals of the destination worktree. It compares the absolute working directory, executable and full arguments. A different folder or port remains eligible. Shell expressions require matching text. A duplicate in the same plan runs at most once, preferring an existing eligible pane. When copying, the check uses the destination folder. Missing process metadata, aliases, shell functions and wrappers can prevent an exact match.

After sending commands or opening tabs, the worker and CLI check for the expected foreground command or agent session in the intended terminal. The group shares one `timeout_ms` observation window (5000 by default, maximum 10000). With `0`, launches stay unverified. Checks stop early if the host cannot supply evidence. A verified process can still exit later. A brief command that finishes before observation can remain unverified.

- **Awaiting Enter** means Zsh or Fish received a command for the input line. Inspect the line there. Press Enter to run it or clear the text and submit an empty line, then refresh. Bash starts its command directly. Older installed hooks can be refreshed with `orca-revive install` after reviewing `--dry-run`.
- **Unverified** means Revive could not verify the accepted launch. Inspect the terminal first. Choose its individual row or use `--pane` to retry deliberately.
- **Failed** can indicate an explicit refusal or a nonzero shell exit observed after a send. Inspect the recovery record before acknowledging it. Acknowledgement sends nothing.

## Check a slow launch

Choose **Check again** on an unverified row or run `orca-revive recovery recheck --snapshot ID --pane HANDLE --json`. This takes a fresh observation without opening a terminal, sending input or changing the journal. A matching PTY can keep its identity across a handle change. **Focus pane** opens a matching tab when available. A stale result means the snapshot, boot or attempt changed. Inspect the latest state. A timeout leaves the launch unverified.

Expand **Recent recoveries** or run `orca-revive recovery history --json` to see up to 20 operation summaries. An acknowledgment updates the same attempt. Rechecking leaves the historical counts unchanged. An interrupted operation still requires explicit acknowledgment.

## Run dependent tasks in stages

You choose the order and confirm each group. Revive can verify that a command started. Only you or the service can confirm that it is ready for the next group.

1. Select the API and web panes in **Restore** and choose **Run in stages**.
2. Assign them to separate groups in order. Use up to five groups. Relaunches in existing panes and newly created terminals need separate groups.
3. Choose **Review stage 1**. Verify its commands and destinations, then confirm that stage. Inspect service readiness yourself. Verification only identifies a running program or session.
4. Resolve any uncertainty with **Check again** or explicitly **Exclude unverified** before reviewing the next stage. No group starts by itself. A failed recovery with a pending journal stops the plan.

**Cancel stages** drops the remaining draft and leaves open terminals alone. Switching tabs, changing snapshots, restarting or closing the panel also discards it.

## Keeping and comparing snapshots

Choosing a snapshot changes what you see. To keep it on disk, choose **Pin snapshot**. Revive keeps the newest `retention` ordinary snapshots, any pins and at most one automatically protected snapshot. **Unpin snapshot** makes it eligible for deletion, including pruning on the next save. You can preview deletion without changing anything.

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

Use **Load older snapshots** for each additional 20 entries. `orca-revive list --json` still returns the entire valid history.

An automatic save can protect the previous snapshot if a worktree goes from one or more commands or exact sessions to zero, or from at least four to half or fewer. A manual save and newly excluded jobs do not trigger protection. Further drops preserve the first protected copy. Compare or select that copy manually. The new capture remains the startup target. Pinning the protected copy converts it to a regular pin. **Release protection** or `orca-revive snapshot release ID --yes` makes the copy eligible for later pruning and leaves the file in place.

## Checking setup and damaged state

Use **Setup → Shareable summary** or `orca-revive doctor --share --json` to review diagnostic codes, environment support and the latest recovery counts locally. Copy the summary yourself after review. Ordinary diagnostics include more detail and can contain paths.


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

## Windows automatic recovery

Use a native **PowerShell 7** terminal in a local Orca workspace with PSReadLine, Node.js 22.15+ and the Orca CLI. Keep the Revive plugin enabled. The first prompt needs a running worker to check the live pane and your current settings.

1. In **Revive → Setup**, check the profile path and choose **Install PowerShell 7 hook**. This adds one marked block to `$PROFILE.CurrentUserCurrentHost`. Revive leaves the execution policy unchanged and refuses signed or non-UTF-8 profiles.
2. In Orca's Revive settings, list trusted executables under **Allowed programs**. Enable **Restore CLI commands** for ordinary programs and **Auto restore** for startup. Match the program name as typed, including an explicit `.exe` or `.cmd` suffix. Each explicit `config.toml` value takes precedence over the matching Orca setting.
3. Open a **new** PowerShell 7 pane. Start a simple external program, for example `npm run dev`. Choose **Save now** while it runs or enable **Auto save**. Review **Next start** before closing Orca.
4. On a new terminal-host generation, Orca must reopen the same workspace, tab and split. Revive checks the local host, branch, directory, current terminal and running sessions. An eligible program starts once in its saved folder. A surviving process or a new unrelated tab does not need a relaunch.

The first empty prompt waits up to 12 seconds for a matching worker response, including `settle_ms`. Typing, redirected input, a missing profile, a disconnected terminal, conflicting identities or an interrupted recovery skip startup. Revive cannot inspect arbitrary Windows processes. Duplicate checks use Orca sessions, current hooks and the recovery journal. Agent fallback requires an exact saved session ID and an allowed launcher. CMD, Windows PowerShell 5.1, WSL and remote terminals are outside this path.

From a trusted checkout, you can also preview, install or remove the block with the CLI. The profile points at that checkout's CLI, so keep the folder in place. To use a redirected profile, set `ORCA_REVIVE_PWSH_PROFILE` to its absolute `.ps1` path in both environments.

```powershell
node .\bin\orca-revive.mjs install --shell pwsh --dry-run
node .\bin\orca-revive.mjs install --shell pwsh
node .\bin\orca-revive.mjs uninstall --shell pwsh
```

Use **Setup → Run diagnostics** to check the CLI and profile. If Orca starts PowerShell with `-NoProfile` or your policy prevents the profile from loading, automatic recovery stays inactive.

## WSL2 automatic recovery

Use Windows Orca with Revive enabled, the local Orca CLI, Windows Node.js 22.15+ and a trusted WSL2 distribution with Windows interop enabled. The guest needs `/bin/bash` and the selected interactive shell. It uses the Windows copy of Node.js and the same Revive configuration, state and journal as the plugin.

1. Open **Revive → Setup → WSL2 startup**. Revive lists installed WSL2 distributions and checks one running guest, preferring the default. Select your distribution. A stopped guest stays stopped until you choose **Start and inspect**.
2. Check **Connected**, the Linux UID and the profile path. Under **Guest shell**, select Bash, Zsh or Fish and choose **Install** for that shell. This adds a marked block to `.bashrc`, `.zshrc` or `.config/fish/config.fish`. If a Linux Revive hook already owns the profile, remove it with the guest CLI before switching. Repeat for other shells as needed. Choose **Update** if Revive or Windows Node.js moves.
3. List trusted guest executables under **Allowed programs**. Enable **Restore CLI commands** for ordinary programs and **Auto restore** for startup. A value explicitly set in `config.toml` overrides the corresponding Orca setting. Agent sessions also require agent recovery, fallback mode, an allowed launcher and an exact session ID.
4. Open a **new** WSL2 pane in Orca, run a simple external program such as `npm run dev` and select **Save now** while it runs. Optionally enable **Auto save**. After a terminal-host or guest restart, let Orca reopen the same workspace, tab and split in the same distribution. Leave the first prompt empty. Revive waits up to 12 seconds for the worker and checks the original working directory inside the guest before running the program.

The hook runs inside the guest. Revive does not start a stopped distribution in the background or type a command into an existing prompt. It accepts a local Orca pane using a Windows drive mounted at `/mnt/<drive>`, a matching WSL UNC path or an Orca WSL host with verified distribution metadata. An unverified runtime, SSH, WSL1, missing terminal handle, changed branch or conflicting pane skips recovery. Bash uses the existing preexec integration when present. With a standalone Bash hook use Bash 5.1+ with history enabled and no competing DEBUG trap. Pipelines, redirections, command substitutions, aliases and shell functions are outside the supported command format.

When `exclude_roots` is configured, Revive checks the workspace and current directory in Windows before saving a command. Unverifiable paths are skipped. Offline previews can check mounted drives directly. They hide guest-only directories when applying exclusions would require opening a WSL share.

### Check a WSL2 startup

Choose **Refresh WSL** to check the selected distribution. Revive tests Windows Node.js through interop and checks for `stty`, which protects pending keyboard input. The selected installed shell shows the last startup result and time if its hook reached Windows. If there is no result, open a fresh interactive guest pane and check that the profile loaded and the Windows drive is mounted.

- If the pane did not match, reopen the original tab and split in the saved workspace.
- If a program was denied, review **Allowed programs** and explicit `config.toml` values.
- If input was pending, finish or clear your input and check the pane. A launch already reserved for this boot remains reserved. Revive never retries at a later prompt.
- If recovery is pending, inspect the journal and affected panes before acknowledging anything.

**Run diagnostics** and Windows `doctor` list running and installed WSL2 counts and the most recent startup across hooks. They leave stopped guests alone. The shared report includes only the ID and level of these checks.

### Remove a hook or use the Windows CLI

To remove a hook, choose its distribution and shell, select **Remove** and reopen the shell. Snapshots and the journal remain available. From a trusted checkout you can also use Windows PowerShell. Replace `Ubuntu` and `bash` with your distribution and shell. Even a preview starts the selected guest.

```powershell
node .\bin\orca-revive.mjs install --wsl Ubuntu --shell bash --dry-run
node .\bin\orca-revive.mjs install --wsl Ubuntu --shell bash
node .\bin\orca-revive.mjs uninstall --wsl Ubuntu --shell bash
```

## PowerShell 7 manual input

This experimental helper uses PSReadLine in the current session only. It leaves your profile untouched. Set `restore_commands = true` and list the trusted executable in `allowed_programs` in `config.toml`. Start in the saved working directory. From a trusted local checkout, load the generated function using an absolute path to the CLI.

```powershell
$ReviveCli = 'C:\tools\orca-revive\bin\orca-revive.mjs'
$ReviveInit = node $ReviveCli init pwsh
if ($LASTEXITCODE -eq 0) { . ([scriptblock]::Create(($ReviveInit -join [Environment]::NewLine))) }
Set-ReviveInput -Snapshot SNAPSHOT_ID -Pane term_1
```

At an empty prompt, press **Ctrl+X**, then **Ctrl+R**. Inspect the inserted arguments and press **Enter** to run or **Ctrl+C** to cancel. Each selection is single-use. The helper refuses a conflicting key binding, an occupied prompt, shell chains, agents, excluded paths and unapproved programs. It does not detect running jobs on Windows. Check the destination and existing processes yourself.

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
