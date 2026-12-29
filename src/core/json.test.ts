import { deserialize, serialize } from 'node:v8'
import { assert, test } from 'orca/testing'
import { findNonJsonPaths, isStrictJsonValue, sanitizeJsonValue } from './json'

function roundTripV8<T>(value: T): T {
  return deserialize(serialize(value)) as T
}

test('findNonJsonPaths flags undefined object keys preserved by V8 structured clone', () => {
  const payload = roundTripV8({ panes: [{ key: 'p1', tabTitle: undefined }] })
  assert.equal(isStrictJsonValue(payload), false)
  assert.deepEqual(findNonJsonPaths(payload), ['$.panes[0].tabTitle (type undefined)'])

  const clean = roundTripV8(sanitizeJsonValue(payload))
  assert.equal(isStrictJsonValue(clean), true)
  assert.deepEqual(findNonJsonPaths(clean), [])
  assert.equal('tabTitle' in clean.panes[0], false)
})

test('sanitizeJsonValue normalizes nested arrays, sparse holes, numbers, Dates, and class instances', () => {
  const sparse: unknown[] = ['ok']
  sparse[2] = { nested: undefined, keep: true, badNum: Number.NaN, inf: Number.POSITIVE_INFINITY }
  sparse[3] = undefined
  sparse[4] = Number.NEGATIVE_INFINITY
  sparse[5] = -0

  const validDate = new Date('2026-12-30T00:00:00.000Z')
  const invalidDate = new Date('invalid')
  class CustomJson {
    toJSON() {
      return { ok: true, drop: undefined }
    }
  }
  const customWithToJson = new CustomJson()
  const mapInstance = new Map([['a', 1]])
  const setInstance = new Set([1, 2])
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
    keep: 'yes',
    skip: undefined
  })

  const raw = {
    tabTitle: undefined,
    fn: () => 'ignored',
    sym: Symbol('skip'),
    big: BigInt(42),
    negZero: -0,
    nan: Number.NaN,
    posInf: Number.POSITIVE_INFINITY,
    negInf: Number.NEGATIVE_INFINITY,
    validDate,
    invalidDate,
    customWithToJson,
    mapInstance,
    setInstance,
    nullProto,
    sparse
  }

  // Raw payload fails strict JSON checks before sanitization.
  assert.equal(isStrictJsonValue(raw), false)
  const rawPaths = findNonJsonPaths(raw)
  assert.ok(rawPaths.some((p) => p.includes('tabTitle')))
  assert.ok(rawPaths.some((p) => p.includes('sparse[1] (sparse hole)')))
  assert.ok(rawPaths.some((p) => p.includes('mapInstance')))
  assert.ok(rawPaths.some((p) => p.includes('setInstance')))

  const sanitized = roundTripV8(sanitizeJsonValue(raw)) as Record<string, unknown>
  assert.deepEqual(findNonJsonPaths(sanitized), [])
  assert.equal(isStrictJsonValue(sanitized), true)
  assert.equal('tabTitle' in sanitized, false)
  assert.equal('fn' in sanitized, false)
  assert.equal('sym' in sanitized, false)
  assert.equal('big' in sanitized, false)
  assert.equal('nan' in sanitized, false)
  assert.equal('posInf' in sanitized, false)
  assert.equal('negInf' in sanitized, false)
  assert.equal(Object.is(sanitized.negZero, 0), true)
  assert.equal(sanitized.validDate, '2026-12-30T00:00:00.000Z')
  assert.equal(sanitized.invalidDate, null)
  assert.deepEqual(sanitized.customWithToJson, { ok: true })
  assert.deepEqual(sanitized.mapInstance, {})
  assert.deepEqual(sanitized.setInstance, {})
  assert.deepEqual(sanitized.nullProto, { keep: 'yes' })

  const outArr = sanitized.sparse as unknown[]
  assert.equal(outArr.length, 6)
  assert.equal(0 in outArr && 1 in outArr && 3 in outArr, true)
  assert.equal(outArr[0], 'ok')
  assert.equal(outArr[1], null)
  assert.deepEqual(outArr[2], { keep: true })
  assert.equal(outArr[3], null)
  assert.equal(outArr[4], null)
  assert.equal(Object.is(outArr[5], 0), true)

  assert.equal(sanitizeJsonValue(undefined), null)
  assert.equal(sanitizeJsonValue(Number.NaN), null)
  assert.equal(sanitizeJsonValue(BigInt(1)), null)
  assert.equal(Object.is(sanitizeJsonValue(-0), 0), true)
})
