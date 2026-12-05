import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { readFile } from 'node:fs/promises'
// eslint-disable-next-line test/no-import-node-test -- Existing Node entry point.
import test from 'node:test'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { effectScope, ref } from 'vue'
import { loadSource, memoryStorage, settle } from './helpers.mjs'

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function globalValue(t, key, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key])
}
async function drain() { for (let i = 0; i < 4; i++) await settle() }

async function fixture(t, { transport = 'http', start = true } = {}) {
  const document = new EventTarget()
  document.hidden = false
  const window = new EventTarget()
  window.location = { origin: 'http://synthetic.invalid' }
  globalValue(t, 'document', document)
  globalValue(t, 'window', window)
  globalValue(t, 'location', { href: '/current' })
  globalValue(t, 'localStorage', memoryStorage())
  const intervals = new Map()
  let timer = 0
  t.mock.method(globalThis, 'setInterval', (callback, delay) => { const id = ++timer; intervals.set(id, { callback, delay }); return id })
  t.mock.method(globalThis, 'clearInterval', id => intervals.delete(id))
  const state = {
    me: { logged_in: true, uuid: 'A', username: 'A' },
    clients: {
      P: { uuid: 'P', name: 'Public', weight: 0, ipv4: '192.0.2.1', ipv6: '2001:db8::1', version: 'private-version' },
      H: { uuid: 'H', name: 'Hidden', weight: 1, ipv4: '192.0.2.2' },
      O: { uuid: 'O', name: 'No report', weight: 2 },
    },
    statuses: { P: { online: true, cpu: 10 }, H: { online: true, cpu: 90 } },
    hooks: {},
  }
  const calls = []
  const respond = (request, result) => Response.json({ jsonrpc: '2.0', id: request.id, result })
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const path = new URL(url, window.location.origin).pathname
    if (path === '/api/me') {
      calls.push('me')
      return state.hooks.me ? state.hooks.me() : Response.json(state.me)
    }
    if (path === '/api/public')
      return Response.json({ status: 'success', data: { theme_settings: { rpcTransportMode: transport, dataUpdateInterval: 3 } } })
    assert.equal(path, '/api/rpc2', 'no external network')
    const request = JSON.parse(options.body)
    calls.push(request.method)
    if (state.hooks[request.method])
      return state.hooks[request.method](request, options)
    const result = request.method === 'rpc.ping' ? 'pong'
      : request.method === 'common:getNodes' ? state.clients
        : request.method === 'common:getNodesLatestStatus' ? state.statuses
          : request.method === 'common:getRecords' ? { records: [{ client: 'H', task_id: 7, time: '2026-12-04T10:00:00Z', value: 123 }], tasks: [{ id: 7, name: 'private-target' }] }
            : request.method === 'public:getPublicPingTasks' ? [{ id: 7, name: 'private-target' }] : {}
    return respond(request, result)
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  globalValue(t, '__lean3', null)
  const pingSource = await readFile(new URL('../src/composables/useNodePingStats.ts', import.meta.url), 'utf8')
  const manager = await loadSource('src/utils/init.ts', { stubs: {
    '@/composables/useNodePingStats': `${pingSource}\nexport const __entries = sharedPingRecordsCache;`,
    'vue-sonner': `import * as rpc from '@/utils/rpc'; import * as scope from '@/utils/telemetryScope'; import {useNodePingStats,__entries} from '@/composables/useNodePingStats';
      globalThis.__lean3 = {rpc,scope,useNodePingStats,entries:__entries}; export const toast={warning(){}}`,
  } })
  const modules = globalThis.__lean3
  const cleanup = []
  t.after(() => {
    manager.destroyInitManager()
    cleanup.forEach(dispose => dispose())
    assert.equal(intervals.size, 0, 'all interval owners must stop')
    disposePinia(pinia)
    setActivePinia(undefined)
  })
  if (start) { await manager.initApp(); await drain() }
  return {
    manager, state, calls, intervals, document, window, modules, respond, cleanup,
    get nodes() { return pinia._s.get('nodes') },
    get app() { return pinia._s.get('app') },
    get client() { return modules.rpc.getSharedRpc().getClient() },
    async tick() { [...intervals.values()].find(x => x.delay === 3000).callback(); await drain() },
  }
}

for (const code of [401, 403, -32040, -32041]) {
  test(`telemetry ${code} clears the current scope once and fresh Guest may recover publicly`, async (t) => {
    const f = await fixture(t)
    f.state.hooks['common:getNodesLatestStatus'] = request => code > 0
      ? Response.json({ message: 'session is no longer valid' }, { status: code })
      : Response.json({ jsonrpc: '2.0', id: request.id, error: { code, message: 'session is no longer valid' } })
    f.state.me = { logged_in: false, username: 'Guest' }
    await f.tick()
    assert.equal(f.modules.scope.telemetryEpoch.value, 1)
    assert.deepEqual(f.nodes.nodes, [])
    assert.deepEqual(f.nodes.earthNodes, [])
    assert.equal(f.app.isLoggedIn, false)
    assert.equal(f.calls.filter(x => x === 'me').length, 2)
    delete f.state.hooks['common:getNodesLatestStatus']
    f.state.clients = { P: { ...f.state.clients.P, ipv4: '', ipv6: '', version: '' }, O: f.state.clients.O }
    f.state.statuses = { P: f.state.statuses.P }
    await f.tick()
    assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['P', 'O'])
    assert.equal(f.nodes.nodes[0].ipv4, '')
  })
}

test('a rejected batch and continuing rejection do not start a review storm', async (t) => {
  const f = await fixture(t)
  f.state.me = { logged_in: false }
  for (const method of ['common:getNodes', 'common:getNodesLatestStatus'])
    f.state.hooks[method] = () => Response.json({}, { status: 401 })
  await f.tick()
  for (let tick = 0; tick < 3; tick++) await f.tick()
  assert.equal(f.modules.scope.telemetryEpoch.value, 1, 'one rejected cache stays invalid until a successful full snapshot')
  assert.equal(f.calls.filter(x => x === 'me').length, 2, 'continuing denial must not cause recursive or per-tick reviews')
})

