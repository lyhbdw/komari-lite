import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- Use the existing Node runner.
import test from 'node:test'
import { effectScope } from 'vue'
import { loadSource, settle } from './helpers.mjs'

test('confirmed HTTP 401 during shared Ping refresh removes retained private samples', async (t) => {
  const documentBefore = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const document = new EventTarget()
  document.hidden = false
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  t.after(() => {
    if (documentBefore)
      Object.defineProperty(globalThis, 'document', documentBefore)
    else
      delete globalThis.document
  })
  const intervals = new Map()
  let nextInterval = 0
  let now = Date.parse('2026-12-04T10:00:00Z')
  let status = 200
  const calls = []
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const request = JSON.parse(options.body)
    calls.push(request.method)
    if (status !== 200)
      return Response.json({ message: 'unauthorized' }, { status })
    const result = request.method === 'common:getRecords'
      ? { records: [{ client: 'hidden', task_id: 7, time: '2026-12-04T10:00:00Z', value: 123 }], tasks: [{ id: 7, name: 'private-target' }] }
      : [{ id: 7, name: 'private-target' }]
    return Response.json({ jsonrpc: '2.0', id: request.id, result })
  })
  const module = await loadSource('src/composables/useNodePingStats.ts')
  t.mock.method(globalThis, 'setInterval', (callback, delay) => {
    const id = ++nextInterval
    intervals.set(id, { callback, delay })
    return id
  })
  t.mock.method(globalThis, 'clearInterval', id => intervals.delete(id))
  const scope = effectScope()
  t.after(() => {
    scope.stop()
    assert.equal(intervals.size, 0)
  })
  const stats = scope.run(() => module.useNodePingStats('hidden', { hours: 24 }))
  for (let turn = 0; turn < 4; turn++)
    await settle()
  assert.equal(stats.hasData.value, true, 'real RPC and composable must have loaded the private fixture')
  assert.equal(stats.avgLatency.value, 123)
  assert.equal(calls.length, 2)
  status = 401
  now += 61_000
  for (const { callback } of [...intervals.values()])
    callback()
  for (let turn = 0; turn < 4; turn++)
    await settle()
  assert.equal(calls.length, 4, 'the authorization failure must have reached a real refresh')
  assert.equal(stats.hasData.value, false, 'authorization rejection must remove the previous private Ping data')
  assert.equal(stats.perTaskStats.value.length, 0, 'private target names must not survive authorization rejection')
})
