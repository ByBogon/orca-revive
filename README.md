<p align="center"><img src="assets/icon.webp" alt="Revive icon" width="96" /></p>

<h1 align="center">Revive</h1>

<p align="center"><b>Reboot it. Crash it. Restart the terminal daemon. It all comes back.</b></p>

<p align="center">
  <a href="https://github.com/ByBogon/orca-revive/actions/workflows/ci.yml"><img src="https://github.com/ByBogon/orca-revive/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/ByBogon/orca-revive/releases/latest"><img src="https://img.shields.io/github/v/release/ByBogon/orca-revive?label=release&color=0284c7" alt="Latest release" /></a>
  <a href="https://orca.dev/plugins/ByBogon/orca-revive"><img src="https://img.shields.io/badge/orca%20directory-listed-0284c7" alt="Orca Plugin Directory" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.15-339933.svg" alt="Node >= 22.15" />
  <img src="https://img.shields.io/badge/orca-%3E%3D1.4.259-0284c7.svg" alt="Orca >= 1.4.259" />
</p>

<p align="center">
  <img src="assets/cover.webp" alt="Revive sidebar panel showing saved terminal commands, exact AI agent resume decisions, named spaces, and recovery controls." width="900" />
</p>
<p align="center"><sub>Sample workspace and session data rendered by the Revive panel.</sub></p>