test('focus/pageshow coalesce fresh HTTP identity review and A to B invalidates even when both are logged in', async (t) => {
  const f = await fixture(t)
  const review = deferred()
  f.state.hooks.me = () => review.promise
  f.window.dispatchEvent(new Event('focus'))
  f.window.dispatchEvent(new Event('pageshow'))
  await drain()
  assert.equal(f.calls.filter(x => x === 'me').length, 2, 'one fresh HTTP review, not one per adjacent event')
  review.resolve(Response.json({ logged_in: true, uuid: 'B', username: 'B' }))
  await drain()
  assert.equal(f.app.isLoggedIn, true)
  assert.equal(f.modules.scope.telemetryEpoch.value, 1)
  assert.deepEqual(f.nodes.nodes, [], 'A snapshots cannot remain on same-boolean identity replacement')
  assert.deepEqual(f.nodes.earthNodes, [])
  assert.equal(f.calls.filter(x => x === 'me').length, 2)
  f.state.clients = { P: { ...f.state.clients.P, ipv4: '' }, O: f.state.clients.O }
  await f.tick()
  assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['P', 'O'])
  const oldFocus = getEventListeners(f.window, 'focus')[0]
  const oldTick = [...f.intervals.values()][0].callback
  f.manager.destroyInitManager()
  const count = f.calls.length
  oldFocus()
  oldTick()
  f.window.dispatchEvent(new Event('pageshow'))
  await drain()
  assert.equal(f.calls.length, count)
  assert.equal(getEventListeners(f.window, 'focus').length, 0)
  assert.equal(getEventListeners(f.window, 'pageshow').length, 0)
})

test('unavailable or malformed fresh me is unknown, never a fabricated Guest or identity', async (t) => {
  const f = await fixture(t)
  for (const value of [503, null, {}, { logged_in: true }, { logged_in: true, uuid: {} }, { logged_in: 'false' }]) {
    f.state.hooks.me = () => value === 503 ? Response.json({}, { status: 503 }) : Response.json(value)
    f.window.dispatchEvent(new Event('focus'))
    await drain()
    assert.equal(f.app.isLoggedIn, true, 'a failed identity review must retain the confirmed display identity')
    assert.equal(f.modules.scope.telemetryEpoch.value, 0)
    assert.equal(f.nodes.nodes.length, 3)
  }
  f.state.hooks['common:getNodesLatestStatus'] = () => Response.json({}, { status: 401 })
  await f.tick()
  assert.deepEqual(f.nodes.nodes, [], 'failed me must not restore explicitly revoked data')
  assert.equal(f.app.isLoggedIn, true, 'revocation of cache is not confirmed Guest')
})

for (const method of ['common:getNodes', 'common:getNodeRecentStatus', 'public:queryMetrics', 'public:getPingMetricStats']) {
  test(`${method} rejection is observed before callers can swallow it`, async (t) => {
    const f = await fixture(t)
    f.state.hooks[method] = request => Response.json({ jsonrpc: '2.0', id: request.id, error: { code: -32041, message: 'session is no longer valid' } })
    await assert.rejects(f.client.call(method))
    await drain()
    assert.equal(f.modules.scope.telemetryEpoch.value, 1)
    assert.deepEqual(f.nodes.nodes, [])
  })
}

test('2FA challenges, admin/login methods, generic permission text and 5xx are not global revocation', async (t) => {
  const f = await fixture(t)
  for (const method of ['admin:deleteClient', 'public:login', 'common:getRecords']) {
    for (const message of ['2FA code is required', 'Invalid 2FA code']) {
      for (const code of [401, -32041]) {
        f.state.hooks[method] = request => code > 0 ? Response.json({ message }, { status: code })
          : Response.json({ jsonrpc: '2.0', id: request.id, error: { code, message } })
        await assert.rejects(f.client.call(method))
        assert.equal(f.modules.scope.telemetryEpoch.value, 0, `${method}/${code}/${message}`)
      }
    }
  }
  for (const [method, code, message] of [['admin:deleteClient', -32041, 'PermissionDenied'], ['public:login', 403, 'denied'], ['common:getRecords', 503, 'unavailable'], ['common:getRecords', -32000, 'PermissionDenied']]) {
    f.state.hooks[method] = request => code > 0 ? Response.json({ message }, { status: code })
      : Response.json({ jsonrpc: '2.0', id: request.id, error: { code, message } })
    await assert.rejects(f.client.call(method))
  }
  assert.equal(f.modules.scope.telemetryEpoch.value, 0)
  assert.equal(f.app.isLoggedIn, true)
  assert.equal(f.nodes.nodes.length, 3)
  assert.equal(f.calls.filter(x => x === 'me').length, 1)
})

test('scope retirement cancels queued history and rejects late SDK success/error without revoking B', async (t) => {
  const f = await fixture(t)
  const history = deferred()
  const status = deferred()
  t.after(() => { history.resolve(Response.json({ result: {} })); status.resolve(Response.json({ result: {} })) })
  let oldSignal
  f.state.hooks['common:getRecords'] = (_request, options) => { oldSignal = options.signal; return history.promise }
  f.state.hooks['common:getNodesLatestStatus'] = () => status.promise
  const first = f.client.call('common:getRecords').catch(error => error)
  const queued = f.client.call('public:queryMetrics').catch(error => error)
  const oldStatus = f.client.call('common:getNodesLatestStatus').catch(error => error)
  await drain()
  assert.equal(f.calls.includes('public:queryMetrics'), false)
  f.state.me = { logged_in: true, uuid: 'B' }
  f.window.dispatchEvent(new Event('focus'))
  await drain()
  assert.equal(oldSignal.aborted, true, 'scope must use the real fetch cancellation seam')
  assert.equal((await queued).name, 'AbortError', 'queued old-scope history must settle without being sent')
  history.resolve(Response.json({ jsonrpc: '2.0', id: 99, result: { records: [{ client: 'H' }] } }))
  status.resolve(Response.json({ jsonrpc: '2.0', id: 98, error: { code: -32041, message: 'old identity rejected' } }))
  assert.equal((await first).name, 'AbortError', 'even an abort-ignoring transport cannot return stale success')
  assert.equal((await oldStatus).name, 'AbortError')
  await drain()
  assert.equal(f.calls.includes('public:queryMetrics'), false)
  assert.equal(f.modules.scope.telemetryEpoch.value, 1)
  assert.equal(f.app.isLoggedIn, true)
})

for (const shrink of ['membership', 'ipv4', 'ipv6', 'version']) {
  test(`successful full getNodes ${shrink} shrink retires history; status missing reports does not`, async (t) => {
    const f = await fixture(t)
    const scope = effectScope()
    f.cleanup.push(() => scope.stop())
    const ping = scope.run(() => f.modules.useNodePingStats('H'))
    await drain()
    assert.equal(ping.hasData.value, true)
    await f.tick()
    f.state.statuses = { P: f.state.statuses.P }
    await f.tick()
    assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['P', 'H', 'O'], 'latest reports are not the node membership authority')
    assert.equal(f.modules.scope.telemetryEpoch.value, 0)
    f.state.clients = shrink === 'membership' ? { P: f.state.clients.P, O: f.state.clients.O }
      : { ...f.state.clients, P: { ...f.state.clients.P, [shrink]: '' } }
    for (let tick = 0; tick < 19; tick++) await f.tick()
    assert.equal(f.modules.scope.telemetryEpoch.value, 1, 'authoritative metadata shrink must invalidate chart/history owners')
    assert.equal(ping.hasData.value, false)
    await f.tick()
    assert.ok(f.nodes.nodes.some(x => x.uuid === 'O'), 'legitimate never-reported node survives public reload')
    if (shrink === 'membership') assert.ok(!f.nodes.nodes.some(x => x.uuid === 'H'))
    else assert.equal(f.nodes.nodes.find(x => x.uuid === 'P')[shrink], '')
  })
}

