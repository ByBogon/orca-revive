#!/usr/bin/env bash
# Checks types, manifest, scenarios, tests, CLI smoke test, and catalog release entry.
set -euo pipefail

orca plugin types . --json > /dev/null
npx -y --package=typescript@5.9.3 tsc -p . --noEmit
orca plugin validate . --json
orca plugin check . --json > /dev/null
orca plugin test . --json
node bin/orca-revive.mjs --help > /dev/null
node .github/scripts/bench-status.mjs --indexed
node .github/scripts/hygiene.mjs
node .github/scripts/release-check.mjs
if git cat-file -e HEAD:orca-plugin.json 2>/dev/null; then
  orca plugin release-entry . --json > /dev/null
fi
echo "All checks passed"
