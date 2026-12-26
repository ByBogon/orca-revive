# Changelog

All notable changes to this project will be documented in this file.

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
