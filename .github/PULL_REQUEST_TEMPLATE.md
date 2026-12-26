## What

<!-- Summarize the change. -->

## Why

<!-- Explain the problem or goal. Link any issue (e.g. Closes #123). -->

## Capabilities & Security

- [ ] No new `orca-plugin.json` capabilities added (or justified in `SECURITY.md`)
- [ ] Fixtures, tests, docs, and screenshots use sample paths/sessions only (no real transcripts, tokens, or personal paths)

## Checks

- [ ] `npm run typecheck` (`tsc -p . --noEmit`)
- [ ] `npm run validate` (`orca plugin validate . --json`)
- [ ] `npm run check` (`orca plugin check . --json`)
- [ ] `npm test` (`orca plugin test . --json`)
- [ ] `README.md`, `docs/`, and `CHANGELOG.md` updated if behavior changed