test('old poll catch/finally cannot unlock or overwrite the new scope poll', async (t) => {
  const f = await fixture(t)
  const old = deferred(), fresh = deferred()
  t.after(() => { old.resolve(Response.json({ result: {} })); fresh.resolve(Response.json({ result: {} })) })
  f.state.hooks['common:getNodesLatestStatus'] = () => old.promise
  await f.tick()
  const count = f.calls.filter(x => x === 'common:getNodesLatestStatus').length
  f.state.me = { logged_in: true, uuid: 'B' }
  f.window.dispatchEvent(new Event('focus'))
  await drain()
  f.state.clients = { O: f.state.clients.O }
  f.state.hooks['common:getNodesLatestStatus'] = () => fresh.promise
  await f.tick()
  assert.equal(f.calls.filter(x => x === 'common:getNodesLatestStatus').length, count + 1, 'new scope must not wait for obsolete transport settlement')
  old.resolve(Response.json({ error: { code: -32041, message: 'old rejection' } }))
  await drain()
  assert.equal(f.app.connectionError, false)
  await f.tick()
  assert.equal(f.calls.filter(x => x === 'common:getNodesLatestStatus').length, count + 1, 'obsolete finally cannot admit a duplicate current poll')
  fresh.resolve(Response.json({ result: {} }))
  await drain()
  assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['O'])
  assert.equal(f.modules.scope.telemetryEpoch.value, 1)
})

test('Ping resets every retained ref including zero-subscriber entries and old finally cannot clear a new promise', async (t) => {
  const f = await fixture(t)
  const scope = effectScope()
  f.cleanup.push(() => scope.stop())
  const enabled = ref(true)
  const [active, inactive] = scope.run(() => [f.modules.useNodePingStats('H'), f.modules.useNodePingStats('H', { hours: 48, enabled })])
  await drain()
  const a = f.modules.entries.get(24), b = f.modules.entries.get(48)
  const oldDataRef = b.data, oldStatsRef = inactive.stats
  assert.equal(a.data.value.recordsByClient.get('H')[0].value, 123)
  assert.equal(oldStatsRef.value.hasData, true)
  enabled.value = false
  await drain()
  assert.equal(b.subscribers, 0)
  const old = deferred(), fresh = deferred()
  t.after(() => { old.resolve(Response.json({ result: {} })); fresh.resolve(Response.json({ result: {} })) })
  f.state.hooks['common:getRecords'] = () => old.promise
  ;[...f.intervals.values()].find(x => x.delay === 60000).callback()
  await drain()
  const oldPromise = a.promise
  f.state.me = { logged_in: true, uuid: 'B' }
  f.window.dispatchEvent(new Event('focus'))
  await drain()
  assert.equal(a.data.value, null)
  assert.equal(oldDataRef.value, null, 'clearing a Map alone would leave this old shallowRef populated')
  assert.equal(b.lastFetchedAt, 0)
  assert.equal(b.promise, null)
  assert.equal(active.stats.value.hasData, false)
  assert.equal(oldStatsRef.value.hasData, false)
  f.state.hooks['common:getRecords'] = () => fresh.promise
  ;[...f.intervals.values()].find(x => x.delay === 60000).callback()
  await drain()
  assert.notEqual(a.promise, oldPromise, 'new scope must claim a distinct in-flight owner')
  const newPromise = a.promise
  old.resolve(Response.json({ result: { records: [{ client: 'H', task_id: 7, time: '2026-12-04', value: 999 }] } }))
  await drain()
  assert.equal(a.promise, newPromise, 'old finally must not clear the replacement promise')
  assert.equal(a.loading.value, true)
  fresh.resolve(Response.json({ result: { records: [{ client: 'H', task_id: 8, time: '2026-12-04', value: 5 }], tasks: [{ id: 8, name: 'public' }] } }))
  await drain()
  assert.equal(active.avgLatency.value, 5)
  enabled.value = true
  await drain()
  assert.equal([...f.intervals.values()].filter(x => x.delay === 60000).length, 2)
})

test('a scope change replaces an old me owner and obsolete success/finally cannot overwrite or unlock the new review', async (t) => {
  const f = await fixture(t)
  const old = deferred(), fresh = deferred()
  t.after(() => { old.resolve(Response.json({ logged_in: true, uuid: 'A' })); fresh.resolve(Response.json({ logged_in: false })) })
  f.state.hooks.me = () => old.promise
  f.window.dispatchEvent(new Event('focus'))
  await drain()
  f.state.hooks.me = () => fresh.promise
  f.state.hooks['common:getNodesLatestStatus'] = () => Response.json({}, { status: 401 })
  await f.tick()
  assert.equal(f.calls.filter(x => x === 'me').length, 3, 'revocation needs a fresh-scope review, not the old in-flight me')
  old.resolve(Response.json({ logged_in: true, uuid: 'A' }))
  await drain()
  f.window.dispatchEvent(new Event('focus'))
  assert.equal(f.calls.filter(x => x === 'me').length, 3, 'old finally cannot clear the new single flight')
  fresh.resolve(Response.json({ logged_in: false }))
  await drain()
  assert.equal(f.app.isLoggedIn, false)
  assert.deepEqual(f.nodes.nodes, [])
  assert.equal(f.modules.scope.telemetryEpoch.value, 1)
})

test('startup node snapshots wait for the initial identity review before becoming visible', async (t) => {
  const f = await fixture(t, { start: false })
  const me = deferred()
  t.after(() => me.resolve(Response.json({ logged_in: true, uuid: 'A' })))
  f.state.hooks.me = () => me.promise
  const initialization = f.manager.initApp()
  await drain()
  assert.deepEqual(f.nodes.nodes, [], 'parallel startup reads must not publish before identity coordination')
  assert.equal(f.app.loading, true)
  me.resolve(Response.json({ logged_in: true, uuid: 'A' }))
  await initialization
  assert.equal(f.app.isLoggedIn, true)
  assert.equal(f.nodes.nodes.length, 3)
})

class AsyncSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances = []
  static autoOpen = true
  readyState = 0
  sent = []
  constructor(url) {
    this.url = url
    AsyncSocket.instances.push(this)
    if (AsyncSocket.autoOpen) queueMicrotask(() => this.open())
  }
  open() { this.readyState = 1; this.onopen?.({}) }
  send(raw) {
    const request = JSON.parse(raw)
    this.sent.push(request)
    if (request.method === 'rpc.ping') queueMicrotask(() => this.reply(request, 'pong'))
  }
  reply(request, result) { this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) }) }
  close() { this.readyState = 2 }
  finishClose() { this.readyState = 3; this.onclose?.({ code: 1000, reason: '', wasClean: true }) }
}

