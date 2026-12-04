import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- Use the existing Node runner.
import test from 'node:test'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { loadSource, memoryStorage, settle } from './helpers.mjs'

function replaceGlobal(t, key, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.after(() => {
    if (previous)
      Object.defineProperty(globalThis, key, previous)
    else
      delete globalThis[key]
  })
}

async function setup(t) {
  const intervals = new Map()
  const calls = []
  let nextInterval = 0
  const state = { status: 200, loggedIn: true }
  const clients = {
    public: { uuid: 'public', name: 'Public', weight: 0, group: '', ipv4: '198.51.100.10' },
    hidden: { uuid: 'hidden', name: 'Private node', weight: 1, group: 'private', ipv4: '192.0.2.20' },
  }
  const statuses = { public: { online: true, cpu: 10 }, hidden: { online: true, cpu: 99 } }
  const document = new EventTarget()
  document.hidden = false
  replaceGlobal(t, 'document', document)
  replaceGlobal(t, 'localStorage', memoryStorage())
  replaceGlobal(t, 'location', { href: '/current' })
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const path = new URL(url, 'http://synthetic.invalid').pathname
    if (path === '/api/me') {
      calls.push({ path })
      return Response.json({ logged_in: state.loggedIn, uuid: state.loggedIn ? 'admin-a' : undefined, username: state.loggedIn ? 'Admin' : 'Guest' })
    }
    if (path === '/api/public')
      return Response.json({ status: 'success', data: { theme_settings: { rpcTransportMode: 'http', dataUpdateInterval: 3 } } })
    assert.equal(path, '/api/rpc2', 'fixture must not make external network requests')
    const request = JSON.parse(options.body)
    calls.push({ path, method: request.method })
    if (state.status !== 200)
      return Response.json({ message: 'unauthorized' }, { status: state.status })
    let result
    if (request.method === 'rpc.ping')
      result = 'pong'
    else if (request.method === 'common:getNodes')
      result = state.loggedIn ? clients : { public: { ...clients.public, ipv4: '' } }
    else if (request.method === 'common:getNodesLatestStatus')
      result = state.loggedIn ? statuses : { public: statuses.public }
    else
      assert.fail(`Unexpected fixture method ${request.method}`)
    return Response.json({ jsonrpc: '2.0', id: request.id, result })
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  const manager = await loadSource('src/utils/init.ts', {
    stubs: { 'vue-sonner': 'export const toast = { warning() {} }' },
  })
  t.mock.method(globalThis, 'setInterval', (callback, delay) => {
    const id = ++nextInterval
    intervals.set(id, { callback, delay })
    return id
  })
  t.mock.method(globalThis, 'clearInterval', id => intervals.delete(id))
  t.after(() => {
    manager.destroyInitManager()
    assert.equal(intervals.size, 0)
    disposePinia(pinia)
    setActivePinia(undefined)
  })
  await manager.initApp()
  await settle()
  return {
    manager, state, calls, intervals, document,
    get app() { return pinia._s.get('app') },
    get nodes() { return pinia._s.get('nodes') },
    async tick() {
      assert.equal(intervals.size, 1)
      ;[...intervals.values()][0].callback()
      await settle()
    },
  }
}

test('confirmed HTTP 401 removes private node and Earth snapshots instead of retaining the old identity', async (t) => {
  const f = await setup(t)
  assert.equal(f.app.isLoggedIn, true)
  assert.equal(f.nodes.nodes.find(node => node.uuid === 'hidden').ipv4, '192.0.2.20')
  assert.equal(f.nodes.earthNodes.length, 2)
  f.state.status = 401
  f.state.loggedIn = false
  await f.tick()
  assert.deepEqual(f.nodes.nodes, [], 'a confirmed authentication failure must release all privileged node snapshots')
  assert.deepEqual(f.nodes.earthNodes, [], 'sampled Earth data must not retain privileged objects')
  assert.equal(f.app.isLoggedIn, false, 'confirmed revocation must not leave the old identity flag')
})
