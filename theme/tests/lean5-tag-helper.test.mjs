/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { loadSource } from './helpers.mjs'

const root = resolve(dirname(new URL(import.meta.url).pathname), '..')
const billingSource = await readFile(resolve(root, 'src/utils/billingCore.ts'), 'utf8')
const { parseTags, getDaysUntilExpired, getExpireStatus, getExpireTextClass } = await loadSource('src/utils/tagHelper.ts')
const { getCustomTags, getTrafficUsed, getTrafficUsedPercentage } = await loadSource('src/utils/nodeHelpers.ts', {
  stubs: {
    '@/utils/helper': 'export const formatDateTime = () => ""',
    '@/utils/groupCore': 'export const isNodeInGroup = () => false; export const isNodeUngrouped = () => false; export const parseNodeGroups = () => []',
  },
})

test('parseTags returns visible text and preserves unrecognized suffixes', () => {
  assert.deepEqual(
    parseTags('proxy<ruby>; Upper<BLUE>; Other<unknown>'),
    ['proxy', ' Upper', ' Other<unknown>'],
  )
})

test('getCustomTags preserves visible tags and removes premium labels', () => {
  assert.deepEqual(
    getCustomTags({ tags: 'proxy<BLUE>; unknown<neon>; 溢价 12 rmb<ruby>;  padded  ; ;<red>' }),
    ['proxy', ' unknown<neon>', '  padded  ', ''],
  )
})

test('getTrafficUsedPercentage reuses a supplied used value without changing default calculation', () => {
  const node = { net_total_up: 2, net_total_down: 1, traffic_limit: 10, traffic_limit_type: 'sum' }
  assert.equal(getTrafficUsed(node), 3)
  assert.equal(getTrafficUsedPercentage(node), 30)
  assert.equal(getTrafficUsedPercentage(node, 9), 90)

  const unlimitedNode = {
    traffic_limit: 0,
    get net_total_up() {
      throw new Error('unlimited traffic must short-circuit before reading usage')
    },
  }
  assert.equal(getTrafficUsedPercentage(unlimitedNode), 0)
})

test('getExpireTextClass preserves output when given the already computed status', () => {
  const day = 24 * 60 * 60 * 1000
  for (const expiredAt of [
    new Date(Date.now() - 2 * day).toISOString(),
    new Date(Date.now() + 3 * day).toISOString(),
    new Date(Date.now() + 10 * day).toISOString(),
    new Date(Date.now() + 20 * day).toISOString(),
    new Date(Date.now() + 40_000 * day).toISOString(),
  ]) {
    const status = getExpireStatus(expiredAt)
    assert.equal(getExpireTextClass(expiredAt, status), getExpireTextClass(expiredAt))
  }
})

test('getExpireTextClass accepts a precomputed status for callers that already have it', () => {
  assert.match(billingSource, /export function getExpireTextClass\([\s\S]*status\?: ExpireStatus/)
})

test('expiry day and status calculations retain their boundary behavior', () => {
  const now = new Date('2026-12-14T00:00:00Z')
  const day = 24 * 60 * 60 * 1000
  const cases = [
    [undefined, 0, 'normal'],
    ['not-a-date', 0, 'normal'],
    [new Date(now.getTime() - 1), -1, 'expired'],
    [now, 1, 'critical'],
    [new Date(now.getTime() + 6 * day), 6, 'critical'],
    [new Date(now.getTime() + 7 * day), 7, 'warning'],
    [new Date(now.getTime() + 14 * day), 14, 'warning'],
    [new Date(now.getTime() + 15 * day), 15, 'normal'],
    [new Date(now.getTime() + 36_500 * day), 36_500, 'normal'],
    [new Date(now.getTime() + 36_501 * day), 36_501, 'long_term'],
  ]

  for (const [expiredAt, expectedDays, expectedStatus] of cases) {
    assert.equal(getDaysUntilExpired(expiredAt, now), expectedDays)
    assert.equal(getExpireStatus(expiredAt, undefined, now), expectedStatus)
  }
})