test('identity replacement retires the real InitManager socket and recovers on HTTP until a fresh manager', async (t) => {
  AsyncSocket.instances = []
  AsyncSocket.autoOpen = true
  globalValue(t, 'WebSocket', AsyncSocket)
  const f = await fixture(t, { transport: 'websocket' })
  const old = AsyncSocket.instances[0]
  assert.equal(f.nodes.wsConnectionState, 'connected')
  f.state.me = { logged_in: true, uuid: 'B' }
  f.window.dispatchEvent(new Event('focus'))
  await drain()
  assert.equal(old.readyState, 2, 'a still-valid A handshake cannot be reused for B')
  assert.equal(f.nodes.wsConnectionState, 'disconnected')
  old.finishClose()
  await drain()
  await f.tick()
  assert.equal(AsyncSocket.instances.length, 1, 'no automatic reuse or reconnect across identity boundaries')
  assert.ok(f.calls.filter(x => x === 'common:getNodes').length >= 2, 'HTTP polling restores current public data')
  f.manager.destroyInitManager()
  await f.manager.initApp()
  await drain()
  assert.equal(AsyncSocket.instances.length, 2, 'a fresh manager may establish a fresh handshake with the configured transport')
})

test('real InitManager retirement isolates async old close/error/message from two new socket pending requests', async (t) => {
  AsyncSocket.instances = []
  AsyncSocket.autoOpen = true
  globalValue(t, 'WebSocket', AsyncSocket)
  const f = await fixture(t, { transport: 'websocket' })
  const old = AsyncSocket.instances[0]
  let oldSettled = 0
  const oldOne = f.client.call('rpc.getVersion').catch(error => { oldSettled++; return error })
  const oldTwo = f.client.call('common:getNodeRecentStatus').catch(error => { oldSettled++; return error })
  await drain()
  assert.equal(f.client.pendingRequests.size, 2)
  f.state.me = { logged_in: true, uuid: 'B' }
  f.window.dispatchEvent(new Event('focus'))
  await drain()
  assert.equal(oldSettled, 2, 'retirement must reject its pending immediately, not await asynchronous close')
  f.client.setTransport(true)
  await f.client.ensureWebSocketConnectedWithPing()
  const current = AsyncSocket.instances[1]
  let settled = 0
  const first = f.client.call('rpc.getVersion').then(value => { settled++; return value }, error => { settled++; throw error })
  const second = f.client.call('common:getNodesLatestStatus').then(value => { settled++; return value }, error => { settled++; throw error })
  first.catch(() => {}); second.catch(() => {})
  await drain()
  assert.equal(f.client.pendingRequests.size, 2)
  const requests = current.sent.filter(x => x.method !== 'rpc.ping')
  old.finishClose()
  old.onerror?.({ type: 'error' })
  old.reply(requests[0], 'forged-old-socket')
  await drain()
  assert.equal(settled, 0, 'old socket callbacks must not reject or resolve either new pending request')
  assert.equal(f.client.pendingRequests.size, 2)
  current.reply(requests[0], 'current-version')
  current.reply(requests[1], {})
  assert.equal(await first, 'current-version')
  assert.deepEqual(await second, {})
  await oldOne; await oldTwo
  assert.equal(f.client.pendingRequests.size, 0)
})

test('retired handshake and its finally cannot clear the new connection promise or publish stale InitManager state', async (t) => {
  AsyncSocket.instances = []
  AsyncSocket.autoOpen = false
  globalValue(t, 'WebSocket', AsyncSocket)
  const f = await fixture(t, { transport: 'websocket' })
  const old = AsyncSocket.instances[0]
  assert.equal(f.nodes.wsConnectionState, 'connecting')
  f.state.me = { logged_in: true, uuid: 'B' }
  f.window.dispatchEvent(new Event('focus'))
  await drain()
  f.client.setTransport(true)
  const connection = f.client.ensureWebSocketConnectedWithPing().catch(error => error)
  const current = AsyncSocket.instances[1]
  const owner = f.client.wsConnectPromise
  f.nodes.updateWsState('connecting', 7)
  old.finishClose()
  await drain()
  assert.equal(f.client.wsConnectPromise, owner, 'old ensure finally must not erase a new connecting owner')
  assert.equal(f.nodes.wsConnectionState, 'connecting', 'old InitManager connect catch must not publish disconnected state')
  current.open()
  await connection
  assert.equal(f.client.wsConnectPromise, null)
  assert.equal(f.client.pendingRequests.size, 0)
})

// Finalization regressions: inherited tests above remain byte-for-byte intact.
for (const code of [401, 403]) {
  test(`fresh me HTTP ${code} retires current telemetry without fabricating Guest or recursive reviews`, async (t) => {
    const f = await fixture(t)
    f.state.hooks.me = () => Response.json({}, { status: code })
    f.window.dispatchEvent(new Event('focus'))
    await drain()
    assert.equal(f.modules.scope.telemetryEpoch.value, 1, 'fresh me rejection must retire its own cache scope')
    assert.deepEqual(f.nodes.nodes, [])
    assert.deepEqual(f.nodes.earthNodes, [])
    assert.equal(f.app.isLoggedIn, true, 'HTTP rejection is not a confirmed Guest identity')
    assert.equal(f.calls.filter(x => x === 'me').length, 3, 'only one replacement review after rejection')
    await drain()
    assert.equal(f.calls.filter(x => x === 'me').length, 3, 'continuing me rejection must not recursively review')
  })
}

for (const code of [401, 403, -32040, -32041]) {
  test(`health rpc.ping ${code} rejection shares the telemetry invalidation boundary`, async (t) => {
    const f = await fixture(t)
    f.state.hooks['rpc.ping'] = request => code > 0
      ? Response.json({ message: 'session rejected' }, { status: code })
      : Response.json({ jsonrpc: '2.0', id: request.id, error: { code, message: 'session rejected' } })
    await assert.rejects(f.modules.rpc.getSharedRpc().ping())
    assert.equal(f.modules.scope.telemetryEpoch.value, 1, 'ping rejection must clear the same cache as telemetry reads')
    assert.deepEqual(f.nodes.nodes, [])
    assert.deepEqual(f.nodes.earthNodes, [])
    await drain()
    assert.equal(f.calls.filter(x => x === 'me').length, 2)
    assert.equal(f.app.isLoggedIn, true)
  })
}

