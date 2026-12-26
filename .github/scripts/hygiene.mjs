#!/usr/bin/env node
// Packaging, privacy, link, version-sync, and config.example.toml hygiene check.
// Pure Node built-ins; runs in CI before Orca directory indexing.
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

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
const errors = []
const files = []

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

// 1. Version sync across orca-plugin.json, package.json, and CHANGELOG.md.
const manifest = JSON.parse(readFileSync(join(ROOT, 'orca-plugin.json'), 'utf8'))
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')
if (manifest.version !== pkg.version) {
  errors.push(`version mismatch: orca-plugin.json=${manifest.version} vs package.json=${pkg.version}`)
}
const versionHeading = new RegExp(`^## \\[${manifest.version.replaceAll('.', '\\.')}\\]`, 'm')
if (!versionHeading.test(changelog)) {
  errors.push(`CHANGELOG.md missing section header "## [${manifest.version}]"`)
}

// 2. Binary/asset policy + privacy/secret scan + markdown links.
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

// 3. Parse config.example.toml with the strict zero-dep TOML parser.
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
