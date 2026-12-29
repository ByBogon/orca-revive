# Orca Release & Tagging Guide (`bybogon.revive`)

This document captures Orca's official plugin directory and community catalog rules for **Revive** (`ByBogon/orca-revive`), sourced from:

- `stablyai/orca`: `docs/site/content/docs/plugins/publish.mdx`, `docs/reference/plugin-authoring.md`, `docs/reference/plugin-catalog.md`, `docs/reference/plugin-listing-policy.md`
- `stablyai/orca-community-plugins`: `README.md`, `identities.json`, `releases.lock.json`
- Directory listing: `https://orca.dev/plugins/ByBogon/orca-revive`

## 1. Core Rule: Pushes Without a New Tag Change Nothing

Orca's community catalog indexes **tagged releases (`vX.Y.Z`)**, not branch heads.

- Pushing commits to `main` alone **does not** update `orca.dev/plugins/ByBogon/orca-revive` or any user's installed copy.
- Only pushing a strictly newer SemVer tag (`vX.Y.Z`) publishes a new release to the community catalog.

## 2. When to Cut a Tag vs. When to Skip

| Change Scope | Cut a `vX.Y.Z` tag? | Suggested Bump |
| --- | --- | --- |
| Bug fixes, compatibility patches, or internal perf changes in installable files (`orca-plugin.json`, `assets/**`, `bin/**`, `src/**` excluding tests/checks) | Yes | Patch (`v0.1.1`) |
| Backwards-compatible features, settings, CLI subcommands, or agent extractors in installable files | Yes | Minor (`v0.2.0`) |
| Breaking CLI, config, or contract changes | Yes | Major (`v1.0.0`) |
| CI workflows (`.github/**`), tests (`*.test.*`, `*.check.ts`), Dependabot updates, or repo docs (`README.md`, `AGENTS.md`, `docs/**`) only | No — leave on `main` and batch with the next runtime release | None |

Run `npm run release:check` to see which runtime files changed since the latest SemVer tag. This classification guides the decision to ship a release.

Orca computes `contentHash` from the committed plugin tree, including repository documentation and CI files. Run `orca plugin release-entry . --json` at the tagged commit to record or verify its hash. A later documentation commit on `main` can produce a different hash while the installed release stays unchanged.

## 3. Immutable Tag Lock (`releases.lock.json`, First-Seen Wins)

The community catalog locks every published `<plugin-id>@<version>` permanently to its first-seen commit SHA and `contentHash`.

Currently locked releases:

- **`bybogon.revive@0.1.0`**
  - Tag: `v0.1.0`
  - Commit: `af101e974fac1026f04e0560503791720a60c4cb`
  - `contentHash`: `f7a3f3d726ba80a81eeb52dd59ec1c87f609be387af9d24490c653479e4492d8`
- **`bybogon.revive@0.2.0`**
  - Tag: `v0.2.0`
  - Commit: `d4496b387100e3203466ec7b8e8d2a0b8ee51d4e`
- **`bybogon.revive@0.2.1`**
  - Tag: `v0.2.1`
  - Commit: `385b3e3b34b276c2a4a20a796ec40f4fa6171d74`
  - `contentHash`: `16c858d4d554e595550e541632540a8417b4dd7c8de53f80f9a0acbf3cd935dd`
- **`bybogon.revive@0.3.0`**
  - Tag: `v0.3.0`
  - Commit: `0b364edbece84f6e5bed9fbdc412b6075784778e`
  - `contentHash`: `1e360629f710d81029517fc0c4e7f8d474928f396fce0e3c8ef6e197d483a2a8`
- **`bybogon.revive@0.4.0`**
  - Tag: `v0.4.0`
  - Commit: `10ac80cbce95292a8017ac1abe5262acb766991a`
  - `contentHash`: `5a0bc55ba5410650deb6d99643880b82e57a5357dbebb077e6470bcf30832229`
- **`bybogon.revive@0.5.0`**
  - Tag: `v0.5.0`
  - Commit: `b3617d3fe35471dd4f2781011b4b2d0c8b0d2021`
  - `contentHash`: `4b5a31ee98581153283bad1ec9faadcd7e2398023d6a0da335ef6c9c65c0c457`