for (const code of [401, 403, -32040, -32041]) {
  test(`WebSocket handshake ping ${code} rejection retires the real manager instead of retrying`, async (t) => {
    AsyncSocket.instances = []
    AsyncSocket.autoOpen = true
    class RejectedPingSocket extends AsyncSocket {
      send(raw) {
        const request = JSON.parse(raw)
        this.sent.push(request)
        assert.equal(request.method, 'rpc.ping')
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code, message: 'session rejected' } }) }))
      }
    }
    globalValue(t, 'WebSocket', RejectedPingSocket)
    const f = await fixture(t, { transport: 'websocket' })
    assert.equal(f.modules.scope.telemetryEpoch.value, 1, 'private handshake ping must observe authentication refusal')
    assert.deepEqual(f.nodes.nodes, [])
    assert.deepEqual(f.nodes.earthNodes, [])
    assert.equal(f.nodes.wsConnectionState, 'disconnected')
    assert.equal(f.nodes.wsReconnectAttempts, 0, 'explicit denial must not schedule five reconnect attempts')
    await f.tick()
    assert.equal(AsyncSocket.instances.length, 1)
    assert.equal(f.nodes.nodes.length, 3, 'normal current-scope HTTP can recover after a rejected handshake')
  })
}

test('startup completed SDK snapshots cannot publish after scope changes while initial me is held', async (t) => {
  const f = await fixture(t, { start: false })
  const me = deferred()
  t.after(() => me.resolve(Response.json({ logged_in: true, uuid: 'A' })))
  f.state.hooks.me = () => me.promise
  const completed = new Set()
  for (const method of ['common:getNodes', 'common:getNodesLatestStatus']) {
    f.state.hooks[method] = request => {
      const response = f.respond(request, method === 'common:getNodes' ? f.state.clients : f.state.statuses)
      const json = response.json.bind(response)
      response.json = async () => { const data = await json(); completed.add(method); return data }
      return response
    }
  }
  const initialization = f.manager.initApp()
  await drain()
  assert.equal(completed.size, 2, 'both real SDK HTTP bodies completed before scope retirement')
  assert.deepEqual(f.nodes.nodes, [])
  const published = []
  const { watch } = await import('vue')
  f.cleanup.push(watch(() => [f.nodes.nodes.map(x => x.uuid), f.nodes.earthNodes.map(x => x.uuid)], value => published.push(value.flat()), { flush: 'sync' }))
  delete f.state.hooks.me
  f.state.me = { logged_in: false }
  f.modules.scope.invalidateTelemetry(0)
  await drain()
  me.resolve(Response.json({ logged_in: true, uuid: 'A' }))
  await initialization
  assert.deepEqual(f.nodes.nodes, [], 'already-successful old SDK values still need a commit-time fence')
  assert.deepEqual(f.nodes.earthNodes, [])
  assert.equal(published.some(uuids => uuids.includes('H')), false, 'old private nodes must never be transiently published')
  f.state.clients = { O: f.state.clients.O }
  f.state.statuses = {}
  await f.tick()
  assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['O'], 'fresh HTTP snapshot may repopulate the current scope')
})

test('startup scope retirement stays on HTTP until a new manager even with WebSocket configured', async (t) => {
  AsyncSocket.instances = []
  AsyncSocket.autoOpen = true
  globalValue(t, 'WebSocket', AsyncSocket)
  const f = await fixture(t, { start: false, transport: 'websocket' })
  const me = deferred()
  t.after(() => me.resolve(Response.json({ logged_in: true, uuid: 'A' })))
  f.state.hooks.me = () => me.promise
  const initialization = f.manager.initApp()
  await drain()
  delete f.state.hooks.me
  f.modules.scope.invalidateTelemetry(0)
  await drain()
  me.resolve(Response.json({ logged_in: true, uuid: 'A' }))
  await initialization
  await drain()
  assert.equal(AsyncSocket.instances.length, 0, 'startup config must not undo the scope watch HTTP fence')
  assert.equal(f.nodes.wsConnectionState, 'disconnected')
  f.state.clients = { O: f.state.clients.O }
  await f.tick()
  assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['O'])
  assert.equal(AsyncSocket.instances.length, 0)
  f.manager.destroyInitManager()
  await f.manager.initApp()
  await drain()
  assert.equal(AsyncSocket.instances.length, 1, 'only a fresh manager may restore configured WebSocket transport')
})

test('startup scope abort of pending node reads still starts the existing HTTP poll recovery', async (t) => {
  const f = await fixture(t, { start: false })
  let pending = 0
  for (const method of ['common:getNodes', 'common:getNodesLatestStatus']) {
    f.state.hooks[method] = (_request, options) => new Promise((_resolve, reject) => {
      pending++
      options.signal.addEventListener('abort', () => reject(new DOMException('retired', 'AbortError')), { once: true })
    })
  }
  const initialization = f.manager.initApp().then(() => ({ ok: true }), error => ({ error }))
  await drain()
  assert.equal(pending, 2, 'both old real SDK reads are in flight')
  for (const method of ['common:getNodes', 'common:getNodesLatestStatus']) delete f.state.hooks[method]
  f.state.clients = { O: f.state.clients.O }
  f.state.statuses = {}
  f.modules.scope.invalidateTelemetry(0)
  const result = await initialization
  assert.equal(result.ok, true, 'obsolete startup abort must not permanently bypass polling setup')
  assert.equal(f.app.loading, false)
  assert.equal(f.app.connectionError, false)
  assert.deepEqual(f.nodes.nodes, [])
  assert.equal([...f.intervals.values()].filter(x => x.delay === 3000).length, 1)
  await f.tick()
  assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['O'])
  assert.deepEqual(f.nodes.earthNodes.map(x => x.uuid), ['O'])
})

test('mixed successful nodes and denied status batches do not rearm rejection until a full snapshot commits', async (t) => {
  const f = await fixture(t)
  const held = []
  f.state.hooks['common:getNodesLatestStatus'] = request => {
    const response = deferred()
    held.push({ request, response })
    return response.promise
  }
  t.after(() => held.forEach(x => x.response.resolve(Response.json({}, { status: 401 }))))
  for (let tick = 0; tick < 4; tick++) {
    await f.tick()
    assert.equal(held.length, tick + 1)
    assert.equal(f.calls.filter(x => x === 'common:getNodes').length, tick + 2, 'real SDK metadata success completes before each held denial')
    held[tick].response.resolve(Response.json({}, { status: 401 }))
    await drain()
    assert.equal(f.modules.scope.telemetryEpoch.value, 1, 'uncommitted successful metadata must not reset the rejected batch latch')
    assert.equal(f.calls.filter(x => x === 'me').length, 2, 'mixed continuing denial must not add a fresh me per tick')
    assert.deepEqual(f.nodes.nodes, [])
    assert.deepEqual(f.nodes.earthNodes, [])
  }
  delete f.state.hooks['common:getNodesLatestStatus']
  f.state.clients = { O: f.state.clients.O }
  f.state.statuses = {}
  await f.tick()
  assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['O'], 'a fully successful current batch may recover')
  const meCount = f.calls.filter(x => x === 'me').length
  await f.tick()
  assert.equal(f.calls.filter(x => x === 'me').length, meCount, 'ordinary status-only ticks do not review identity')
  f.state.hooks['common:getNodesLatestStatus'] = () => Response.json({}, { status: 403 })
  await f.tick()
  assert.equal(f.modules.scope.telemetryEpoch.value, 2, 'a committed full snapshot rearms a later real refusal')
  assert.equal(f.calls.filter(x => x === 'me').length, meCount + 1)
})

