import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
// eslint-disable-next-line test/no-import-node-test -- Use the project's built-in Node runner.
import test from 'node:test'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { loadSource, memoryStorage, settle } from './helpers.mjs'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function setup(t, { transport = 'http', interval = 3 } = {}) {
  const calls = { ping: 0, clients: 0, status: 0, settings: 0, me: 0 }
  const gates = {}
  const intervals = new Map()
  const timeouts = new Map()
  let nextTimer = 0
  const clients = { 'node-a': { uuid: 'node-a', name: 'Node A', weight: 0 } }
  const statuses = { 'node-a': { online: true, cpu: 7 } }
  const ws = { connects: [], transports: [], closes: 0, closeListeners: new Set(), errorListeners: new Set() }
  const client = {
    setTransport(value) {
      ws.transports.push(value)
      if (ws.transportError)
        throw ws.transportError
    },
    ensureWebSocketConnectedWithPing(timeout) {
      ws.connects.push(timeout)
      return gates.connect ?? Promise.resolve()
    },
    close() { ws.closes++ },
    onWebSocketClose(listener) {
      ws.closeListeners.add(listener)
      return () => ws.closeListeners.delete(listener)
    },
    onWebSocketError(listener) {
      ws.errorListeners.add(listener)
      return () => ws.errorListeners.delete(listener)
    },
  }
  const rpc = {
    async ping() {
      calls.ping++
      return gates.ping ?? 'pong'
    },
    async getNodes() {
      calls.clients++
      return gates.clients ?? clients
    },
    async getNodesLatestStatus() {
      calls.status++
      return gates.status ?? statuses
    },
    getClient: () => client,
    close() { client.close() },
  }
  const api = {
    async getPublicSettings() {
      calls.settings++
      return gates.settings ?? { theme_settings: { dataUpdateInterval: interval, rpcTransportMode: transport } }
    },
    async getMe() {
      calls.me++
      return gates.me ?? { logged_in: false }
    },
  }
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const document = new EventTarget()
  document.hidden = false
  const location = { href: '/current' }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: memoryStorage() })
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location })
  const pinia = createPinia()
  setActivePinia(pinia)
  globalThis.__lean2Init = { rpc, api }
  const manager = await loadSource('src/utils/init.ts', {
    stubs: {
      '@/utils/api': 'export const getSharedApi = () => globalThis.__lean2Init.api',
      '@/utils/rpc': `export const getSharedRpc = () => globalThis.__lean2Init.rpc;
        export class RpcError extends Error { constructor(code, message) { super(message); this.code = code } }
        globalThis.__lean2Init.RpcError = RpcError`,
    },
  })
  t.mock.method(globalThis, 'setInterval', (callback, delay) => {
    const id = ++nextTimer
    intervals.set(id, { callback, delay })
    return id
  })
  t.mock.method(globalThis, 'clearInterval', id => intervals.delete(id))
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const id = ++nextTimer
    timeouts.set(id, { callback, delay })
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', id => timeouts.delete(id))
  t.after(() => {
    try {
      manager.destroyInitManager()
      disposePinia(pinia)
      setActivePinia(undefined)
    }
    finally {
      if (savedDocument)
        Object.defineProperty(globalThis, 'document', savedDocument)
      else
        delete globalThis.document
      if (savedStorage)
        Object.defineProperty(globalThis, 'localStorage', savedStorage)
      else
        delete globalThis.localStorage
      if (savedLocation)
        Object.defineProperty(globalThis, 'location', savedLocation)
      else
        delete globalThis.location
      delete globalThis.__lean2Init
    }
  })
  return {
    manager,
    document,
    location,
    intervals,
    timeouts,
    calls,
    gates,
    clients,
    statuses,
    ws,
    RpcError: globalThis.__lean2Init.RpcError,
    // Both stores are the real source modules instantiated by InitManager.
    get app() { return pinia._s.get('app') },
    get nodes() { return pinia._s.get('nodes') },
  }
}