- **`bybogon.revive@0.6.0`**
  - Tag: `v0.6.0`
  - Commit: `6bf4009e0c839e80cc1fd7c8d10e55f9ce326702`
  - `contentHash`: `2683585ce9141cd448c975f33af9dbad4ecd9c28787384bf663d8e0bd25a12b3`
- **`bybogon.revive@0.6.1`**
  - Tag: `v0.6.1`
  - Commit: `6e858aa377a476a12e1e01ed497d4f2b9676f8f4`
  - `contentHash`: `33e63d9a265fcac2444907edbe22540f8d14a28bb65fe80d237a6bb7cc61eefa`
- **`bybogon.revive@0.6.2`**
  - Tag: `v0.6.2`
  - Commit: `74399254b30c02b3cbd8981f5c3b834392a4b8ec`
  - `contentHash`: `c17a0431d0eb7543748e87c8c4aae7f619b39355c5058e00e2707df71c566304`

**Never delete, move, recreate, or force-push an indexed tag.** A moved tag is refused by `stablyai/orca-community-plugins`. Always ship fixes under a strictly newer `vX.Y.Z` tag.

`node .github/scripts/release-check.mjs` verifies that every locked tag still points to its recorded commit.

## 4. Silent Auto-Updates vs. User Re-Approval

Orca asks users to approve a plugin once per authority level:

- **Silent update (no re-prompt):** Code changes, bug fixes, and internal UI/CLI improvements that do not increase authority install without asking again. With **Update plugins automatically** enabled (default), community catalog updates apply automatically **12 hours** after listing (or immediately when clicked manually).
- **Re-approval required:** Any release that:
  - adds a `capabilities` entry,
  - raises `execution`,
  - adds a setting or changes its definition, including a default or an enum value,
  - adds `contributes.commands`, `contributes.keybindings`, `contributes.panels`, `contributes.events`, or `contributes.vmRecipes`, or
  - moves the repository or plugin root directory.

`npm run release:check` compares the current manifest with the latest tag. When `--tag` names the latest tag itself, the approval check uses the preceding release. The JSON report names the comparison tag in `reapprovalBaseTag` and lists `reapprovalTriggers`. Orca ignores edits to a setting's title, description, placeholder and enum labels when [checking update access](https://github.com/stablyai/orca/blob/v1.4.323/src/shared/plugins/approval/plugin-update-access-growth.ts). Review Orca's own update prompt before approval. If you add a capability, document its exact reason in [`SECURITY.md`](../SECURITY.md) (`npm run hygiene` enforces this).

## 5. Five-Way Version Sync

Before tagging `vX.Y.Z`, all five locations must match `X.Y.Z`:

1. [`orca-plugin.json`](../orca-plugin.json) — `"version"`
2. [`package.json`](../package.json) — `"version"`
3. [`bin/orca-revive.mjs`](../bin/orca-revive.mjs) — `--version` fast-path output (`process.stdout.write('X.Y.Z\n')`)
4. [`src/cli/main.ts`](../src/cli/main.ts) — `const VERSION = 'X.Y.Z'`
5. [`CHANGELOG.md`](../CHANGELOG.md) — `## [X.Y.Z] - YYYY-MM-DD` heading with non-empty release notes

`npm run hygiene` and `npm run release:check -- --tag vX.Y.Z` enforce all five checks automatically.

## 6. Official Release Checklist

Do **not** tag or push unless explicitly instructed by the repository maintainer. When releasing `vX.Y.Z`:

1. Update all 5 version locations listed above (move `## [Unreleased]` items into `## [X.Y.Z] - YYYY-MM-DD`).
2. Run the full local verification suite:
   ```sh
   .github/scripts/check.sh
   node .github/scripts/smoke-os-shells.mjs
   npm run release:check -- --tag vX.Y.Z --allow-dirty
   ```
3. Commit the version bump on `main` (clean working tree) and run:
   ```sh
   npm run release:check -- --tag vX.Y.Z
   ```
4. Push `main`, wait for CI to pass, then create and push an annotated tag:
   ```sh
   git push origin main
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```
5. Pushing `vX.Y.Z` triggers [`.github/workflows/release.yml`](../.github/workflows/release.yml), which validates the tag via `release-check.mjs`, runs checks, builds a source archive, attaches SLSA build provenance, and publishes the GitHub Release.
6. Confirm the new version appears at `https://orca.dev/plugins/ByBogon/orca-revive` after the next community catalog sync.
