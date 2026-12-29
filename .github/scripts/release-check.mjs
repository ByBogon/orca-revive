#!/usr/bin/env node
// Static release & Orca community catalog invariant checker.
// Pure Node built-ins; enforces locked tag immutability, SemVer monotonicity,
// 5-way version sync, runtime diff classification, and re-approval detection.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(process.cwd())

// Immutable releases locked in stablyai/orca-community-plugins/releases.lock.json (first-seen wins).
const LOCKED_TAGS = {
  'v0.1.0': 'af101e974fac1026f04e0560503791720a60c4cb',
  'v0.2.0': 'd4496b387100e3203466ec7b8e8d2a0b8ee51d4e',
  'v0.2.1': '385b3e3b34b276c2a4a20a796ec40f4fa6171d74',
  'v0.3.0': '0b364edbece84f6e5bed9fbdc412b6075784778e',
  'v0.4.0': '10ac80cbce95292a8017ac1abe5262acb766991a',
  'v0.5.0': 'b3617d3fe35471dd4f2781011b4b2d0c8b0d2021',
  'v0.6.0': '6bf4009e0c839e80cc1fd7c8d10e55f9ce326702',
  'v0.6.1': '6e858aa377a476a12e1e01ed497d4f2b9676f8f4',
  'v0.6.2': '74399254b30c02b3cbd8981f5c3b834392a4b8ec'
}

const EXECUTION_RANK = {
  data: 0,
  declarative: 1,
  'sandboxed-ui': 2,
  'trusted-worker': 3
}

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function parseArgs(argv) {
  let tag = null
  let allowDirty = false
  let asJson = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      asJson = true
    } else if (arg === '--allow-dirty') {
      allowDirty = true
    } else if (arg === '--tag') {
      tag = argv[++i] ?? ''
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return { tag, allowDirty, asJson }
}

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function gitRaw(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    return null
  }
}

function gitTry(args) {
  try {
    return git(args)
  } catch {
    return null
  }
}

