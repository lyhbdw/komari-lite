import assert from 'node:assert/strict'
import test from 'node:test'
import { loadSource } from './helpers.mjs'

const { isRegionMatch } = await loadSource('src/utils/regionCore.ts')

test('region matching keeps case-insensitive trimmed aliases and blank-query behavior', () => {
  assert.equal(isRegionMatch('🇺🇸', '  USA  '), true)
  assert.equal(isRegionMatch('🇺🇸', '  missing  '), false)
  assert.equal(isRegionMatch('🇺🇸', '   '), true)
})

test('region matching reuses a supplied normalized query', () => {
  const query = '  USA  '
  const normalizedQuery = 'usa'
  const originalTrim = String.prototype.trim
  const originalToLowerCase = String.prototype.toLowerCase
  let queryTrimCalls = 0
  let queryLowercaseCalls = 0

  String.prototype.trim = function () {
    if (String(this) === '  usa  ')
      queryTrimCalls++
    return originalTrim.call(this)
  }
  String.prototype.toLowerCase = function () {
    if (String(this) === query)
      queryLowercaseCalls++
    return originalToLowerCase.call(this)
  }

  try {
    assert.equal(isRegionMatch('🇺🇸', query, normalizedQuery), true)
  }
  finally {
    String.prototype.trim = originalTrim
    String.prototype.toLowerCase = originalToLowerCase
  }

  assert.deepEqual({ trim: queryTrimCalls, lowercase: queryLowercaseCalls }, { trim: 0, lowercase: 0 })
})
