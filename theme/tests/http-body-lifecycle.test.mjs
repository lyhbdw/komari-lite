import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
// eslint-disable-next-line test/no-import-node-test -- Use the project's built-in Node runner.
import test from 'node:test'
import { loadSource, settle } from './helpers.mjs'

const { default: KomariApi } = await loadSource('src/utils/api.ts')
const { KomariRpc, RpcError } = await loadSource('src/utils/rpc.ts')
const timeout = 50

function mockTimeouts(t) {
  const timers = new Map()
  let nextId = 0
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const id = ++nextId
    timers.set(id, { callback, delay })
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id))
  return {
    timers,
    expire() {
      for (const [id, timer] of [...timers]) {
        timers.delete(id)
        timer.callback()
      }
    },
  }
}

function controlledBody(t) {
  let resolve
  let reject
  let start
  const body = new Promise((resolveBody, rejectBody) => {
    resolve = resolveBody
    reject = rejectBody
  })
  const started = new Promise((resolveStarted) => {
    start = resolveStarted
  })
  t.after(async () => {
    resolve({})
    await settle()
  })
  return {
    started,
    resolve,
    reject,
    response(signal) {
      return {
        ok: true,
        status: 200,
        json() {
          const abort = () => reject(new DOMException('Response body aborted', 'AbortError'))
          signal.addEventListener('abort', abort, { once: true })
          start(signal)
          return body.finally(() => signal.removeEventListener('abort', abort))
        },
      }
    },
  }
}

async function expectBodyTimeout(t, request, errorName) {
  const clock = mockTimeouts(t)
  const body = controlledBody(t)
  const caller = new AbortController()
  t.mock.method(globalThis, 'fetch', async (_url, options) => body.response(options.signal))
  // Observe rejections before advancing the virtual clock, including on RED.
  const outcome = request(caller.signal).then(value => ({ value }), error => ({ error }))
  const signal = await body.started
  assert.deepEqual([...clock.timers.values()].map(timer => timer.delay), [timeout], 'timeout must remain armed while response.json() is pending')
  clock.expire()
  assert.equal(signal.aborted, true)
  const { error } = await outcome
  assert.equal(error?.name, errorName)
  assert.match(error.message, /Response body aborted/)
  assert.equal(clock.timers.size, 0)
  assert.equal(globalThis.clearTimeout.mock.callCount(), 1)
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0)
  if (errorName === 'RpcError')
    assert.equal(error.code, -32000)
}

test('REST envelope timeout remains active while consuming the response body', async (t) => {
  const api = new KomariApi({ timeout })
  await expectBodyTimeout(t, () => api.getPublicSettings(), 'ApiError')
})

test('REST raw timeout remains active while consuming the response body', async (t) => {
  const api = new KomariApi({ timeout })
  await expectBodyTimeout(t, () => api.getMe(), 'ApiError')
})

test('RPC timeout remains active while consuming the response body', async (t) => {
  const rpc = new KomariRpc({ timeout, useWebSocket: false })
  await expectBodyTimeout(t, signal => rpc.getClient().call('common:getNodesLatestStatus', {}, signal), 'RpcError')
})