for (const status of [401, 503]) {
  test(`obsolete startup health HTTP ${status} cannot publish errors or redirect the new scope`, async (t) => {
    const f = await fixture(t, { start: false })
    const health = deferred()
    t.after(() => health.resolve(Response.json({}, { status })))
    f.state.hooks['rpc.ping'] = () => health.promise
    const initialization = f.manager.initApp().then(() => ({ ok: true }), error => ({ error }))
    await drain()
    f.modules.scope.invalidateTelemetry(0)
    await drain()
    health.resolve(Response.json({}, { status }))
    const result = await initialization
    assert.equal(f.app.connectionError, false, 'old health catch must not publish a backend error into a new scope')
    assert.equal(location.href, '/current', 'an old private-site refusal cannot redirect a new scope')
    assert.equal(result.ok, true, 'retired health must not prevent current HTTP recovery')
    assert.deepEqual(f.nodes.nodes, [])
    f.state.clients = { O: f.state.clients.O }
    await f.tick()
    assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['O'])
  })
}

for (const code of [403, -32040, -32041]) {
  test(`startup health ${code} refusal clears telemetry without blocking HTTP recovery`, async (t) => {
    const f = await fixture(t, { start: false })
    const health = deferred()
    t.after(() => health.resolve(Response.json({}, { status: 403 })))
    f.state.hooks['rpc.ping'] = () => health.promise
    const initialization = f.manager.initApp().then(() => ({ ok: true }), error => ({ error }))
    await drain()
    assert.equal(f.nodes.nodes.length, 3)
    health.resolve(code > 0 ? Response.json({}, { status: code })
      : Response.json({ jsonrpc: '2.0', id: 1, error: { code, message: 'session rejected' } }))
    const result = await initialization
    assert.equal(f.modules.scope.telemetryEpoch.value, 1)
    assert.deepEqual(f.nodes.nodes, [])
    assert.deepEqual(f.nodes.earthNodes, [])
    assert.equal(result.ok, true, 'authentication refusal is a cache boundary, not a permanent backend outage')
    assert.equal(f.app.connectionError, false)
    assert.equal(location.href, '/current', 'only the legacy private-site 401 path redirects')
    await f.tick()
    assert.equal(f.nodes.nodes.length, 3)
  })
}

for (const message of ['2FA code is required', 'Invalid 2FA code']) {
  test(`startup health ${message} is not a private-site logout or redirect`, async (t) => {
    const f = await fixture(t, { start: false })
    f.state.hooks['rpc.ping'] = () => Response.json({ message }, { status: 401 })
    await f.manager.initApp().catch(error => error)
    await drain()
    assert.equal(f.modules.scope.telemetryEpoch.value, 0)
    assert.equal(location.href, '/current', 'a 2FA challenge is not the private-site 401 redirect')
    assert.equal(f.app.isLoggedIn, true)
    assert.equal(f.nodes.nodes.length, 3)
  })
}

test('health refusal cannot redirect a replacement scope entered before its manager catch', async (t) => {
  const f = await fixture(t, { start: false })
  const health = deferred()
  t.after(() => health.resolve(Response.json({}, { status: 401 })))
  f.state.hooks['rpc.ping'] = () => health.promise
  const initialization = f.manager.initApp().then(() => ({ ok: true }), error => ({ error }))
  await drain()
  const { watch } = await import('vue')
  f.cleanup.push(watch(f.modules.scope.telemetryEpoch, epoch => {
    if (epoch === 1) f.modules.scope.invalidateTelemetry(1)
  }, { flush: 'sync' }))
  health.resolve(Response.json({}, { status: 401 }))
  const result = await initialization
  await drain()
  assert.equal(f.modules.scope.telemetryEpoch.value, 2)
  assert.equal(location.href, '/current', 'the original health refusal is obsolete after a second boundary')
  assert.equal(f.app.connectionError, false)
  assert.equal(result.ok, true)
  assert.deepEqual(f.nodes.nodes, [])
})

for (const status of [401, 403]) {
  test(`obsolete me HTTP ${status} cannot retire or unlock a replacement review`, async (t) => {
    const f = await fixture(t)
    const old = deferred(), fresh = deferred()
    t.after(() => { old.resolve(Response.json({}, { status })); fresh.resolve(Response.json({ logged_in: true, uuid: 'B' })) })
    f.state.hooks.me = () => old.promise
    f.window.dispatchEvent(new Event('focus'))
    await drain()
    f.state.hooks.me = () => fresh.promise
    f.modules.scope.invalidateTelemetry(0)
    await drain()
    old.resolve(Response.json({}, { status }))
    await drain()
    assert.equal(f.modules.scope.telemetryEpoch.value, 1)
    f.window.dispatchEvent(new Event('focus'))
    assert.equal(f.calls.filter(x => x === 'me').length, 3, 'obsolete finally cannot unlock the replacement me owner')
    fresh.resolve(Response.json({ logged_in: true, uuid: 'B' }))
    await drain()
    f.state.clients = { O: f.state.clients.O }
    await f.tick()
    assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['O'])
    assert.equal(f.app.isLoggedIn, true)
    assert.equal(f.modules.scope.telemetryEpoch.value, 1)
  })
}

test('startup private-site HTTP 401 still redirects after clearing old telemetry', async (t) => {
  const f = await fixture(t, { start: false })
  const health = deferred()
  t.after(() => health.resolve(Response.json({}, { status: 401 })))
  f.state.hooks['rpc.ping'] = () => health.promise
  const initialization = f.manager.initApp()
  await drain()
  assert.equal(f.nodes.nodes.length, 3)
  health.resolve(Response.json({}, { status: 401 }))
  await initialization
  assert.equal(f.modules.scope.telemetryEpoch.value, 1)
  assert.deepEqual(f.nodes.nodes, [])
  assert.deepEqual(f.nodes.earthNodes, [])
  assert.equal(location.href, '/admin')
  assert.equal(f.app.connectionError, false)
})

test('rpc.ping 2FA challenges do not revoke current telemetry or trigger identity reviews', async (t) => {
  const f = await fixture(t)
  for (const code of [401, 403, -32040, -32041]) {
    for (const message of ['2FA code is required', 'Invalid 2FA code']) {
      f.state.hooks['rpc.ping'] = request => code > 0 ? Response.json({ message }, { status: code })
        : Response.json({ jsonrpc: '2.0', id: request.id, error: { code, message } })
      await assert.rejects(f.modules.rpc.getSharedRpc().ping(), error => error.code === code && error.message === message)
    }
  }
  assert.equal(f.modules.scope.telemetryEpoch.value, 0)
  assert.equal(f.nodes.nodes.length, 3)
  assert.equal(f.app.isLoggedIn, true)
  assert.equal(f.calls.filter(x => x === 'me').length, 1)
})

