#!/usr/bin/env node
// Packaging, privacy, link, version-sync, Orca policy, erasable-TS, offline, and config.example.toml hygiene check.
// Pure Node built-ins; runs locally and in CI before Orca directory indexing.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve } from 'node:path'

const ROOT = resolve(process.cwd())
const SKIP_DIRS = new Set(['.git', '.orca', 'node_modules'])
const MAX_FILES = 2000
const MAX_TOTAL_BYTES = 50 * 1024 * 1024

const ASSET_LIMITS = {
  'assets/icon.webp': 256 * 1024,
  'assets/cover.webp': 1024 * 1024
}
const DEFAULT_SCREENSHOT_LIMIT = 1536 * 1024

const REQUIRED_DOCS = ['AGENTS.md', 'docs/RELEASING.md', 'SECURITY.md']

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const PLUGIN_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

const HOME_PATH_PATTERNS = [
  new RegExp(['', 'Users', '[A-Za-z0-9._-]+'].join('/')),
  new RegExp(['', 'home', '[A-Za-z0-9._-]+'].join('/'))
]

const SECRET_PATTERNS = [
  new RegExp('ghp_[A-Za-z0-9]{20,}'),
  new RegExp('github_pat_[A-Za-z0-9_]{20,}'),
  new RegExp('sk-ant-[A-Za-z0-9_-]{15,}'),
  new RegExp('AKIA[0-9A-Z]{16}'),
  new RegExp('-----BEGIN [A-Z ]*PRIVATE KEY-----')
]

const FORBIDDEN_NET_MODULE_RE = /['"`]node:(?:http|https|http2|net|tls|dgram|dns)['"`]/
const FORBIDDEN_ERASABLE_CHECKS = [
  { label: 'non-erasable enum declaration', re: /\b(?:const\s+)?enum\s+[A-Za-z_]/ },
  { label: 'non-erasable namespace declaration', re: /\bnamespace\s+[A-Za-z_]/ },
  { label: 'non-erasable constructor parameter property', re: /\bconstructor\s*\([^)]*\b(?:public|private|protected|readonly)\s+/ }
]
const FORBIDDEN_FETCH_RE = /\bfetch\s*\(/

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
const errors = []
const files = []

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isRuntimeSource(rel) {
  if (rel === 'src/node.d.ts') return false
  if (rel.endsWith('.test.ts') || rel.endsWith('.test.tsx') || rel.endsWith('.check.ts')) return false
  if (rel.startsWith('bin/') && /\.(mjs|js|ts|mts)$/.test(rel)) return true
  if (rel.startsWith('src/') && /\.(ts|tsx|mts|mjs|js)$/.test(rel)) return true
  return false
}

// Removes comments (preserving line/quote structure) and optionally blanks string literal interiors.
function stripSyntax(src, blankStrings) {
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += quote
      i += 1
      while (i < src.length) {
        const c = src[i]
        if (c === '\\') {
          if (!blankStrings) out += c + (src[i + 1] ?? '')
          i += 2
          continue
        }
        if (c === quote) {
          out += quote
          i += 1
          break
        }
        if (c === '\n') out += '\n'
        else if (!blankStrings) out += c
        i += 1
      }
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry) && (dir === ROOT || entry !== '.git')) {
      continue
    }
    const full = join(dir, entry)
    const rel = relative(ROOT, full).replaceAll('\\', '/')
    const st = lstatSync(full)
    if (st.isSymbolicLink()) {
      errors.push(`symlink not allowed in plugin tree: ${rel}`)
      continue
    }
    if (st.isDirectory()) {
      walk(full)
    } else if (st.isFile()) {
      files.push({ full, rel, size: st.size })
    } else {
      errors.push(`unsupported entry type: ${rel}`)
    }
  }
}

walk(ROOT)

if (files.length > MAX_FILES) {
  errors.push(`file count ${files.length} exceeds limit ${MAX_FILES}`)
}
const totalBytes = files.reduce((sum, f) => sum + f.size, 0)
if (totalBytes > MAX_TOTAL_BYTES) {
  errors.push(`total bytes ${totalBytes} exceeds limit ${MAX_TOTAL_BYTES}`)
}

