#!/usr/bin/env node
if (process.argv.length === 3 && (process.argv[2] === '--version' || process.argv[2] === '-v')) {
  process.stdout.write('0.5.0\n')
  process.exit(0)
}

if (
  !process.features?.typescript &&
  !process.execArgv.includes('--experimental-strip-types') &&
  process.env.__ORCA_REVIVE_STRIP_REEXEC !== '1'
) {
  const { spawnSync } = await import('node:child_process')
  const { fileURLToPath: toPath } = await import('node:url')
  const res = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--no-warnings',
      ...process.execArgv,
      toPath(import.meta.url),
      ...process.argv.slice(2)
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, __ORCA_REVIVE_STRIP_REEXEC: '1' }
    }
  )
  process.exit(res.status ?? 1)
}

import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const srcRoot = resolve(scriptDir, '..', 'src')
const resolveCache = new Map()

// Resolve extensionless relative imports inside src/ to .ts/.tsx natively in Node >= 22.15.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      extname(specifier) === '' &&
      context.parentURL &&
      context.parentURL.startsWith('file://')
    ) {
      const cacheKey = `${context.parentURL}\0${specifier}`
      const cached = resolveCache.get(cacheKey)
      if (cached) {
        return { url: cached, shortCircuit: true }
      }
      const parentPath = fileURLToPath(context.parentURL)
      if (parentPath.startsWith(srcRoot)) {
        const base = resolve(dirname(parentPath), specifier)
        for (const ext of ['.ts', '.tsx', '.mts', '.mjs']) {
          const candidate = `${base}${ext}`
          if (existsSync(candidate)) {
            const url = pathToFileURL(candidate).href
            resolveCache.set(cacheKey, url)
            return { url, shortCircuit: true }
          }
        }
        const indexCandidate = join(base, 'index.ts')
        if (existsSync(indexCandidate)) {
          const url = pathToFileURL(indexCandidate).href
          resolveCache.set(cacheKey, url)
          return { url, shortCircuit: true }
        }
      }
    }
    return nextResolve(specifier, context)
  }
})

const { runCli } = await import('../src/cli/main.ts')
const exitCode = await runCli(process.argv.slice(2))
process.exitCode = exitCode