test('destroy removes the visibility listener and a fresh manager is the only polling owner', async (t) => {
  const f = await setup(t)
  await f.manager.initApp()
  await f.manager.initApp()
  assert.equal(getEventListeners(f.document, 'visibilitychange').length, 1)
  assert.equal(f.intervals.size, 1)
  f.manager.destroyInitManager()
  assert.equal(getEventListeners(f.document, 'visibilitychange').length, 0, 'destroy must release the document reference to the old manager')
  const stoppedCalls = { ...f.calls }
  f.document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  assert.deepEqual(f.calls, stoppedCalls, 'visibility changes after destroy must not send RPC requests')
  assert.equal(f.intervals.size, 0, 'visibility changes must not resurrect a destroyed poll timer')

  for (let cycle = 0; cycle < 3; cycle++) {
    await f.manager.initApp()
    assert.equal(getEventListeners(f.document, 'visibilitychange').length, 1)
    const statusCalls = f.calls.status
    f.document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    assert.equal(f.calls.status, statusCalls + 1, 'only the current manager may refresh on foreground visibility')
    assert.equal(f.intervals.size, 1)
    f.manager.destroyInitManager()
    assert.equal(getEventListeners(f.document, 'visibilitychange').length, 0)
    assert.equal(f.intervals.size, 0)
  }
})

test('callbacks already queued before destroy cannot restart polling or issue requests', async (t) => {
  const f = await setup(t)
  await f.manager.initApp()
  const visibility = getEventListeners(f.document, 'visibilitychange')[0]
  const tick = [...f.intervals.values()][0].callback
  f.manager.destroyInitManager()
  const stoppedCalls = { ...f.calls }
  visibility(new Event('visibilitychange'))
  tick()
  await settle()
  assert.deepEqual(f.calls, stoppedCalls, 'already queued callbacks must not admit work after destroy')
  assert.equal(f.intervals.size, 0)
  assert.equal(getEventListeners(f.document, 'visibilitychange').length, 0)
})

test('destroy during initialization discards late startup data and never starts a timer', async (t) => {
  const f = await setup(t)
  const pending = Object.fromEntries(['ping', 'clients', 'status', 'settings', 'me'].map(key => [key, deferred()]))
  for (const [key, gate] of Object.entries(pending))
    f.gates[key] = gate.promise
  const initialization = f.manager.initApp()
  assert.deepEqual(f.calls, { ping: 1, clients: 1, status: 1, settings: 1, me: 1 })
  await settle()
  f.manager.destroyInitManager()
  const settings = f.app.publicSettings
  pending.ping.resolve('pong')
  pending.clients.resolve(f.clients)
  pending.status.resolve(f.statuses)
  pending.settings.resolve({ theme_settings: { rpcTransportMode: 'http', dataUpdateInterval: 3 } })
  pending.me.resolve({ logged_in: true })
  await initialization
  await settle()
  assert.equal(f.nodes.nodes.length, 0, 'late initialization data must not recreate cleared nodes')
  assert.equal(f.nodes.earthNodes.length, 0)
  assert.equal(f.app.publicSettings, settings, 'destroyed initialization must not publish stale settings')
  assert.equal(f.app.isLoggedIn, false, 'destroyed initialization must not publish stale identity')
  assert.equal(f.app.loading, true, 'late initialization must not mutate the loading state')
  assert.equal(f.intervals.size, 0)
  assert.equal(getEventListeners(f.document, 'visibilitychange').length, 0)
})

test('a destroyed poll cannot overwrite the replacement manager with its late result', async (t) => {
  const f = await setup(t)
  await f.manager.initApp()
  const clients = deferred()
  const status = deferred()
  f.gates.clients = clients.promise
  f.gates.status = status.promise
  const tick = [...f.intervals.values()][0].callback
  tick()
  assert.equal(f.calls.status, 2, 'the old poll must have started before destroy')
  f.manager.destroyInitManager()
  f.gates.clients = null
  f.gates.status = null
  await f.manager.initApp()
  f.app.connectionError = true
  clients.resolve({ 'node-old': { uuid: 'node-old', name: 'Obsolete', weight: 0 } })
  status.resolve({ 'node-old': { online: true, cpu: 99 } })
  await settle()
  assert.deepEqual(f.nodes.nodes.map(node => node.uuid), ['node-a'], 'late poll results must not replace the new manager data')
  assert.equal(f.nodes.nodes[0].cpu, 7)
  assert.equal(f.app.connectionError, true, 'late success must not clear a newer connection error')
  assert.equal(f.intervals.size, 1)
  assert.equal(getEventListeners(f.document, 'visibilitychange').length, 1)
})