// 1. Required AI/release/security guide files.
for (const docPath of REQUIRED_DOCS) {
  if (!existsSync(join(ROOT, docPath))) {
    errors.push(`required guide file missing: ${docPath}`)
  }
}

// 2. Five-way version sync and Orca manifest/listing policy checks.
const manifest = JSON.parse(readFileSync(join(ROOT, 'orca-plugin.json'), 'utf8'))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')
const cliEntry = readFileSync(join(ROOT, 'bin/orca-revive.mjs'), 'utf8')
const cliMain = readFileSync(join(ROOT, 'src/cli/main.ts'), 'utf8')
const securityDoc = existsSync(join(ROOT, 'SECURITY.md')) ? readFileSync(join(ROOT, 'SECURITY.md'), 'utf8') : ''

if (!SEMVER_RE.test(String(manifest.version ?? ''))) {
  errors.push(`orca-plugin.json version must be strict X.Y.Z SemVer, got: ${String(manifest.version)}`)
}
if (manifest.version !== pkg.version) {
  errors.push(`version mismatch: orca-plugin.json=${manifest.version} vs package.json=${pkg.version}`)
}
const cliBinMatch = cliEntry.match(/process\.stdout\.write\('([^'\\]+)\\n'\)/)
if (!cliBinMatch || cliBinMatch[1] !== manifest.version) {
  errors.push(`version mismatch: bin/orca-revive.mjs=${cliBinMatch?.[1] ?? '<missing>'} vs orca-plugin.json=${manifest.version}`)
}
const cliMainMatch = cliMain.match(/^const VERSION = '([^']+)'/m)
if (!cliMainMatch || cliMainMatch[1] !== manifest.version) {
  errors.push(`version mismatch: src/cli/main.ts=${cliMainMatch?.[1] ?? '<missing>'} vs orca-plugin.json=${manifest.version}`)
}
const versionHeading = new RegExp(`^## \\[${escapeRegExp(manifest.version)}\\]`, 'm')
if (!versionHeading.test(changelog)) {
  errors.push(`CHANGELOG.md missing section header "## [${manifest.version}]"`)
}

if (manifest.manifestVersion !== 2) {
  errors.push(`orca-plugin.json manifestVersion must be 2, got: ${String(manifest.manifestVersion)}`)
}
if ('publisher' in manifest) {
  errors.push('orca-plugin.json must omit deprecated "publisher" field (Orca derives it from repo owner)')
}
if (typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id)) {
  errors.push(`orca-plugin.json id must be lowercase kebab-case, got: ${String(manifest.id)}`)
} else if (manifest.id.startsWith('orca-')) {
  errors.push(`orca-plugin.json id must not start with reserved prefix "orca-": ${manifest.id}`)
}
if (typeof manifest.name !== 'string' || /^orca(\b|[-_ ])/i.test(manifest.name)) {
  errors.push(`orca-plugin.json name must not start with reserved word "Orca": ${String(manifest.name)}`)
}

for (const depField of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
  const deps = pkg[depField]
  if (deps && typeof deps === 'object' && Object.keys(deps).length > 0) {
    errors.push(`package.json must have zero runtime dependencies (${depField} is non-empty)`)
  }
}

const caps = Array.isArray(manifest.capabilities) ? manifest.capabilities : []
for (const cap of caps) {
  const kind = typeof cap === 'string' ? cap : cap?.kind
  if (!kind) {
    errors.push(`invalid capability entry in orca-plugin.json: ${JSON.stringify(cap)}`)
    continue
  }
  if (kind === 'terminal:read') {
    errors.push('orca-plugin.json must not request forbidden capability "terminal:read"')
  }
  if (securityDoc && !securityDoc.includes(kind)) {
    errors.push(`capability "${kind}" in orca-plugin.json is not documented verbatim in SECURITY.md`)
  }
}

