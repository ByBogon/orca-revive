function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Normalize a value into strict JSON compatible with both V8 structured clone
 * IPC and Zod's `z.json()` validator (no `undefined` object properties, sparse
 * arrays, non-finite numbers, `-0`, functions, symbols, bigints, or class
 * instances).
 */
export function sanitizeJsonValue<T>(value: T): T {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null as T
    return (Object.is(value, -0) ? 0 : value) as T
  }
  if (typeof value !== 'object') {
    return null as T
  }
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length)
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) {
        out[i] = null
        continue
      }
      const item = value[i]
      if (
        item === undefined ||
        typeof item === 'function' ||
        typeof item === 'symbol' ||
        typeof item === 'bigint' ||
        (typeof item === 'number' && !Number.isFinite(item))
      ) {
        out[i] = null
        continue
      }
      out[i] = sanitizeJsonValue(item)
    }
    return out as T
  }
  if (value instanceof Date) {
    return (Number.isFinite(value.getTime()) ? value.toISOString() : null) as T
  }
  if (!isPlainObject(value)) {
    const toJSON = (value as { toJSON?: unknown }).toJSON
    if (typeof toJSON === 'function') {
      return sanitizeJsonValue(toJSON.call(value)) as T
    }
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (
      entry === undefined ||
      typeof entry === 'function' ||
      typeof entry === 'symbol' ||
      typeof entry === 'bigint' ||
      (typeof entry === 'number' && !Number.isFinite(entry))
    ) {
      continue
    }
    out[key] = sanitizeJsonValue(entry)
  }
  return out as T
}

export function findNonJsonPaths(value: unknown, path = '$', out: string[] = []): string[] {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return out
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      out.push(`${path} (non-finite number: ${String(value)})`)
    }
    return out
  }
  if (typeof value !== 'object') {
    out.push(`${path} (type ${typeof value})`)
    return out
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) {
        out.push(`${path}[${i}] (sparse hole)`)
        continue
      }
      findNonJsonPaths(value[i], `${path}[${i}]`, out)
    }
    return out
  }
  if (!isPlainObject(value)) {
    const proto = Object.getPrototypeOf(value)
    out.push(`${path} (non-plain prototype: ${proto?.constructor?.name ?? 'unknown'})`)
    return out
  }
  for (const key of Object.keys(value)) {
    findNonJsonPaths((value as Record<string, unknown>)[key], `${path}.${key}`, out)
  }
  return out
}

export function isStrictJsonValue(value: unknown): boolean {
  return findNonJsonPaths(value).length === 0
}
