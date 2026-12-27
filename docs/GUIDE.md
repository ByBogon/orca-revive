# Revive (`orca-revive`) Guide

## Architecture

`orca-revive` keeps a single shared TypeScript core engine in `src/core/` with zero runtime npm dependencies:

- **`src/core/toml.ts`**: Strict zero-dependency TOML parser/formatter rejecting unknown keys, invalid types, symlinked `config.toml` files, forbidden session/prompt flags in `[agent_extra_args]`, and non-absolute or ambiguous `[[agent_launchers]]` rules.
- **`src/core/storage.ts`**: Atomic JSON persistence (`temp -> fsync -> rename`), exclusive PID-checked operation locks (`operation.lock`), retained snapshot store, synced recovery journal (`journal.json`), named spaces (`spaces/`), hook state (`panes/`), and clone ledger (`migrated.json`).
- **`src/core/agents.ts`**: Agent identification (including `agy` ↔ `antigravity` mapping), control-character validation (`hasControlCharacters`), exact session-ID extraction (`orca-live`, `argv`, `hook`, unique `orca-history`, open-FD `.jsonl` inspection via `lsof -Fn` / `/proc/<pid>/fd`, and strict unique timestamp-window checks across `~/.claude`, `~/.codex`, `~/.omp/agent/sessions`, and `~/.pi/agent/sessions`), wrapper launcher matching, allowlist enforcement, and shell-quoted resume command generation.
- **`src/core/capture.ts`**: Hookless OS process-tree inspection (`analyzeProcessTree` / `inspectLiveOrcaProcesses` reading `tpgid`, `tty`, whitelisted non-secret env hints, `cwd`s, and batched `ps lstart` foreground start times), `ptyId`-first previous-pane lookup, raw launch prompt/flag scrubbing for recognized agent executables, autosave agent-session retention, and startup shell-init protection.
- **`src/core/restore.ts`**: Pure `previewRestore` classifier (`ptyId`-first matching, `tpgid` busy check, duplicate running agent suppression, control-character rejection, and raw launch replay refusal when a recognized agent's `sessionId` is unavailable), journaled `runRestore` executor (`rehydrate`, `restore`, `recreate`), Named Space materialization, and idempotent worktree clone/migration.
- **`src/core/hooks.ts`**: Idempotent `# >>> orca-revive >>>` rc-file installer/uninstaller and `zsh`/`bash`/`fish` init scripts passing `--pty-id` / `--pane-key` with shutdown exit-code guards (`129`, `137`, `143`).
- **`src/core/install-cli.ts`**: Safe symlink installer (`~/.local/bin/orca-revive`), non-clobbering starter `config.toml` creator, and rc hook installer shared by the panel and palette command.
- **`src/worker.ts` & `src/panel.tsx`**: **Revive** `trusted-worker` plugin (opportunistic `orca` CLI enrichment for `ptyId` and `visualLayouts`, `splitTerminal` with `terminal.create` fallback, and once-per-boot `auto_restore` after `settle_ms`) and build-less TSX `components` panel with click-to-focus live rows (`terminal.focus`) and one-click CLI/hook setup.
- **`bin/orca-revive.mjs` & `src/cli/main.ts`**: Native Node >= 22.15 CLI entrypoint using `node:module` `registerHooks` to resolve extensionless relative `.ts` imports without a build step.

## Daemon Boot Generation & `ptyId` Matching

When Orca's UI reloads while `pty-host` stays alive, `resolveDaemonGenerationId()` hashes `<platform>:<bootId>:<ptyHostPid>:<startedAtMs>` into a stable `daemon-v1:<sha256>` ID so boot claims stay valid and nothing relaunches twice. When `pty-host` crashes or the OS reboots, the generation ID changes and `ptyId` (`<worktreeId>@@<hash>`) matches each saved pane to its fresh runtime handle (`term_...`).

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

Paths in `match_env` must be absolute (no `~` or `$HOME`), the wrapper must be allowlisted, and ambiguous rules fail explicitly.

## Safety & Recovery Journal

Before sending any command or creating any terminal/worktree, **Revive** persists a `pending` entry in `~/.local/state/orca-revive/journal.json`. After each target succeeds or fails, the journal is updated and fsynced.

- If a target fails or the process stops mid-flight, `pending` stays set (`partial` or `in_progress`).
- Further `save` and `restore` operations refuse with `RecoveryPendingError` until you run:

```sh
orca-revive recovery inspect
orca-revive recovery acknowledge <generation>
```

Acknowledging clears `pending` and records the incident in `acknowledgedHistory` **without** replaying commands.

## Publishing to GitHub & `orca.dev/plugins`

See [`RELEASING.md`](RELEASING.md) for the full catalog-lock, SemVer, and re-approval checklist.

1. Keep `"id": "revive"`, `"name": "Revive"`, and omit `"publisher"` in `orca-plugin.json` (complies with Orca's *No impersonation* review policy).
2. Push publicly to `https://github.com/ByBogon/orca-revive`.
3. Add the GitHub repository topic **`orca-plugin`**.
4. Tag and push a strictly newer `vX.Y.Z` release on `main` (never move or force-push an indexed tag).
5. Run `npm run release:check` and `npm run release-entry` to verify locked tag integrity and inspect the pinned commit/content hash entry.
