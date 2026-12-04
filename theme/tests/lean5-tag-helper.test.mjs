/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadSource } from './helpers.mjs'

const { parseTags } = await loadSource('src/utils/tagHelper.ts')
const { getCustomTags } = await loadSource('src/utils/nodeHelpers.ts', {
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