test('a destroyed poll failure cannot mark the replacement manager as unavailable', async (t) => {
  const f = await setup(t)
  await f.manager.initApp()
  const status = deferred()
  f.gates.status = status.promise
  const tick = [...f.intervals.values()][0].callback
  tick()
  assert.equal(f.calls.status, 2)
  f.manager.destroyInitManager()
  f.gates.status = null
  await f.manager.initApp()
  status.reject(new Error('obsolete poll failed'))
  await settle()
  assert.equal(f.app.connectionError, false, 'failure from an obsolete poll must not overwrite the new connection state')
  assert.deepEqual(f.nodes.nodes.map(node => node.uuid), ['node-a'])
  assert.equal(f.intervals.size, 1)
})

test('destroy during WebSocket connection prevents late subscriptions and connection-state writes', async (t) => {
  const f = await setup(t, { transport: 'websocket' })
  const connection = deferred()
  f.gates.connect = connection.promise
  await f.manager.initApp()
  assert.deepEqual(f.ws.connects, [10000])
  assert.equal(f.nodes.wsConnectionState, 'connecting')
  f.manager.destroyInitManager()
  f.app.connectionError = true
  connection.resolve()
  await settle()
  assert.equal(f.ws.closeListeners.size, 0, 'late connect success must not subscribe a destroyed manager')
  assert.equal(f.ws.errorListeners.size, 0)
  assert.equal(f.nodes.wsConnectionState, 'connecting', 'late connect success must not publish a connected state')
  assert.equal(f.app.connectionError, true)
  assert.equal(f.intervals.size, 0)
})

test('a connection rejected after destroy must not schedule a reconnect', async (t) => {
  const f = await setup(t, { transport: 'websocket' })
  const connection = deferred()
  f.gates.connect = connection.promise
  await f.manager.initApp()
  f.manager.destroyInitManager()
  connection.reject(new Error('obsolete connection failed'))
  await settle()
  assert.equal(f.timeouts.size, 0, 'late connection failure must not recreate a reconnect timer')
  assert.equal(f.nodes.wsConnectionState, 'connecting')
  assert.equal(f.nodes.wsReconnectAttempts, 0)
  assert.equal(f.ws.closeListeners.size, 0)
  assert.equal(f.ws.errorListeners.size, 0)
})

test('a queued reconnect callback cannot close the shared client after destroy', async (t) => {
  const f = await setup(t, { transport: 'websocket' })
  await f.manager.initApp()
  await settle()
  const closed = [...f.ws.closeListeners][0]
  closed({ event: { code: 1006, reason: '', wasClean: false }, manuallyClosed: false, url: 'ws://test' })
  assert.equal(f.timeouts.size, 1)
  const reconnect = [...f.timeouts.values()][0]
  assert.equal(reconnect.delay, 3000)
  f.manager.destroyInitManager()
  assert.equal(f.timeouts.size, 0, 'destroy must clear the scheduled reconnect')
  const closes = f.ws.closes
  const connects = f.ws.connects.length
  await reconnect.callback()
  await settle()
  assert.equal(f.ws.closes, closes, 'already queued reconnect work must not close a client used by a newer manager')
  assert.equal(f.ws.connects.length, connects)
  assert.equal(f.ws.closeListeners.size, 0)
  assert.equal(f.ws.errorListeners.size, 0)
  assert.equal(f.timeouts.size, 0)
})

test('a queued WebSocket close notification cannot restart a destroyed manager', async (t) => {
  const f = await setup(t, { transport: 'websocket' })
  await f.manager.initApp()
  await settle()
  const closed = [...f.ws.closeListeners][0]
  f.manager.destroyInitManager()
  closed({ event: { code: 1006, reason: '', wasClean: false }, manuallyClosed: false, url: 'ws://test' })
  assert.equal(f.timeouts.size, 0, 'an unsubscribed close callback must not schedule reconnect work')
  assert.equal(f.nodes.wsConnectionState, 'connected')
  assert.equal(f.nodes.wsReconnectAttempts, 0)
  assert.equal(f.ws.closeListeners.size, 0)
  assert.equal(f.ws.errorListeners.size, 0)
})

