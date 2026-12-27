# Contributing

Thank you for your interest in **orca-revive**!

## Design Principles

- **Zero runtime npm dependencies:** Keep the plugin and CLI self-contained on Node.js `>=22.15` built-ins and Orca's plugin APIs.
- **Erasable TypeScript syntax:** Avoid `enum`, `namespace` in runtime code, and constructor parameter properties so Node's native TypeScript stripping runs `src/cli/main.ts` without a build step.
- **Strict safety defaults:** Keep `auto_save = false`, `auto_restore = false`, and `allowed_programs = []` by default. Never silently retry interrupted mutations.
- **Fixture isolation:** Tests and `src/panel.check.ts` scenarios must never touch real user dotfiles (`~/.zshrc`, `~/.config/orca-revive`, `~/.local/state/orca-revive`) or live Orca sessions.

## Local Checks

See [`AGENTS.md`](AGENTS.md) for AI-agent invariants and [`docs/RELEASING.md`](docs/RELEASING.md) for Orca's official tagging and catalog-lock rules.

```sh
npm run hygiene       # 5-way version sync, manifest/policy, erasable TS, offline/privacy, links, TOML
npm run release:check # Locked tag integrity, SemVer monotonicity, runtime diff & re-approval report
npm run typecheck     # tsc -p . --noEmit
npm run validate      # orca plugin validate . --json
npm run check         # orca plugin check . --json
npm test              # orca plugin test . --json && CLI smoke test
npm run inspect       # orca plugin inspect . --json
```

## Regenerating Marketplace Assets

```sh
node .github/art/generate-assets.mjs
```

Images must stay static, honest, free of personal data, and within Orca's catalog size limits (`icon.webp` ≤ 256 KB, `cover.webp` ≤ 1024 KB, `screenshots` ≤ 1536 KB).

## Issues & Pull Requests

- Use the YAML Issue Forms for bugs and feature requests, and redact any real paths, prompts, tokens, or transcripts before posting logs or screenshots. Report security issues privately as described in [`SECURITY.md`](SECURITY.md).
- Branch from `main`, keep each pull request focused on one topic, add or update tests for behavior changes, and fill in the PR template checklist. Any new `orca-plugin.json` capability must be justified in `SECURITY.md`.

## Forks

**orca-revive** is Apache-2.0 licensed. If you publish a fork as an Orca plugin, choose a distinct `id` and `name` in `orca-plugin.json` so it does not collide with **Revive** in the community directory.

## Releases

Each release is a `vX.Y.Z` tag on `main` whose version matches `orca-plugin.json`, `package.json`, and `CHANGELOG.md`. Community directory releases are locked by checksum on first sight — ship fixes as a new version tag and never move or force-push an indexed tag.