test('polling recovers after an RPC response body times out', async (t) => {
  const clock = mockTimeouts(t)
  const body = controlledBody(t)
  const intervals = new Map()
  const calls = []
  let statusRequests = 0
  const clients = { 'node-a': { uuid: 'node-a', name: 'Node A' } }
  const statuses = { 'node-a': { online: true } }
  const app = { loading: true, connectionError: false, rpcTransportMode: 'http', updateLoginState() {} }
  const nodes = {
    nodes: [],
    wsReconnectAttempts: 0,
    initNodes(value) { this.nodes = Object.values(value) },
    updateWsState() {},
    updateNodeClients() {},
    updateNodeStatuses(value) { this.statuses = value },
    clearNodes() { this.nodes = [] },
  }
  const rpc = new KomariRpc({ timeout, useWebSocket: false })
  const savedDocument = globalThis.document
  globalThis.document = { hidden: false, addEventListener() {} }
  globalThis.__httpBodyPolling = { app, nodes, rpc, RpcError }
  t.after(() => {
    globalThis.document = savedDocument
    delete globalThis.__httpBodyPolling
  })
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'setInterval', (callback) => {
    const id = Symbol('poll')
    intervals.set(id, callback)
    return id
  })
  t.mock.method(globalThis, 'clearInterval', id => intervals.delete(id))
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const request = JSON.parse(options.body)
    calls.push(request.method)
    if (request.method === 'common:getNodesLatestStatus' && ++statusRequests === 2)
      return body.response(options.signal)
    const result = request.method === 'rpc.ping' ? 'pong' : request.method === 'common:getNodes' ? clients : statuses
    return Response.json({ jsonrpc: '2.0', id: request.id, result })
  })
  const manager = await loadSource('src/utils/init.ts', {
    stubs: {
      '@/stores/app': 'export const useAppStore = () => globalThis.__httpBodyPolling.app',
      '@/stores/nodes': 'export const useNodesStore = () => globalThis.__httpBodyPolling.nodes',
      '@/utils/rpc': 'export const getSharedRpc = () => globalThis.__httpBodyPolling.rpc; export const RpcError = globalThis.__httpBodyPolling.RpcError',
      '@/utils/api': 'export const getSharedApi = () => ({ getPublicSettings: async () => ({ theme_settings: {} }), getMe: async () => ({ logged_in: false }) })',
      'vue-sonner': 'export const toast = { warning() {} }',
    },
  })
  t.after(() => manager.destroyInitManager())
  await manager.initApp()
  assert.equal(clock.timers.size, 0)
  assert.equal(intervals.size, 1)
  const tick = [...intervals.values()][0]
  tick()
  const signal = await body.started
  clock.expire()
  assert.equal(signal.aborted, true, 'stalled response bodies must time out to release the polling lock')
  await settle()
  assert.equal(app.connectionError, true)
  tick()
  await settle()
  assert.equal(statusRequests, 3, 'the next scheduled poll must run after the timeout')
  assert.equal(app.connectionError, false)
  assert.deepEqual(nodes.statuses, statuses)
  assert.equal(calls.filter(method => method === 'rpc.ping').length, 1)
  assert.equal(clock.timers.size, 0)
})

test('RPC external cancellation still aborts an active history response body', async (t) => {
  const clock = mockTimeouts(t)
  const body = controlledBody(t)
  const caller = new AbortController()
  const rpc = new KomariRpc({ timeout, useWebSocket: false })
  t.mock.method(globalThis, 'fetch', async (_url, options) => body.response(options.signal))
  const outcome = rpc.getClient().call('public:queryMetrics', {}, caller.signal).catch(error => error)
  const signal = await body.started
  caller.abort()
  assert.equal(signal.aborted, true, 'caller cancellation must reach the response body after headers')
  const error = await outcome
  assert.equal(error.name, 'AbortError')
  assert.equal(clock.timers.size, 0)
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0)
  assert.equal(globalThis.fetch.mock.callCount(), 1, 'cancellation must not retry the history request')
})

const value = { fixture: true }
const paths = [
  { name: 'REST envelope', request: () => new KomariApi({ timeout }).getPublicSettings(), payload: { status: 'success', data: value }, errorName: 'ApiError' },
  { name: 'REST raw', request: () => new KomariApi({ timeout }).getMe(), payload: value, errorName: 'ApiError' },
  { name: 'RPC', request: signal => new KomariRpc({ timeout, useWebSocket: false }).getClient().call('common:getNodesLatestStatus', {}, signal), payload: { jsonrpc: '2.0', id: 1, result: value }, errorName: 'RpcError' },
]

for (const path of paths) {
  for (const failure of [false, true]) {
    test(`${path.name} cleans resources after body ${failure ? 'parse failure' : 'success'}`, async (t) => {
      const clock = mockTimeouts(t)
      const body = controlledBody(t)
      const caller = new AbortController()
      t.mock.method(globalThis, 'fetch', async (_url, options) => body.response(options.signal))
      const outcome = path.request(caller.signal).then(value => ({ value }), error => ({ error }))
      const signal = await body.started
      assert.equal(clock.timers.size, 1, 'timeout must cover the whole body consumption')
      if (path.name === 'RPC')
        assert.equal(getEventListeners(caller.signal, 'abort').length, 1, 'cancellation must remain attached until the body settles')
      if (failure)
        body.reject(new SyntaxError('Invalid response JSON'))
      else
        body.resolve(path.payload)
      const result = await outcome
      if (failure) {
        assert.equal(result.error?.name, path.errorName)
        assert.match(result.error.message, /Invalid response JSON/)
      }
      else {
        assert.deepEqual(result.value, value)
      }
      assert.equal(clock.timers.size, 0)
      assert.equal(getEventListeners(caller.signal, 'abort').length, 0)
      caller.abort()
      clock.expire()
      assert.equal(signal.aborted, false, 'settled requests must retain neither a timeout nor caller listener')
    })
  }
}