for (const entered of [false, true]) {
  test(`${entered ? 'entered' : 'queued'} reconnect callback cannot reopen or publish across scope retirement`, async (t) => {
    AsyncSocket.instances = []
    AsyncSocket.autoOpen = true
    globalValue(t, 'WebSocket', AsyncSocket)
    const f = await fixture(t, { transport: 'websocket' })
    const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout
    const callbacks = [], token = {}
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
      if (delay === 3000) { callbacks.push(callback); return token }
      return realSetTimeout(callback, delay, ...args)
    })
    t.mock.method(globalThis, 'clearTimeout', id => { if (id !== token) realClearTimeout(id) })
    AsyncSocket.instances[0].finishClose()
    assert.equal(callbacks.length, 1, 'the real socket close scheduled a reconnect')
    let reconnect
    if (entered) {
      AsyncSocket.autoOpen = false
      reconnect = callbacks[0]()
      await drain()
      assert.equal(AsyncSocket.instances.length, 2)
      assert.equal(f.nodes.wsConnectionState, 'connecting')
    }
    f.modules.scope.invalidateTelemetry(0)
    await drain()
    const sockets = AsyncSocket.instances.length
    if (entered) await reconnect
    else await callbacks[0]()
    await drain()
    assert.equal(AsyncSocket.instances.length, sockets, 'obsolete callback must not establish another handshake')
    assert.equal(f.nodes.wsConnectionState, 'disconnected')
    assert.equal(f.nodes.wsReconnectAttempts, 0)
    assert.equal(callbacks.length, 1, 'no obsolete catch may schedule another reconnect')
    await f.tick()
    assert.equal(f.nodes.nodes.length, 3, 'the existing HTTP poll remains usable')
    assert.equal(AsyncSocket.instances.length, sockets)
    f.manager.destroyInitManager()
    const count = f.calls.length
    await callbacks[0]()
    assert.equal(f.calls.length, count, 'destroyed reconnect callbacks stay permanently inert')
  })
}

test('destroyed startup node and health catches cannot publish into a fresh manager scope', async (t) => {
  const f = await fixture(t, { start: false })
  const held = []
  for (const method of ['rpc.ping', 'common:getNodes', 'common:getNodesLatestStatus']) {
    f.state.hooks[method] = () => { const response = deferred(); held.push(response); return response.promise }
  }
  const initialization = f.manager.initApp()
  await drain()
  assert.equal(held.length, 3)
  f.manager.destroyInitManager()
  f.modules.scope.invalidateTelemetry(0)
  for (const method of ['rpc.ping', 'common:getNodes', 'common:getNodesLatestStatus']) delete f.state.hooks[method]
  f.state.clients = { O: f.state.clients.O }
  f.state.statuses = {}
  await f.manager.initApp()
  held.forEach(response => response.resolve(Response.json({}, { status: 401 })))
  await initialization
  await drain()
  assert.equal(f.modules.scope.telemetryEpoch.value, 1)
  assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['O'])
  assert.deepEqual(f.nodes.earthNodes.map(x => x.uuid), ['O'])
  assert.equal(f.app.connectionError, false)
  assert.equal(location.href, '/current')
  assert.equal([...f.intervals.values()].filter(x => x.delay === 3000).length, 1)
})

test('continuing health denial cannot borrow an unrelated single epoch advance before manager catch', async (t) => {
  const f = await fixture(t, { start: false })
  const me = deferred(), completed = deferred(), release = deferred()
  t.after(() => { me.resolve(Response.json({ logged_in: true, uuid: 'A' })); release.resolve() })
  f.modules.scope.invalidateTelemetry(0, true)
  f.state.hooks.me = async () => (await me.promise).clone()
  f.state.hooks['rpc.ping'] = () => Response.json({}, { status: 401 })
  const rpc = f.modules.rpc.getSharedRpc(), ping = rpc.ping.bind(rpc)
  t.mock.method(rpc, 'ping', async () => {
    try { return await ping() }
    catch (error) { completed.resolve(error); await release.promise; throw error }
  })
  const initialization = f.manager.initApp().then(() => ({ ok: true }), error => ({ error }))
  assert.equal((await completed.promise).code, 401, 'the real SDK processed a current continuing denial')
  assert.equal(f.modules.scope.telemetryEpoch.value, 1, 'the rejected latch prevented another epoch advance')
  f.modules.scope.invalidateTelemetry(1)
  release.resolve()
  me.resolve(Response.json({ logged_in: true, uuid: 'A' }))
  const result = await initialization
  assert.equal(f.modules.scope.telemetryEpoch.value, 2)
  assert.equal(location.href, '/current', 'a later unrelated boundary cannot make this old refusal current again')
  assert.equal(f.app.connectionError, false)
  assert.equal(result.ok, true)
})

// C01: use only the real destroy/initApp boundary, never test-side invalidation.
test('C01 destroyed startup HTTP 401 cannot revoke a committed replacement manager', async (t) => {
  const f = await fixture(t, { start: false })
  const old = deferred()
  t.after(() => old.resolve(Response.json({}, { status: 401 })))
  let oldSignal
  f.state.hooks['common:getNodesLatestStatus'] = (_request, options) => {
    oldSignal = options.signal
    return old.promise // Deliberately ignore abort, so late SDK settlement is exercised.
  }
  const initialization = f.manager.initApp().then(() => ({ ok: true }), error => ({ error }))
  await drain()
  assert.ok(oldSignal, 'A status must already be inside the real HTTP SDK')
  assert.equal(oldSignal.aborted, false)
  f.manager.destroyInitManager()
  assert.equal(f.intervals.size, 0)
  delete f.state.hooks['common:getNodesLatestStatus']
  f.state.me = { logged_in: true, uuid: 'B' }
  f.state.clients = { B: { uuid: 'B', name: 'Replacement', weight: 0, ipv4: '192.0.2.20' } }
  f.state.statuses = { B: { online: true, cpu: 42 } }
  await f.manager.initApp()
  await drain()
  assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['B'], 'B full snapshot must commit before A settles')
  assert.deepEqual(f.nodes.earthNodes.map(x => x.uuid), ['B'])
  assert.equal(f.nodes.nodes[0].cpu, 42)
  const epoch = f.modules.scope.telemetryEpoch.value
  const nodes = JSON.stringify(f.nodes.nodes), earth = JSON.stringify(f.nodes.earthNodes)
  const timers = [...f.intervals.entries()]
  const reviews = f.calls.filter(x => x === 'me').length
  assert.equal(timers.length, 1, 'only B owns a poll interval')
  old.resolve(Response.json({ message: 'retired A refused' }, { status: 401 }))
  await initialization
  await drain()
  assert.equal(f.modules.scope.telemetryEpoch.value, epoch, 'retired A refusal must not advance B epoch')
  assert.equal(JSON.stringify(f.nodes.nodes), nodes, 'retired A refusal must not clear B nodes')
  assert.equal(JSON.stringify(f.nodes.earthNodes), earth, 'retired A refusal must not clear B Earth')
  assert.equal(f.app.connectionError, false)
  assert.equal(f.app.loading, false)
  assert.equal(location.href, '/current')
  assert.equal(f.calls.filter(x => x === 'me').length, reviews, 'no obsolete identity review')
  assert.deepEqual([...f.intervals.entries()], timers, 'B keeps the exact interval owner')
  assert.equal(oldSignal.aborted, true, 'product destroy must retire the actual SDK request signal')
  f.state.statuses.B.cpu = 43
  await f.tick()
  assert.equal(f.nodes.nodes[0].cpu, 43, 'B polling remains usable')
})

