import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
// eslint-disable-next-line test/no-import-node-test -- Use the project's built-in Node runner.
import test from 'node:test'
import { loadSource, settle } from './helpers.mjs'

async function setup(t) {
  const savedWindow = globalThis.window
  globalThis.window = { location: { origin: 'https://example.test' } }
  const sockets = []
  class Socket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSED = 3
    readyState = Socket.CONNECTING
    sent = []
    closeCalls = 0
    constructor(url) {
      this.url = url
      sockets.push(this)
    }

    open() {
      this.readyState = Socket.OPEN
      this.onopen?.({})
    }

    send(raw) {
      if (this.sendError)
        throw this.sendError
      this.sent.push(JSON.parse(raw))
    }

    result(id, result) {
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id, result }) })
    }

    error(id, code, message) {
      this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) })
    }

    close() {
      this.closeCalls++
      this.remoteClose('closed by client')
    }

    remoteClose(reason = 'remote close') {
      this.readyState = Socket.CLOSED
      this.onclose?.({ reason, code: 1000 })
    }
  }
  const savedSocket = globalThis.WebSocket
  globalThis.WebSocket = Socket
  const { KomariRpc } = await loadSource('src/utils/rpc.ts')
  const timers = new Map()
  let nextTimer = 0
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const id = ++nextTimer
    timers.set(id, { callback, delay })
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id))
  const rpc = new KomariRpc({ useWebSocket: true, timeout: 12345 })
  const client = rpc.getClient()
  t.after(async () => {
    rpc.close()
    await settle()
    globalThis.window = savedWindow
    globalThis.WebSocket = savedSocket
  })
  return {
    rpc,
    client,
    sockets,
    timers,
    fireTimeout() {
      const [id, { callback }] = [...timers][0]
      timers.delete(id)
      callback()
    },
  }
}

function observe(promise) {
  const observed = { outcome: undefined }
  observed.done = promise.then(
    value => (observed.outcome = { value }),
    error => (observed.outcome = { error }),
  )
  return observed
}

function abortListeners(signal) {
  return getEventListeners(signal, 'abort').length
}

test('aborting one sent WebSocket call releases only its resources and ignores its late response', async (t) => {
  const f = await setup(t)
  const firstController = new AbortController()
  const secondController = new AbortController()
  const first = observe(f.rpc.getNodeRecentStatus('node-a', 12, firstController.signal))
  const second = observe(f.client.call('rpc.ping', undefined, secondController.signal))
  assert.equal(f.sockets.length, 1)
  const socket = f.sockets[0]
  socket.open()
  await settle()
  assert.equal(socket.sent.length, 2)
  assert.deepEqual(socket.sent[0].params, { uuid: 'node-a', limit: 12 }, 'optional signal must not change existing positional parameters')
  firstController.abort()
  await settle()
  assert.equal(first.outcome?.error?.name, 'AbortError', 'the sent call must reject immediately on abort')
  assert.equal(f.client.pendingRequests.size, 1)
  assert.equal(f.timers.size, 1)
  assert.equal(abortListeners(firstController.signal), 0)
  assert.equal(abortListeners(secondController.signal), 1)
  assert.equal(socket.closeCalls, 0, 'cancellation must not close a shared socket')
  socket.result(socket.sent[0].id, { records: ['obsolete'] })
  await settle()
  assert.equal(first.outcome.error.name, 'AbortError')
  assert.equal(second.outcome, undefined)
  socket.result(socket.sent[1].id, 'pong')
  await second.done
  assert.equal(second.outcome.value, 'pong')
  assert.equal(f.client.pendingRequests.size, 0)
  assert.equal(f.timers.size, 0)
  assert.equal(abortListeners(secondController.signal), 0)
})