test('a stale user-info failure cannot log out the replacement manager', async (t) => {
  const f = await setup(t)
  const me = deferred()
  f.gates.me = me.promise
  const initialization = f.manager.initApp()
  await settle()
  f.manager.destroyInitManager()
  f.gates.me = null
  await f.manager.initApp()
  f.app.updateLoginState(true)
  me.reject(new Error('obsolete identity request failed'))
  await initialization
  await settle()
  assert.equal(f.app.isLoggedIn, true, 'an old initialization failure must not overwrite newer login state')
  assert.equal(f.intervals.size, 1)
})

test('a startup failure after destroy preserves rejection without releasing another lifecycle loading state', async (t) => {
  const f = await setup(t)
  const clients = deferred()
  f.gates.clients = clients.promise
  const outcome = f.manager.initApp().catch(error => error)
  await settle()
  f.manager.destroyInitManager()
  const failure = new Error('obsolete node initialization failed')
  clients.reject(failure)
  assert.equal(await outcome, failure, 'startup failure must retain its rejection contract')
  assert.equal(f.app.loading, true, 'obsolete initialization must not release the current loading state')
  assert.equal(f.nodes.nodes.length, 0)
  assert.equal(f.intervals.size, 0)
})

test('a late failed startup health check cannot mark a destroyed lifecycle as unavailable', async (t) => {
  const f = await setup(t)
  const ping = deferred()
  f.gates.ping = ping.promise
  const outcome = f.manager.initApp().catch(error => error)
  await settle()
  f.manager.destroyInitManager()
  ping.reject(new Error('obsolete health request failed'))
  assert.match((await outcome).message, /Backend service unavailable/)
  assert.equal(f.app.connectionError, false, 'health errors must not write connection state after destroy')
  assert.equal(f.app.loading, true)
  assert.equal(f.nodes.nodes.length, 0)
  assert.equal(f.intervals.size, 0)
})

test('a stale private-site health response cannot redirect or log out a newer lifecycle', async (t) => {
  const f = await setup(t)
  const ping = deferred()
  f.gates.ping = ping.promise
  const initialization = f.manager.initApp()
  await settle()
  f.manager.destroyInitManager()
  f.app.updateLoginState(true)
  ping.reject(new f.RpcError(401, 'obsolete private-site response'))
  await initialization
  assert.equal(f.location.href, '/current', 'obsolete health responses must not redirect the current page')
  assert.equal(f.app.isLoggedIn, true)
  assert.equal(f.app.loading, true)
  assert.equal(f.intervals.size, 0)
})

test('visibility preserves foreground and background cadence without extra identity or health requests', async (t) => {
  const f = await setup(t)
  await f.manager.initApp()
  assert.equal([...f.intervals.values()][0].delay, 3000)
  f.document.hidden = true
  f.document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  assert.equal([...f.intervals.values()][0].delay, 15000)
  assert.deepEqual(f.calls, { ping: 1, clients: 1, status: 1, settings: 1, me: 1 }, 'backgrounding must not cause an immediate extra request')
  f.document.hidden = false
  f.document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  assert.equal([...f.intervals.values()][0].delay, 3000)
  assert.deepEqual(f.calls, { ping: 1, clients: 2, status: 2, settings: 1, me: 1 })
  for (let tick = 0; tick < 19; tick++) {
    const timer = [...f.intervals.values()][0]
    timer.callback()
    await settle()
  }
  assert.deepEqual(f.calls, { ping: 1, clients: 2, status: 21, settings: 1, me: 1 }, 'metadata remains unchanged for the next nineteen ticks')
  const timer = [...f.intervals.values()][0]
  timer.callback()
  await settle()
  assert.deepEqual(f.calls, { ping: 1, clients: 3, status: 22, settings: 1, me: 1 }, 'metadata refresh remains on the twenty-tick boundary')
  assert.equal(f.intervals.size, 1)
  assert.equal(getEventListeners(f.document, 'visibilitychange').length, 1)
})

test('background polling never speeds up a configured interval longer than fifteen seconds', async (t) => {
  const f = await setup(t, { interval: 30 })
  await f.manager.initApp()
  assert.equal([...f.intervals.values()][0].delay, 30000)
  f.document.hidden = true
  f.document.dispatchEvent(new Event('visibilitychange'))
  assert.equal([...f.intervals.values()][0].delay, 30000)
  assert.equal(f.calls.status, 1)
})