for (const [phase, method] of [
  ['startup', 'rpc.ping'],
  ['startup', 'common:getNodes'],
  ['startup', 'common:getNodesLatestStatus'],
  ['poll', 'common:getNodes'],
  ['poll', 'common:getNodesLatestStatus'],
]) {
  for (const outcome of [401, 403, -32040, -32041, 'success', 503]) {
    test(`C01 retired ${phase} ${method} ${outcome} preserves B snapshot and pending timer owners`, async (t) => {
      const f = await fixture(t, { start: phase === 'poll' })
      const old = deferred(), current = deferred()
      t.after(() => { old.resolve(Response.json({ result: {} })); current.resolve(Response.json({ result: {} })) })
      const timeouts = new Map()
      const set = globalThis.setTimeout, clear = globalThis.clearTimeout
      t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
        const id = set(() => { timeouts.delete(id); callback(...args) }, delay)
        timeouts.set(id, delay)
        return id
      })
      t.mock.method(globalThis, 'clearTimeout', id => { timeouts.delete(id); clear(id) })
      let oldRequest, oldSignal
      const oldResult = method === 'rpc.ping' ? 'pong'
        : structuredClone(method === 'common:getNodes' ? f.state.clients : f.state.statuses)
      f.state.hooks[method] = (request, options) => {
        oldRequest = request
        oldSignal = options.signal
        return old.promise // An abort-ignoring fetch must not bypass SDK ownership.
      }
      const oldTick = phase === 'poll' ? [...f.intervals.values()][0].callback : null
      const initialization = phase === 'startup'
        ? f.manager.initApp().then(() => ({ ok: true }), error => ({ error })) : f.tick()
      await drain()
      assert.ok(oldRequest, 'the old request must enter the real SDK before destroy')
      assert.equal(oldSignal.aborted, false)
      assert.equal(timeouts.size, 1, 'only A held HTTP request timeout remains')
      const oldTimeouts = new Set(timeouts.keys())
      f.manager.destroyInitManager()
      assert.equal(f.intervals.size, 0, 'A interval is stopped by the product')
      delete f.state.hooks[method]
      f.state.me = { logged_in: true, uuid: 'B' }
      f.state.clients = { B: { uuid: 'B', name: 'Replacement', weight: 0, ipv4: '192.0.2.20' } }
      f.state.statuses = { B: { online: true, cpu: 42 } }
      await f.manager.initApp()
      await drain()
      assert.deepEqual(f.nodes.nodes.map(x => x.uuid), ['B'], 'B commits before A transport settlement')
      assert.deepEqual(f.nodes.earthNodes.map(x => x.uuid), ['B'])
      assert.equal(f.nodes.nodes[0].cpu, 42)
      const snapshot = () => ({
        epoch: f.modules.scope.telemetryEpoch.value,
        nodes: JSON.stringify(f.nodes.nodes), earth: JSON.stringify(f.nodes.earthNodes),
        connectionError: f.app.connectionError, loading: f.app.loading, loggedIn: f.app.isLoggedIn,
        ws: f.nodes.wsConnectionState, attempts: f.nodes.wsReconnectAttempts, href: location.href,
        reviews: f.calls.filter(x => x === 'me').length,
      })
      const committed = snapshot(), intervals = [...f.intervals.entries()]
      assert.equal(intervals.length, 1)
      assert.equal(committed.connectionError, false)
      let currentRequest, currentSignal
      f.state.hooks['common:getNodesLatestStatus'] = (request, options) => {
        currentRequest = request; currentSignal = options.signal
        return current.promise
      }
      await f.tick()
      assert.ok(currentRequest, 'B owns an independent current SDK poll')
      const currentTimeouts = new Map([...timeouts].filter(([id]) => !oldTimeouts.has(id)))
      assert.equal(currentTimeouts.size, 1, 'B has one real pending SDK timeout')
      const currentCalls = f.calls.length
      old.resolve(outcome === 'success' ? f.respond(oldRequest, oldResult)
        : outcome > 0 ? Response.json({ message: 'retired A response' }, { status: outcome })
          : Response.json({ jsonrpc: '2.0', id: oldRequest.id, error: { code: outcome, message: 'retired A refused' } }))
      await initialization
      await drain()
      assert.deepEqual(snapshot(), committed, 'late A settlement must not revoke or overwrite any committed B state')
      assert.deepEqual([...f.intervals.entries()], intervals, 'B keeps the exact interval callback/token')
      assert.deepEqual(timeouts, currentTimeouts, 'A settlement must clear only A timeout, never B timeout')
      assert.equal(currentSignal.aborted, false, 'B current request remains live')
      if ([401, 403, -32040, -32041].includes(outcome))
        assert.equal(oldSignal.aborted, true, 'destroy retired the actual A SDK signal before refusal side effects')
      oldTick?.()
      await f.tick()
      assert.equal(f.calls.length, currentCalls, 'old callbacks/finally cannot admit a duplicate B poll')
      current.resolve(f.respond(currentRequest, { B: { online: true, cpu: 43 } }))
      await drain()
      assert.equal(f.nodes.nodes[0].uuid, 'B')
      assert.equal(f.nodes.nodes[0].cpu, 43, 'B held poll still commits normally')
      assert.equal(timeouts.size, 0, 'all request timeouts are released')
      assert.deepEqual([...f.intervals.entries()], intervals)
    })
  }
}

test('C01 replacement manager still invalidates on its own current HTTP denial', async (t) => {
  const f = await fixture(t)
  f.manager.destroyInitManager()
  await f.manager.initApp()
  await drain()
  assert.ok(f.nodes.nodes.length > 0)
  assert.ok(f.nodes.earthNodes.length > 0)
  const epoch = f.modules.scope.telemetryEpoch.value
  f.state.hooks['common:getNodesLatestStatus'] = () => Response.json({}, { status: 403 })
  await f.tick()
  assert.equal(f.modules.scope.telemetryEpoch.value, epoch + 1, 'do not suppress B real denial to hide C01')
  assert.deepEqual(f.nodes.nodes, [])
  assert.deepEqual(f.nodes.earthNodes, [])
})