test('cancelling a connecting WebSocket caller rejects immediately without disturbing other waiters', async (t) => {
  const f = await setup(t)
  const controller = new AbortController()
  const cancelled = observe(f.client.call('rpc.getVersion', undefined, controller.signal))
  const healthy = observe(f.client.call('rpc.ping'))
  const socket = f.sockets[0]
  assert.equal(socket.readyState, 0)
  controller.abort()
  await settle()
  assert.equal(cancelled.outcome?.error?.name, 'AbortError', 'caller cancellation must not wait for the shared connection handshake')
  assert.equal(abortListeners(controller.signal), 0)
  assert.equal(f.client.pendingRequests.size, 0)
  assert.equal(f.timers.size, 1, 'the shared connect timeout still belongs to the healthy waiter')
  assert.equal(socket.closeCalls, 0)
  socket.open()
  await settle()
  assert.deepEqual(socket.sent.map(r => r.method), ['rpc.ping'], 'the cancelled waiter must never send after the socket opens')
  socket.result(socket.sent[0].id, 'pong')
  await healthy.done
  assert.equal(healthy.outcome.value, 'pong')
  assert.equal(f.timers.size, 0)
})

test('a synchronous WebSocket send failure releases pending timer and abort listener', async (t) => {
  const f = await setup(t)
  const controller = new AbortController()
  const failed = observe(f.client.call('rpc.ping', undefined, controller.signal))
  const socket = f.sockets[0]
  socket.sendError = new Error('send failed')
  socket.open()
  await settle()
  assert.equal(failed.outcome?.error?.message, 'send failed')
  assert.equal(f.client.pendingRequests.size, 0, 'throwing send must not leave a pending entry')
  assert.equal(f.timers.size, 0, 'throwing send must clear its timeout')
  assert.equal(abortListeners(controller.signal), 0)
  assert.equal(socket.closeCalls, 0)
})

test('abort between socket open and request dispatch never sends the obsolete call', async (t) => {
  const f = await setup(t)
  const controller = new AbortController()
  const cancelled = observe(f.client.call('rpc.getVersion', undefined, controller.signal))
  const socket = f.sockets[0]
  socket.open()
  controller.abort()
  await settle()
  assert.equal(cancelled.outcome?.error?.name, 'AbortError', 'readiness completion must not lose cancellation before dispatch')
  assert.equal(socket.sent.length, 0)
  assert.equal(f.client.pendingRequests.size, 0)
  assert.equal(f.timers.size, 0)
  assert.equal(abortListeners(controller.signal), 0)
})

for (const ending of ['success', 'server-error', 'timeout', 'remote-close', 'client-close', 'transport-change']) {
  test(`sent WebSocket ${ending} clears the same pending resources`, async (t) => {
    const f = await setup(t)
    const controller = new AbortController()
    const call = observe(f.client.call('rpc.ping', undefined, controller.signal))
    const socket = f.sockets[0]
    socket.open()
    await settle()
    assert.equal(f.client.pendingRequests.size, 1)
    assert.equal(f.timers.size, 1)
    assert.equal(abortListeners(controller.signal), 1)
    const id = socket.sent[0].id
    if (ending === 'success')
      socket.result(id, 'pong')
    else if (ending === 'server-error')
      socket.error(id, -32602, 'invalid parameters')
    else if (ending === 'timeout')
      f.fireTimeout()
    else if (ending === 'remote-close')
      socket.remoteClose('peer closed')
    else if (ending === 'client-close')
      f.client.close()
    else
      f.client.setTransport(false)
    await call.done
    if (ending === 'success')
      assert.equal(call.outcome.value, 'pong')
    else if (ending === 'server-error')
      assert.equal(call.outcome.error.code, -32602)
    else if (ending === 'timeout')
      assert.equal(call.outcome.error.code, -32001)
    else
      assert.equal(call.outcome.error.code, -32000)
    assert.equal(f.client.pendingRequests.size, 0)
    assert.equal(f.timers.size, 0)
    assert.equal(abortListeners(controller.signal), 0)
    const outcome = call.outcome
    controller.abort()
    socket.result(id, 'too late')
    await settle()
    assert.equal(call.outcome, outcome, 'late abort/response must not resettle a completed call')
  })
}