// 3. Binary/asset policy + privacy/secret scan + markdown links + runtime source lint.
for (const file of files) {
  const buf = readFileSync(file.full)
  if (file.rel.startsWith('assets/')) {
    if (!file.rel.endsWith('.webp')) {
      errors.push(`asset must be .webp: ${file.rel}`)
      continue
    }
    if (buf.length < 12 || buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WEBP') {
      errors.push(`invalid RIFF/WEBP header: ${file.rel}`)
      continue
    }
    const limit = ASSET_LIMITS[file.rel] ?? DEFAULT_SCREENSHOT_LIMIT
    if (buf.length > limit) {
      errors.push(`asset exceeds ${limit} bytes: ${file.rel} (${buf.length} bytes)`)
    }
    continue
  }

  if (buf.includes(0)) {
    errors.push(`unexpected binary file (NUL byte): ${file.rel}`)
    continue
  }

  let text
  try {
    text = utf8Decoder.decode(buf)
  } catch {
    errors.push(`file is not valid UTF-8 text: ${file.rel}`)
    continue
  }

  for (const re of HOME_PATH_PATTERNS) {
    if (re.test(text)) {
      errors.push(`hardcoded personal home path found in ${file.rel}`)
    }
  }
  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) {
      errors.push(`possible secret/token matched in ${file.rel}`)
    }
  }

  if (isRuntimeSource(file.rel)) {
    const noComments = stripSyntax(text, false)
    if (FORBIDDEN_NET_MODULE_RE.test(noComments)) {
      errors.push(`forbidden network module import in runtime source: ${file.rel}`)
    }
    const codeOnly = stripSyntax(text, true)
    if (FORBIDDEN_FETCH_RE.test(codeOnly)) {
      errors.push(`forbidden fetch() call in runtime source: ${file.rel}`)
    }
    for (const check of FORBIDDEN_ERASABLE_CHECKS) {
      if (check.re.test(codeOnly)) {
        errors.push(`${check.label} in runtime source: ${file.rel}`)
      }
    }
  }

  if (file.rel.endsWith('.md')) {
    const dir = dirname(file.full)
    for (const match of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      const target = match[1]
      if (/^(https?:|mailto:|data:)/.test(target)) continue
      const resolved = normalize(join(dir, target))
      if (!existsSync(resolved)) {
        errors.push(`broken markdown link in ${file.rel}: ${target}`)
      }
    }
    for (const match of text.matchAll(/src="([^"]+)"/g)) {
      const target = match[1]
      if (/^(https?:|data:)/.test(target)) continue
      const resolved = normalize(join(dir, target))
      if (!existsSync(resolved)) {
        errors.push(`broken image src in ${file.rel}: ${target}`)
      }
    }
  }
}

// 4. Parse config.example.toml with the strict zero-dep TOML parser.
const stripFlags = process.features?.typescript ? [] : ['--experimental-strip-types', '--no-warnings']
try {
  execFileSync(
    process.execPath,
    [
      ...stripFlags,
      '--input-type=module',
      '--eval',
      `
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
registerHooks({
  resolve(s, c, next) {
    if ((s.startsWith('./') || s.startsWith('../')) && !extname(s) && c.parentURL?.startsWith('file://')) {
      return { url: pathToFileURL(resolve(dirname(fileURLToPath(c.parentURL)), s + '.ts')).href, shortCircuit: true }
    }
    return next(s, c)
  }
})
const { parseConfigToml } = await import('./src/core/toml.ts')
parseConfigToml(readFileSync('./config.example.toml', 'utf8'))
`
    ],
    { cwd: ROOT, stdio: 'pipe' }
  )
} catch (err) {
  errors.push(`config.example.toml failed strict parse: ${err instanceof Error ? err.message : String(err)}`)
}

if (errors.length > 0) {
  console.error('Hygiene checks failed:')
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log(`Hygiene checks passed (${files.length} files, ${totalBytes} bytes, version ${manifest.version})`)
