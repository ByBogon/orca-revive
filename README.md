<p align="center"><img src="assets/icon.webp" alt="Revive icon" width="96" /></p>

<h1 align="center">Revive</h1>

<p align="center"><b>Recover the terminal work still missing after a restart.</b></p>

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

Edit the file created by Setup, or start from [`config.example.toml`](config.example.toml). An explicit value wins over Orca Settings, including `false` and `[]`. The plugin can inherit omitted keys from Settings. The CLI and Unix shell hooks use the file and built-in defaults. Windows startup hooks also check the worker’s effective settings. The example below enables agent recovery and leaves ordinary commands off.

**[Restore CLI commands](docs/GUIDE.md#choose-what-may-run)** is off by default, even if an existing allowlist contains `*`. To rerun ordinary commands, choose **Orca Settings → Revive → Restore CLI commands** and list only trusted executables in **Allowed programs**. For the CLI or Unix hooks, set `restore_commands = true` in the file. Leave `auto_restore` off for manual recovery.

```toml
auto_save = true
interval_seconds = 900
auto_restore = true
retention = 10
match_program_basename = true
resume_agents = true
agent_restore_mode = "fallback"
allowed_programs = ["claude", "codex"]
```

Automatic saving and restoration default to **off**, with an empty program allowlist. When you turn on `auto_save`, the plugin checks for changes every `interval_seconds` (default 900). It also saves after terminal and workspace changes or agent status events settle. Unchanged automatic captures leave your snapshot history intact.

### 4. Review and restore individual panes

After **Save now**, read **Next start** to see automatic candidates, manual steps, sessions managed by Orca and blocked commands. Selecting an older snapshot changes the estimate without changing the automatic target. Revive checks the host, folder, branch and terminal again before sending. A changed branch requires an individual review.

**Restore** groups work by workspace. Check the missing, failed and unverified counts first. Expand **No action needed** to find programs already running, including in another tab. Choose a snapshot and check the panes you want. **Commands and reasons** shows the command for each eligible pane and explains why others are blocked. **Relaunch idle panes** sends commands to existing prompts. **Restore missing** creates only the selected missing tabs. Verify the commands and check for unsent input before confirming.

**Agent recovery** in Orca Settings defaults to **Fallback**. The worker waits for Orca at startup and rechecks the exact session before resuming it. Choose **Orca managed** to leave agents to Orca, or **Manual only** to require an individual pane selection. The matching TOML values are `"fallback"`, `"orca"` and `"manual"`. Setting `resume_agents = false` disables all Revive agent launches.

**Awaiting Enter** means a shell has queued input. Inspect that terminal before pressing Enter. **Unverified** means Revive sent a command but could not confirm the expected foreground program or session in the target terminal. Choose **Check again** to observe the launch without sending another command. **Focus pane** can take you to a match in another tab.

For dependent tasks, select the panes and choose **Run in stages**. Review and confirm each group separately. Check that your service is ready before starting its dependents. **Recent recoveries** shows the last 20 attempts.

For the CLI, take the saved handle from the preview. Repeat `--pane` to select multiple panes. Use the same snapshot ID for both calls if autosave is enabled.

```sh
orca-revive list
orca-revive status --snapshot SNAPSHOT_ID --json
orca-revive preview --snapshot SNAPSHOT_ID --rehydrate
orca-revive restore --snapshot SNAPSHOT_ID --rehydrate --pane term_1 --pane term_2
orca-revive recovery recheck --snapshot SNAPSHOT_ID --pane term_1 --json
orca-revive recovery history --json
```

### 5. Protect, compare and check saved work

Set `exclude_roots = ["/work/private"]` in your local TOML to omit a directory and its descendants from future capture. Check existing files separately. When an automatic capture loses all or at least half of a worktree’s commands (from four or more for a partial drop), Revive can protect one earlier snapshot for manual comparison.

Use **Pin snapshot** to keep a checkpoint outside the retention limit. Select **Compare snapshots** to review changes to panes, folders, commands, agent sessions and layouts. Comparison results omit command contents and session IDs. **Setup → Run diagnostics** checks local state without contacting Orca or changing files.

```sh
orca-revive doctor
orca-revive doctor --share --json  # review locally before copying
orca-revive pin SNAPSHOT_ID
orca-revive diff                   # previous save to latest
orca-revive diff FROM_ID TO_ID
orca-revive unpin SNAPSHOT_ID
orca-revive delete SNAPSHOT_ID --dry-run
```

If the latest record is damaged, status shows a warning and the last valid record when available. Automatic actions pause. Choose a valid ID explicitly for recovery or take a fresh manual snapshot. See the [guide](docs/GUIDE.md) for recovery, named spaces and worktree copies.

---

## Key Features

- **Hookless live process-tree capture:** Scans `orca-terminal-host` descendant shells and foreground process groups (`tpgid`) directly so even panes opened *before* installing shell hooks are captured and checked for idleness.
- **`ptyId`-first matching & daemon generation identity:** Tracks persistent `ptyId` ahead of transient runtime handles (`term_...`) and hashes `pty-host-v2.pid` + OS boot UUID (`kern.bootsessionuuid` / `/proc/sys/kernel/random/boot_id`) so UI reloads never double-relaunch. When `auto_restore = true`, the plugin worker automatically rehydrates eligible panes once per boot generation (after `settle_ms`, even in hookless shells) and records dual `ptyId` + `handle` claims so shell hooks and the worker never double-fire.
- **Duplicate prevention** checks live agent sessions, foreground programs and current shell hooks. An ordinary command is matched by worktree, folder, executable and full arguments. Different ports and separate worktrees can run independently.
- **Recovery verification** checks the target terminal after dispatch. Unverified attempts stay out of batch recovery. See [recovery modes and verification](docs/GUIDE.md#agent-recovery-and-verification).
- **Allowlist & command safety:** Ordinary commands require explicit opt-in and a matching allowlist entry. Commands containing ASCII control characters or newlines are refused.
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
| Shell hooks | Orca wrappers | Bash & Fish | **Zsh, Bash, Fish, PowerShell 7 and WSL2 guest hooks** |
| Runtime | Built in | Rust binary | **Zero-dep Node >= 22.15 + Orca Plugin** |

## Requirements & Limits

- **Orca `1.4.259` or later** (desktop app; `manifestVersion: 2`, `pluginApi: 1`).
- **Node.js `22.15` or later** for the standalone `orca-revive` CLI and shell hooks (native TypeScript execution, zero runtime npm dependencies).
- **macOS and Linux local workspaces** for hookless OS process-tree inspection (`ps`, `lsof`, `sysctl` / `/proc/sys/kernel/random/boot_id`) and Zsh/Bash/Fish hooks. Remote SSH and WSL daemon process trees are not inspected directly.
- **Native Windows** supports [automatic recovery at the first empty PowerShell 7 prompt](docs/GUIDE.md#windows-automatic-recovery). Choose **Setup → Install PowerShell 7 hook**, enable **Auto restore** and list trusted programs. Enable **Restore CLI commands** to rerun ordinary commands. Save a running command in a new local Orca pane. Recovery requires the Revive worker, PSReadLine, `node.exe` and the Orca CLI. The [manual input helper](docs/GUIDE.md#powershell-7-manual-input) remains available.
- **[WSL2 on Windows](docs/GUIDE.md#wsl2-automatic-recovery)** supports Bash, Zsh and Fish. In **Setup → WSL2 startup**, select a trusted distribution and shell, review the profile path and install the hook. For a stopped guest, choose **Start and inspect** first. Windows Node.js and WSL interop are required. To recover an ordinary program, allow it, enable **Restore CLI commands** and **Auto restore**, then save it in a new guest pane. Use **Refresh WSL** to see the last startup result for that hook. CMD, Windows PowerShell 5.1, WSL1 and SSH panes are unsupported.
- **Safe defaults & recovery lock:** `auto_save = false`, `auto_restore = false`, `restore_commands = false` and `allowed_programs = []` by default. Any interrupted or failed restore leaves a pending entry in `journal.json` that blocks further saves/restores until explicitly acknowledged (`orca-revive recovery acknowledge <generation>` or **Acknowledge** in the panel).

[Guide](docs/GUIDE.md) · [Data Contracts](docs/CONTRACTS.md) · [Releasing](docs/RELEASING.md) · [AI Agent Guide](AGENTS.md) · [Security & Permissions](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

---

## 한국어 가이드

**Revive**(`orca-revive`)는 `stablyai/orca#24152` 이슈처럼 Orca 데몬(`pty-host`) 종료나 재부팅 이후 사라지는 실행 프로세스·작업 디렉터리·AI 에이전트 세션을 안전하게 복구하는 **Orca 플러그인 + `orca-revive` CLI + Zsh/Bash/Fish 쉘 훅** 패키지입니다.

- **설정 우선순위**는 파일에 명시한 값이 가장 높습니다. `false`와 빈 목록도 그대로 적용합니다. 플러그인은 생략된 항목을 Orca 설정에서 가져옵니다. CLI와 Unix 셸 훅은 파일과 기본값을 사용하고, Windows 시작 훅은 워커의 승인도 받아야 합니다.
- **일반 CLI 명령 재실행은 기본적으로 꺼져 있습니다.** 기존 허용 목록에 `*`가 있어도 실행되지 않습니다. 사용하려면 **Orca 설정 → Revive → Restore CLI commands**를 켜고 **Allowed programs**에 신뢰하는 실행 파일만 지정하세요. CLI와 Unix 셸 훅에서는 `config.toml`의 `restore_commands = true`가 필요합니다. 명령 재실행을 꺼도 스냅샷에 명령과 인수가 저장될 수 있습니다.
- **에이전트 복구**의 기본 모드인 `fallback`은 Orca가 먼저 복구할 시간을 준 뒤 같은 세션이 실행 중인지 다시 확인합니다. Orca에 모두 맡기려면 `agent_restore_mode = "orca"`, 직접 고른 창만 복구하려면 `"manual"`로 설정하세요.
- **복구 결과**는 워크스페이스별로 확인하세요. **Awaiting Enter**는 셸에 명령을 입력해 둔 상태이고, **Unverified**는 실행을 확인하지 못한 상태입니다. 먼저 **Focus pane**으로 해당 창을 확인하세요. 같은 워크트리의 다른 탭에서 이미 같은 경로와 인자로 실행 중인 명령은 건너뜁니다.
- **재시작 전**에는 **Next start**에서 자동 복구 후보와 조치가 필요한 창을 확인하세요. **Check again**은 명령을 재전송하지 않습니다. **Run in stages**에서 최대 다섯 묶음으로 나누면 각 단계마다 직접 확인한 뒤 실행합니다.
- **저장 제외**는 로컬 설정의 `exclude_roots`에 절대 경로를 지정하세요. 기존 파일은 직접 검토해야 합니다. 최근 복구 20건은 **Recent recoveries**에서, 공유할 수 있는 진단 요약은 **Setup → Shareable summary**에서 확인하세요.
- **Windows**에서는 [PowerShell 7 자동 복원](docs/GUIDE.md#windows-automatic-recovery)을 지원합니다. **Setup → Install PowerShell 7 hook**을 누르고 일반 명령을 자동으로 복구하려면 **Restore CLI commands**와 **Auto restore**를 켠 뒤 허용할 프로그램을 지정하세요. 새 로컬 PowerShell 7 창에서 명령을 실행한 상태로 저장하면 다음 시작 때 같은 탭과 분할 창의 첫 빈 프롬프트에서 한 번만 복원합니다.
- **[WSL2 자동 복원](docs/GUIDE.md#wsl2-automatic-recovery)**은 Bash·Zsh·Fish를 지원합니다. **Setup → WSL2 startup**에서 신뢰하는 배포판을 선택하세요. 중지된 배포판은 **Start and inspect**를 눌러 시작합니다. 셸과 프로필 경로를 확인한 뒤 **Install**을 누르세요. Windows용 Node.js와 WSL 상호 운용 기능이 필요합니다. 일반 명령을 자동으로 복구하려면 **Restore CLI commands**와 **Auto restore**를 켜고 프로그램을 허용한 뒤 새 WSL2 창에서 실행 중인 명령을 저장하세요. Orca가 같은 창을 다시 열 때 복원합니다. **Refresh WSL**을 누르면 선택한 셸의 최근 복원 결과와 건너뛴 이유를 확인할 수 있습니다. CMD, Windows PowerShell 5.1, WSL1, SSH에서는 실행하지 않습니다.
- **고정과 비교**는 Restore에서 이용할 수 있습니다. **Pin snapshot**으로 고정하면 일반 보관 한도와 별개로 유지됩니다. 삭제하려면 먼저 고정을 해제하세요. `orca-revive diff`는 최근 두 스냅샷을 비교하고 `orca-revive diff 이전ID 이후ID`는 지정한 두 시점을 비교합니다.
- **환경 진단**은 Setup의 **Run diagnostics** 또는 `orca-revive doctor --json`으로 실행합니다. 파일을 수정하거나 Orca에 접속하지 않습니다. 최신 저장본이 손상되면 경고와 함께 마지막 정상본을 표시하고 자동 실행을 멈춥니다. 정상본 ID를 직접 선택하거나 수동으로 새로 저장하세요.
- **선택 복구**는 **Restore**에서 스냅샷과 터미널을 고른 뒤 **Commands and reasons**로 실행 명령과 제외 사유를 확인하세요. **Relaunch idle panes**는 비어 있는 기존 셸에만 명령을 보내고 **Restore missing**은 사라진 터미널만 새 탭으로 엽니다. CLI에서는 `--pane term_1 --pane term_2`처럼 여러 번 지정할 수 있습니다.
- **자동 저장**은 기본적으로 꺼져 있습니다. `auto_save = true`로 켜면 터미널 추가·삭제와 워크스페이스·에이전트 상태 변경을 감지하고, `interval_seconds`마다 일반 명령 변경도 확인합니다. 기본 주기는 900초이며 변경이 없으면 저장하지 않습니다.
- **워크트리 복제** 시 원본 내부 폴더는 대상의 같은 상대 경로로 옮겨 실행합니다. 외부 폴더는 안내 후 빈 셸을 엽니다. 명령 인자에 직접 적힌 경로는 바뀌지 않으므로 복제 계획을 먼저 확인하세요. 이전에 빈 셸로 열었던 명령이 새로 허용되면 변경된 창만 골라 새 탭으로 열 수 있습니다.
- **복구 중단** 시 `orca-revive recovery inspect`로 기록을 확인하고 **Acknowledge without retry**로 보류 상태를 해제하세요. 자동 저장으로 이어진 같은 명령이나 세션도 자동 재시도하지 않습니다. 다시 실행하려면 패널에서 **Manual retry**로 표시된 창을 직접 선택하세요.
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