for (const ending of ['error', 'close', 'timeout', 'close-after-open']) {
  test(`connection ${ending} removes caller abort listeners`, async (t) => {
    const f = await setup(t)
    const controller = new AbortController()
    const call = observe(f.client.call('rpc.ping', undefined, controller.signal))
    const socket = f.sockets[0]
    if (ending === 'error') {
      socket.onerror({ type: 'error' })
    }
    else if (ending === 'close') {
      socket.remoteClose('handshake closed')
    }
    else if (ending === 'timeout') {
      f.fireTimeout()
    }
    else {
      socket.open()
      socket.remoteClose('closed before dispatch')
    }
    await call.done
    assert.ok(call.outcome.error)
    assert.equal(socket.sent.length, 0)
    assert.equal(f.client.pendingRequests.size, 0)
    assert.equal(f.timers.size, 0)
    assert.equal(abortListeners(controller.signal), 0)
  })
}

test('pre-aborted realtime and history calls never create a WebSocket', async (t) => {
  const f = await setup(t)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(f.rpc.getNodeRecentStatus('node-a', 7, controller.signal), { name: 'AbortError' })
  await assert.rejects(f.client.call('common:getRecords', { hours: 1 }, controller.signal), { name: 'AbortError' })
  assert.equal(f.sockets.length, 0)
  assert.equal(f.timers.size, 0)
  assert.equal(abortListeners(controller.signal), 0)
})

test('history cancellation during connection releases the queue without closing the shared connection', async (t) => {
  const f = await setup(t)
  const firstController = new AbortController()
  const queuedController = new AbortController()
  const first = observe(f.client.call('common:getRecords', { hours: 1 }, firstController.signal))
  const cancelledQueue = observe(f.client.call('common:getRecords', { hours: 2 }, queuedController.signal))
  const latest = observe(f.client.call('common:getRecords', { hours: 3 }))
  queuedController.abort()
  firstController.abort()
  await settle()
  assert.equal(first.outcome.error.name, 'AbortError')
  assert.equal(cancelledQueue.outcome.error.name, 'AbortError')
  assert.equal(f.sockets.length, 1)
  const socket = f.sockets[0]
  assert.equal(socket.closeCalls, 0)
  socket.open()
  await settle()
  assert.deepEqual(socket.sent.map(r => r.params.hours), [3])
  socket.result(socket.sent[0].id, { records: [] })
  await latest.done
  assert.deepEqual(latest.outcome.value, { records: [] })
  assert.equal(f.client.pendingRequests.size, 0)
  assert.equal(f.timers.size, 0)
})

test('an aborted sent history call lets the next window run before any late response', async (t) => {
  const f = await setup(t)
  const controller = new AbortController()
  const first = observe(f.client.call('common:getRecords', { hours: 1 }, controller.signal))
  const latest = observe(f.client.call('common:getRecords', { hours: 6 }))
  const socket = f.sockets[0]
  socket.open()
  await settle()
  assert.deepEqual(socket.sent.map(r => r.params.hours), [1])
  controller.abort()
  await settle()
  assert.equal(first.outcome.error.name, 'AbortError')
  assert.deepEqual(socket.sent.map(r => r.params.hours), [1, 6])
  socket.result(socket.sent[0].id, { records: ['old'] })
  assert.equal(latest.outcome, undefined)
  socket.result(socket.sent[1].id, { records: ['new'] })
  await latest.done
  assert.deepEqual(latest.outcome.value, { records: ['new'] })
  assert.equal(f.client.pendingRequests.size, 0)
  assert.equal(f.timers.size, 0)
})

test('WebSocket ping retains its dedicated timeout positional parameter', async (t) => {
  const f = await setup(t)
  const ping = observe(f.client.ensureWebSocketConnectedWithPing(765))
  const socket = f.sockets[0]
  socket.open()
  await settle()
  assert.deepEqual(socket.sent.map(r => r.method), ['rpc.ping'])
  assert.deepEqual(Array.from(f.timers.values(), timer => timer.delay), [765])
  f.fireTimeout()
  await ping.done
  assert.equal(ping.outcome.error.code, -32001)
  assert.equal(f.client.pendingRequests.size, 0)
  assert.equal(f.timers.size, 0)
  assert.equal(socket.closeCalls, 0)
})