**Revive** (`orca-revive`) bridges the recovery gap in [Orca](https://orca.dev) when the terminal daemon (`pty-host`) stops or your machine reboots (see [`stablyai/orca#24152`](https://github.com/stablyai/orca/issues/24152)): Orca keeps tab layouts and scrollback, while **Revive** restores allowlisted CLI programs, working directories, named spaces, worktree clones, and exact AI coding agent conversations (`claude`, `codex`, `gemini`, `omp`, `pi`, `opencode`, `opencode2`, `copilot`, `cursor-agent`, `antigravity`, and custom wrapper launchers).

It ships as a **zero-dependency dual-surface package**:

- **Revive Orca Plugin** (`manifestVersion: 2`, `id: "revive"`, `trusted-worker` + build-less TSX `components` sidebar panel, status bar item, Command Palette commands, and `Mod+Alt+R` shortcut)
- **`orca-revive` CLI** (Node >= 22.15 native TypeScript execution, no build step or `node_modules`)
- **Shell Hooks** for **Zsh** (macOS default), **Bash**, and **Fish** (plus hookless live OS process-tree fallback via `ps`/`lsof`)

---

## Quick Start

### 1. Install the Orca plugin

After publishing, install **Revive** from the [Orca plugin directory](https://orca.dev/plugins/ByBogon/orca-revive) or via CLI:

```sh
orca plugin install ByBogon/orca-revive
# or from a Git URL:
orca plugin install https://github.com/ByBogon/orca-revive
```

*(Run once without `--approve` to review the exact [permissions](SECURITY.md) and fingerprint Orca prints, then re-run with `--approve <fingerprint>`.)*

> **Access note:** Revive runs locally as a `trusted-worker` (**Full access**) so it can inspect local terminal processes and send allowlisted relaunch commands. It makes **no network requests**, collects **no telemetry**, and does **not** request `terminal:read` (it never reads terminal scrollback or chat transcripts). See [`SECURITY.md`](SECURITY.md).

For local development from a clone:

```sh
orca plugin dev load /absolute/path/to/orca-revive
```

Open **Revive** in the right sidebar, or press **`Mod+Alt+R`** (`Cmd+Alt+R` on macOS, `Ctrl+Alt+R` elsewhere).

### 2. Install the CLI & shell hooks

Click **Install CLI & hook** on the **Setup** tab (or run `Revive: Install orca-revive CLI & Shell Hook`), or run:

```sh
npm link                      # or symlink ./bin/orca-revive.mjs to ~/.local/bin/orca-revive
orca-revive install --dry-run
orca-revive install           # detects zsh/bash/fish; asks y/N
```

### 3. Configure `~/.config/orca-revive/config.toml`

Copy [`config.example.toml`](config.example.toml) to `~/.config/orca-revive/config.toml`:

```toml
auto_save = true
auto_restore = true
retention = 10
match_program_basename = true
resume_agents = true
allowed_programs = ["ssh", "top", "tail", "claude", "codex", "omp"]
```

Everything defaults to **off** (`auto_save = false`, `auto_restore = false`, `allowed_programs = []`).

---

## Key Features

- **Hookless live process-tree capture:** Scans `orca-terminal-host` descendant shells and foreground process groups (`tpgid`) directly so even panes opened *before* installing shell hooks are captured and checked for idleness.
- **`ptyId`-first matching & daemon generation identity:** Tracks persistent `ptyId` ahead of transient runtime handles (`term_...`) and hashes `pty-host-v2.pid` + OS boot UUID (`kern.bootsessionuuid` / `/proc/sys/kernel/random/boot_id`) so UI reloads never double-relaunch. When `auto_restore = true`, the plugin worker automatically rehydrates eligible panes once per boot generation (after `settle_ms`, even in hookless shells) and records dual `ptyId` + `handle` claims so shell hooks and the worker never double-fire.
- **Duplicate running agent guard:** Checks live agent states, Orca Agent Session History (`running: true`), and foreground `argv` before resuming so Revive never double-starts an agent Orca already restored.
- **Allowlist & command safety:** Only executables in `allowed_programs` (or explicit `"*"`) relaunch; commands containing ASCII control characters or newlines are refused.
- **Exact AI agent session resumption & wrappers:** Resumes exact IDs via Orca live metadata, `argv`, hook records, unique `orca-history` matches, or strict unique session-file matching (`~/.claude`, `~/.codex`, `~/.omp/agent/sessions`). Custom wrappers are mapped via `[[agent_launchers]]` and reviewed flags via `[agent_extra_args]`.
- **Snapshot history, preview, and recovery journal:** Uses an exclusive PID-checked operation lock and persists every mutation in `journal.json`. Interrupted or partial restores block further saves/restores until explicitly acknowledged.
- **Named Spaces & Idempotent Worktree Clone:** Save a workspace as a reusable template (`space save|open`) or clone tabs, splits, folders, commands, and resumed agents into another worktree (`clone --dry-run`) without modifying the source.
- **One-click CLI & hook setup:** Symlink `~/.local/bin/orca-revive`, write starter `config.toml`, and configure shell hooks from the **Setup** tab or Command Palette.

## Screenshots

| Dark theme | Light theme |
| :---: | :---: |
| <img src="assets/screenshot-dark.webp" alt="Revive dark theme screenshot" width="440" /> | <img src="assets/screenshot-light.webp" alt="Revive light theme screenshot" width="440" /> |

<sub>Screenshots show sample workspace and session data from `src/panel.check.ts`.</sub>

## How it compares

| Capability | Orca built-in | `herdr-revive` | **Revive (`orca-revive`)** |
| --- | --- | --- | --- |
| Workspace layouts & folders | Yes | Yes | **Yes** |
| Relaunch ordinary CLI programs | No (notice only, PR #83394) | Allowlist | **Allowlist + control-char guard** |
| Hookless OS process capture | No | Kernel `tpgid` | **Kernel `tpgid` + whitelisted env hints** |
| Exact agent session resume | Native | 5 agents + wrappers | **10+ agents + OMP + wrappers + duplicate guard** |
| Snapshot history & preview | Basic | Yes | **Yes + click-to-focus live row** |
| Recovery journal & operation lock | No | Yes | **Yes (`journal.json` + PID lock)** |
| Named spaces & clone/migrate | No | TUI <-> App | **Named spaces + Worktree <-> Worktree** |
| Shell hooks | Orca wrappers | Bash & Fish | **Zsh, Bash & Fish** |
| Runtime | Built in | Rust binary | **Zero-dep Node >= 22.15 + Orca Plugin** |

## Requirements & Limits

- **Orca `1.4.259` or later** (desktop app; `manifestVersion: 2`, `pluginApi: 1`).
- **Node.js `22.15` or later** for the standalone `orca-revive` CLI and shell hooks (native TypeScript execution, zero runtime npm dependencies).
- **macOS and Linux local workspaces** for hookless OS process-tree inspection (`ps`, `lsof`, `sysctl` / `/proc/sys/kernel/random/boot_id`) and Zsh/Bash/Fish hooks. Remote SSH and WSL daemon process trees are not inspected directly.
- **Safe defaults & recovery lock:** `auto_save = false`, `auto_restore = false`, and `allowed_programs = []` by default. Any interrupted or failed restore leaves a pending entry in `journal.json` that blocks further saves/restores until explicitly acknowledged (`orca-revive recovery acknowledge <generation>` or **Acknowledge** in the panel).

[Guide](docs/GUIDE.md) · [Data Contracts](docs/CONTRACTS.md) · [Releasing](docs/RELEASING.md) · [AI Agent Guide](AGENTS.md) · [Security & Permissions](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

---

## 한국어 가이드

**Revive**(`orca-revive`)는 `stablyai/orca#24152` 이슈처럼 Orca 데몬(`pty-host`) 종료나 재부팅 이후 사라지는 실행 프로세스·작업 디렉터리·AI 에이전트 세션을 안전하게 복구하는 **Orca 플러그인 + `orca-revive` CLI + Zsh/Bash/Fish 쉘 훅** 패키지입니다.

- **쉘 훅 없이도 실시간 캡처:** `orca-terminal-host` 하위 쉘의 포그라운드 그룹(`tpgid`)과 화이트리스트 환경 변수만 읽어 이미 열려 있던 터미널 명령도 캡처합니다.
- **`ptyId` 우선 매칭 & 부팅 세대 구분:** 데몬 크래시/재부팅으로 런타임 핸들(`term_...`)이 바뀌어도 영속 `ptyId`로 정확히 매칭하며, 단순 UI 리로드에서는 중복 실행을 방지합니다. `auto_restore = true`일 때는 워커가 `settle_ms` 이후 쉘 훅이 없는 터미널까지 부트 세대당 1회 자동 복구하고, `ptyId`·`handle` 이중 claim을 기록해 쉘 훅과의 중복 실행을 막습니다.
- **중복 에이전트 방지 & 보안 기본값:** Orca가 이미 복원한 에이전트 세션은 `pane_busy`로 건너뛰고, 제어문자/줄바꿈이 포함된 명령은 차단합니다. 네트워크 요청, 텔레메트리, `terminal:read` 권한은 일체 사용하지 않습니다.
- **원클릭 CLI/훅 설치:** 패널의 **Setup** 탭 또는 `Revive: Install orca-revive CLI & Shell Hook` 명령으로 `~/.local/bin/orca-revive` 연결, 기본 설정 생성, 쉘 훅 설치를 한 번에 수행할 수 있습니다.

```sh
npm run typecheck && npm run validate && npm run check && npm test
```

## Credits & License

The allowlist, preview, and recovery-journal terminal resurrection workflow was inspired by [`cantona/herdr-revive`](https://github.com/cantona/herdr-revive) (Apache-2.0). **Revive** is an independent, from-scratch TypeScript implementation built for Orca's plugin API and `pty-host` architecture; it includes **no upstream source code** and is unaffiliated with and not endorsed by Herdr or Stably AI.

Licensed under [Apache-2.0](LICENSE).