for (const result of ['success', 'failure']) {
  test(`destroy during reconnect ignores late ${result} without restoring subscriptions or timers`, async (t) => {
    const f = await setup(t, { transport: 'websocket' })
    await f.manager.initApp()
    await settle()
    const closed = [...f.ws.closeListeners][0]
    const info = { event: { code: 1006, reason: '', wasClean: false }, manuallyClosed: true, url: 'ws://test' }
    closed(info)
    assert.equal(f.timeouts.size, 0, 'manual close must not trigger reconnect')
    closed({ ...info, manuallyClosed: false })
    const [id, timer] = [...f.timeouts][0]
    f.timeouts.delete(id)
    const connection = deferred()
    f.gates.connect = connection.promise
    const reconnect = timer.callback()
    assert.equal(f.ws.connects.length, 2, 'the real reconnect attempt must be in flight before destroy')
    assert.equal(f.nodes.wsConnectionState, 'connecting')
    f.manager.destroyInitManager()
    f.app.connectionError = true
    if (result === 'success')
      connection.resolve()
    else
      connection.reject(new Error('obsolete reconnect failed'))
    await reconnect
    await settle()
    assert.equal(f.nodes.wsConnectionState, 'connecting')
    assert.equal(f.nodes.wsReconnectAttempts, 1)
    assert.equal(f.app.connectionError, true)
    assert.equal(f.ws.closeListeners.size, 0)
    assert.equal(f.ws.errorListeners.size, 0)
    assert.equal(f.timeouts.size, 0)
    assert.equal(f.intervals.size, 0)
  })
}

test('active WebSocket failures retain five three-second retries and HTTP fallback with polling', async (t) => {
  const f = await setup(t, { transport: 'websocket' })
  const connection = deferred()
  f.gates.connect = connection.promise
  await f.manager.initApp()
  connection.reject(new Error('connection unavailable'))
  await settle()
  for (let attempt = 1; attempt <= 5; attempt++) {
    assert.equal(f.timeouts.size, 1)
    const [id, timer] = [...f.timeouts][0]
    assert.equal(timer.delay, 3000)
    assert.equal(f.nodes.wsReconnectAttempts, attempt)
    f.timeouts.delete(id)
    const retryConnection = deferred()
    f.gates.connect = retryConnection.promise
    const retry = timer.callback()
    retryConnection.reject(new Error('retry unavailable'))
    await retry
    await settle()
  }
  assert.deepEqual(f.ws.connects, [10000, 10000, 10000, 10000, 10000, 10000])
  assert.equal(f.ws.transports.at(-1), false, 'retry exhaustion must still select HTTP transport')
  assert.equal(f.nodes.wsConnectionState, 'disconnected')
  assert.equal(f.nodes.wsReconnectAttempts, 5)
  assert.equal(f.timeouts.size, 0)
  assert.equal(f.intervals.size, 1)
  const timer = [...f.intervals.values()][0]
  timer.callback()
  await settle()
  assert.deepEqual(f.calls, { ping: 1, clients: 2, status: 2, settings: 1, me: 1 }, 'HTTP fallback must keep polling without new identity or health requests')
})

test('a rejected reconnect setup resumed after destroy cannot schedule another retry', async (t) => {
  const f = await setup(t, { transport: 'websocket' })
  await f.manager.initApp()
  await settle()
  const closed = [...f.ws.closeListeners][0]
  closed({ event: { code: 1006, reason: '', wasClean: false }, manuallyClosed: false, url: 'ws://test' })
  const [id, timer] = [...f.timeouts][0]
  f.timeouts.delete(id)
  f.ws.transportError = new Error('reconnect transport setup failed')
  const reconnect = timer.callback()
  // connectWebSocket's rejected Promise is already being awaited here.
  f.manager.destroyInitManager()
  await reconnect
  assert.equal(f.timeouts.size, 0, 'the reconnect catch must not schedule another retry after destroy')
  assert.equal(f.nodes.wsReconnectAttempts, 1)
  assert.equal(f.ws.closeListeners.size, 0)
  assert.equal(f.ws.errorListeners.size, 0)
})