function parseSemver(ver) {
  const m = ver.match(SEMVER_RE)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

function isInstallableRuntimePath(relPath) {
  const norm = relPath.replaceAll('\\', '/')
  if (norm === 'orca-plugin.json') return true
  if (norm.startsWith('assets/')) return true
  if (norm.startsWith('bin/')) return true
  if (norm.startsWith('src/')) {
    if (norm.endsWith('.test.ts') || norm.endsWith('.test.tsx') || norm.endsWith('.check.ts')) {
      return false
    }
    return true
  }
  return false
}

function extractChangelogSection(markdown, version) {
  const lines = markdown.split(/\r?\n/)
  const headerRe = new RegExp(`^## \\[${version.replaceAll('.', '\\.')}\\]`)
  let active = false
  const body = []
  for (const line of lines) {
    if (!active) {
      if (headerRe.test(line)) active = true
      continue
    }
    if (/^## \[/.test(line)) break
    body.push(line)
  }
  return active ? body.join('\n').trim() : null
}

function capKinds(manifest) {
  const list = Array.isArray(manifest.capabilities) ? manifest.capabilities : []
  return new Set(list.map((c) => (typeof c === 'string' ? c : c?.kind)).filter(Boolean))
}

function contribKeys(manifest, field, keyFn) {
  const list = manifest.contributes?.[field]
  if (!Array.isArray(list)) return new Set()
  return new Set(list.map(keyFn).filter(Boolean))
}

// Orca's plugin-update-access-growth.ts excludes only display text for settings.
function settingDefinitions(manifest) {
  const display = new Set(['title', 'description', 'placeholder', 'enumLabels'])
  return new Map((manifest.contributes?.settings ?? []).map((setting) => [
    setting.key,
    JSON.stringify(Object.entries(setting).filter(([field]) => !display.has(field)))
  ]))
}

function detectReapprovalTriggers(baseManifest, currentManifest) {
  const triggers = []
  if (!baseManifest) return triggers

  const baseExec = EXECUTION_RANK[baseManifest.execution] ?? -1
  const currExec = EXECUTION_RANK[currentManifest.execution] ?? -1
  if (currExec > baseExec) {
    triggers.push(`execution raised: ${baseManifest.execution} -> ${currentManifest.execution}`)
  }

  const baseCaps = capKinds(baseManifest)
  for (const kind of capKinds(currentManifest)) {
    if (!baseCaps.has(kind)) triggers.push(`added capability: ${kind}`)
  }

  const contribChecks = [
    ['commands', (c) => c.id],
    ['keybindings', (k) => `${k.command}:${k.key}:${k.when ?? 'global'}`],
    ['panels', (p) => p.id],
    ['events', (e) => e.on],
    ['vmRecipes', (r) => r.id ?? r.name]
  ]
  for (const [field, keyFn] of contribChecks) {
    const baseSet = contribKeys(baseManifest, field, keyFn)
    for (const key of contribKeys(currentManifest, field, keyFn)) {
      if (!baseSet.has(key)) triggers.push(`added contributes.${field}: ${key}`)
    }
  }

  const previousSettings = settingDefinitions(baseManifest)
  for (const [key, definition] of settingDefinitions(currentManifest)) {
    if (!previousSettings.has(key)) triggers.push(`added contributes.settings: ${key}`)
    else if (previousSettings.get(key) !== definition) triggers.push(`changed contributes.settings: ${key}`)
  }

  return triggers
}

const args = parseArgs(process.argv.slice(2))
const errors = []

const manifest = JSON.parse(readFileSync(join(ROOT, 'orca-plugin.json'), 'utf8'))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')
const cliEntry = readFileSync(join(ROOT, 'bin/orca-revive.mjs'), 'utf8')
const cliMain = readFileSync(join(ROOT, 'src/cli/main.ts'), 'utf8')

const manifestVersion = String(manifest.version ?? '')
const manifestSemver = parseSemver(manifestVersion)
if (!manifestSemver) {
  errors.push(`orca-plugin.json version is not strict X.Y.Z SemVer: ${manifestVersion}`)
}

// 1. Five-way version check.
const cliBinVersion = cliEntry.match(/process\.stdout\.write\('([^'\\]+)\\n'\)/)?.[1] ?? null
const cliMainVersion = cliMain.match(/^const VERSION = '([^']+)'/m)?.[1] ?? null
if (pkg.version !== manifestVersion) {
  errors.push(`package.json version (${pkg.version}) != orca-plugin.json (${manifestVersion})`)
}
if (cliBinVersion !== manifestVersion) {
  errors.push(`bin/orca-revive.mjs version (${cliBinVersion ?? '<missing>'}) != orca-plugin.json (${manifestVersion})`)
}
if (cliMainVersion !== manifestVersion) {
  errors.push(`src/cli/main.ts version (${cliMainVersion ?? '<missing>'}) != orca-plugin.json (${manifestVersion})`)
}
const manifestNotes = extractChangelogSection(changelog, manifestVersion)
if (!manifestNotes) {
  errors.push(`CHANGELOG.md has no non-empty "## [${manifestVersion}]" section`)
}

// 2. Locked tag immutability.
const lockedStatus = []
for (const [tag, expectedSha] of Object.entries(LOCKED_TAGS)) {
  const actualSha = gitTry(['rev-parse', `${tag}^{commit}`])
  if (!actualSha) {
    lockedStatus.push({ tag, expectedSha, actualSha: null, ok: true, note: 'not fetched locally' })
    continue
  }
  const ok = actualSha === expectedSha
  lockedStatus.push({ tag, expectedSha, actualSha, ok })
  if (!ok) {
    errors.push(
      `locked community tag "${tag}" moved: expected ${expectedSha}, got ${actualSha} (releases.lock.json is first-seen wins)`
    )
  }
}

// 3. SemVer tag list and monotonicity.
const rawTags = gitTry(['tag', '--list', 'v*'])
const allVTags = rawTags ? rawTags.split('\n').filter(Boolean) : []
const parsedTags = []
for (const t of allVTags) {
  const m = t.match(TAG_RE)
  if (!m) {
    errors.push(`tag "${t}" does not match strict vMAJOR.MINOR.PATCH format`)
    continue
  }
  parsedTags.push({ tag: t, version: `${m[1]}.${m[2]}.${m[3]}`, semver: [Number(m[1]), Number(m[2]), Number(m[3])] })
}
parsedTags.sort((a, b) => compareSemver(a.semver, b.semver))
const latestTag = parsedTags.length > 0 ? parsedTags[parsedTags.length - 1] : null

if (latestTag && manifestSemver && compareSemver(manifestSemver, latestTag.semver) < 0) {
  errors.push(`orca-plugin.json version (${manifestVersion}) is lower than latest tag (${latestTag.tag})`)
}

// 4. Diff classification & re-approval analysis against latest tag.
const dirtyLines = (gitRaw(['status', '--porcelain']) ?? '').split('\n').filter(Boolean)
const dirtyPaths = dirtyLines.map((line) => {
  const raw = line.slice(3).trim()
  const arrow = raw.indexOf(' -> ')
  return arrow === -1 ? raw : raw.slice(arrow + 4)
})
const committedChanged = latestTag
  ? (gitTry(['diff', '--name-only', `${latestTag.tag}..HEAD`]) ?? '').split('\n').filter(Boolean)
  : []
const allChanged = [...new Set([...committedChanged, ...dirtyPaths])].sort()
const runtimeChanges = allChanged.filter(isInstallableRuntimePath)

// A tag-triggered run already has the new tag. Compare approvals with its predecessor.
const approvalBase = args.tag && args.tag === latestTag?.tag ? parsedTags.at(-2) : latestTag
let baseManifest = null
if (approvalBase) {
  const rawBase = gitTry(['show', `${approvalBase.tag}:orca-plugin.json`])
  if (rawBase) {
    try {
      baseManifest = JSON.parse(rawBase)
    } catch {
      baseManifest = null
    }
  }
}
const reapprovalTriggers = detectReapprovalTriggers(baseManifest, manifest)

// 5. Strict --tag gate.
const headSha = gitTry(['rev-parse', 'HEAD']) ?? null
if (args.tag !== null) {
  const m = args.tag.match(TAG_RE)
  if (!m) {
    errors.push(`--tag "${args.tag}" must match strict vMAJOR.MINOR.PATCH`)
  } else {
    const tagVer = `${m[1]}.${m[2]}.${m[3]}`
    const tagSemver = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (tagVer !== manifestVersion) {
      errors.push(`tag ${args.tag} does not match orca-plugin.json version ${manifestVersion}`)
    }
    const tagNotes = extractChangelogSection(changelog, tagVer)
    if (!tagNotes) {
      errors.push(`CHANGELOG.md has no non-empty section for ${tagVer}`)
    }
    if (Object.hasOwn(LOCKED_TAGS, args.tag)) {
      if (headSha && headSha !== LOCKED_TAGS[args.tag]) {
        errors.push(`cannot reuse or move locked tag ${args.tag} (locked to ${LOCKED_TAGS[args.tag]}, HEAD is ${headSha})`)
      }
    } else if (latestTag) {
      const cmp = compareSemver(tagSemver, latestTag.semver)
      const existingTagSha = gitTry(['rev-parse', `${args.tag}^{commit}`])
      if (cmp < 0) {
        errors.push(`new release tag ${args.tag} must be strictly greater than ${latestTag.tag}`)
      } else if (cmp === 0 && existingTagSha && existingTagSha !== headSha) {
        errors.push(`tag ${args.tag} already points to ${existingTagSha}; HEAD is ${headSha}`)
      }
    }
    if (!args.allowDirty && dirtyPaths.length > 0) {
      errors.push(`working tree is dirty (${dirtyPaths.length} file(s)); commit changes before tagging`)
    }
  }
}

const nextPatch = latestTag ? `${latestTag.semver[0]}.${latestTag.semver[1]}.${latestTag.semver[2] + 1}` : null
const nextMinor = latestTag ? `${latestTag.semver[0]}.${latestTag.semver[1] + 1}.0` : null

const report = {
  ok: errors.length === 0,
  mode: args.tag !== null ? 'release-tag-gate' : 'status',
  targetTag: args.tag,
  version: manifestVersion,
  headSha,
  latestTag: latestTag?.tag ?? null,
  dirtyCount: dirtyPaths.length,
  lockedTags: lockedStatus,
  changedSinceLatestTag: allChanged,
  runtimeChangesSinceLatestTag: runtimeChanges,
  releaseNeeded: runtimeChanges.length > 0,
  suggestedNextVersions: runtimeChanges.length > 0 && latestTag ? { patch: nextPatch, minor: nextMinor } : null,
  reapprovalBaseTag: approvalBase?.tag ?? null,
  reapprovalRequired: reapprovalTriggers.length > 0,
  reapprovalTriggers,
  errors
}

if (args.asJson) {
  console.log(JSON.stringify(report, null, 2))
} else if (errors.length > 0) {
  console.error('Release checks failed:')
  for (const e of errors) console.error(`  - ${e}`)
} else {
  console.log(
    `Release checks passed (version=${manifestVersion}, latestTag=${latestTag?.tag ?? 'none'}, ` +
      `runtimeChanges=${runtimeChanges.length}, reapprovalRequired=${report.reapprovalRequired})`
  )
  for (const trigger of reapprovalTriggers) {
    console.log(`  Re-approval since ${approvalBase.tag}: ${trigger}`)
  }
  if (runtimeChanges.length > 0) {
    console.log(
      `  Unreleased runtime files since ${latestTag?.tag ?? 'start'}: ${runtimeChanges.join(', ')}`
    )
    if (report.suggestedNextVersions) {
      console.log(
        `  When ready to publish to Orca, bump to ${report.suggestedNextVersions.patch} (patch) or ${report.suggestedNextVersions.minor} (minor).`
      )
    }
  }
}

if (errors.length > 0) {
  process.exit(1)
}
