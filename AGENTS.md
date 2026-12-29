# AI Agent Instructions (`orca-revive`)

Follow these rules whenever modifying **Revive** (`ByBogon/orca-revive`). Orca's official plugin publishing, catalog lock, and version-bump rules live in [`docs/RELEASING.md`](docs/RELEASING.md) — read it before proposing or cutting any release/tag.

## Architecture

- Zero-dependency dual-surface package:
  - **Orca Plugin:** `orca-plugin.json` (`manifestVersion: 2`, `execution: "trusted-worker"`, `pluginApi: 1`) + `src/worker.ts` + build-less TSX `components` panel `src/panel.tsx` (shared contract in `src/protocol.ts`).
  - **CLI & Shell Hooks:** `bin/orca-revive.mjs` -> `src/cli/main.ts` running natively on Node.js `>=22.15` (with `--experimental-strip-types` fallback for `22.15.0`–`22.17.x`) + Zsh/Bash/Fish hooks in `src/core/hooks.ts`.
  - **Shared Core Engine:** `src/core/*` (`types`, `paths`, `toml`, `storage`, `agents`, `capture`, `restore`, `hooks`, `install-cli`, `engine`).

## Non-Negotiable Invariants

1. **Zero runtime npm dependencies:** `package.json` must not declare `dependencies`, `peerDependencies`, or `optionalDependencies`.
2. **Erasable TypeScript syntax only:** In runtime files under `src/` and `bin/`, do not use `enum`, runtime `namespace`, or constructor parameter properties (`constructor(private x: ...)`). Node's native type stripping requires erasable syntax.
3. **Orca manifest & listing policy:**
   - Keep `manifestVersion: 2`.
   - Omit deprecated `publisher` (Orca derives publisher from repository owner).
   - Never start `id` with `orca-` or `name` with `Orca` (reserved for official plugins).
   - Never request `terminal:read` (no scrollback/transcript reading).
   - Document every `capabilities[].kind` verbatim in [`SECURITY.md`](SECURITY.md).
4. **Offline & privacy guarantees:**
   - Zero network/telemetry calls in runtime code (`fetch`, `node:http`, `node:https`, `node:http2`, `node:net`, `node:tls`, `node:dgram`, `node:dns` are forbidden).
   - Never commit hardcoded personal home paths, tokens, symlinks, or non-WebP binary files.
   - Keep `assets/icon.webp` ≤ 256 KB, `assets/cover.webp` ≤ 1024 KB, screenshots ≤ 1536 KB.
5. **Safety defaults & test isolation:**
   - Default config stays `auto_save = false`, `auto_restore = false`, `allowed_programs = []`.
   - Never silently retry an interrupted recovery in `journal.json`.
   - Tests and `src/panel.check.ts` must use temp dirs / fixtures only — never touch real user dotfiles (`~/.zshrc`, `~/.bashrc`, `~/.config/orca-revive`, `~/.local/state/orca-revive`, `~/.local/bin/orca-revive`).

## Releases, Tags & Re-Approval

- Pushing to `main` without a new `vX.Y.Z` tag changes nothing on `orca.dev/plugins` or in user installs.
- Only cut a new tag when shipping changes to installable files (`orca-plugin.json`, `assets/**`, `bin/**`, `src/**` excluding tests/checks). Never tag or push unless asked.
- **Never delete, move, or force-push an indexed tag** (currently locked: `v0.1.0` -> `af101e974fac1026f04e0560503791720a60c4cb`, `v0.2.0` -> `d4496b387100e3203466ec7b8e8d2a0b8ee51d4e`, `v0.2.1` -> `385b3e3b34b276c2a4a20a796ec40f4fa6171d74`, `v0.3.0` -> `0b364edbece84f6e5bed9fbdc412b6075784778e`, `v0.4.0` -> `10ac80cbce95292a8017ac1abe5262acb766991a`, `v0.5.0` -> `b3617d3fe35471dd4f2781011b4b2d0c8b0d2021`, `v0.6.0` -> `6bf4009e0c839e80cc1fd7c8d10e55f9ce326702`, `v0.6.1` -> `6e858aa377a476a12e1e01ed497d4f2b9676f8f4`, `v0.6.2` -> `74399254b30c02b3cbd8981f5c3b834392a4b8ec`).
- Keep all 5 version locations synchronized: `orca-plugin.json`, `package.json`, `bin/orca-revive.mjs`, `src/cli/main.ts`, and `CHANGELOG.md`.
- Avoid unnecessary changes to `capabilities`, `execution`, or `contributes.{commands,keybindings,panels,events,settings,vmRecipes}`, which can trigger Orca re-approval prompts on update.

## Required Checks Before Finishing

```sh
npm run hygiene        # 5-way version sync, manifest/policy, erasable TS, offline/privacy, links, TOML
npm run release:check  # Locked tag integrity, SemVer monotonicity, runtime diff & re-approval report
npm run typecheck      # tsc -p . --noEmit
npm run validate       # orca plugin validate . --json
npm run check          # orca plugin check . --json
npm test               # orca plugin test . --json && CLI smoke test
```

## Git Commit Conventions

- All commit messages in English: `<type>: <summary <= 50 chars>` with an English body explaining *why* (no footers/trailers).
- Stage files explicitly (`git add <file>...`), never `git add .` or `git add -A`.
