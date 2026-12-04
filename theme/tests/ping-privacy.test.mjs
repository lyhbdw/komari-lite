import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- Use the built-in Node runner.
import test from 'node:test'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createPinia, setActivePinia } from 'pinia'
import { createRenderer, nextTick } from 'vue'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let moduleId = 0

// Bundle the real source in memory and resolve only this checkout's packages.
async function loadSource(path, stubs = {}) {
  const result = await build({
    entryPoints: [resolve(root, path)],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    alias: { '@': resolve(root, 'src') },
    define: { 'import.meta.env': '{}' },
    plugins: [{
      name: 'ping-privacy-seams',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (args.path in stubs)
            return { path: args.path, namespace: 'stub' }
          if (!args.path.startsWith('.') && !args.path.startsWith('/') && !args.path.startsWith('@/'))
            return { path: import.meta.resolve(args.path), external: true }
        })
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'ts', resolveDir: root }))
      },
    }],
  })
  return import(`data:text/javascript;base64,${Buffer.from(`${result.outputFiles[0].text}\n// module-${++moduleId}`).toString('base64')}`)
}

function storage(entries = {}) {
  const data = new Map(Object.entries(entries))
  const reads = []
  const writes = []
  return {
    get length() { return data.size },
    key: index => [...data.keys()][index] ?? null,
    getItem(key) { reads.push(key); return data.get(key) ?? null },
    setItem(key, value) { writes.push(key); data.set(key, String(value)) },
    removeItem: key => data.delete(key),
    snapshots: () => Object.fromEntries([...data].filter(([key]) => key.startsWith('komari-theme-lite:node-ping-stats:'))),
    reads,
    writes,
  }
}

function setGlobal(t, key, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.after(() => {
    if (previous)
      Object.defineProperty(globalThis, key, previous)
    else
      delete globalThis[key]
  })
}

const renderer = createRenderer({
  createElement: type => ({ type, children: [] }),
  createText: text => ({ text }),
  createComment: text => ({ text }),
  setText: (node, text) => { node.text = text },
  setElementText: (node, text) => { node.text = text },
  parentNode: node => node.parent ?? null,
  nextSibling: () => null,
  insert: (node, parent) => { node.parent = parent; parent.children.push(node) },
  remove: (node) => { if (node.parent) node.parent.children = node.parent.children.filter(child => child !== node) },
  patchProp() {},
})

async function settle() {
  for (let index = 0; index < 8; index++) {
    await Promise.resolve()
    await nextTick()
  }
}

async function environment(t, entries = {}) {
  const localStorage = storage(entries)
  setGlobal(t, 'window', { localStorage })
  setGlobal(t, 'localStorage', localStorage)
  setGlobal(t, 'document', { hidden: false })
  const intervals = new Map()
  const timeouts = new Map()
  let nextTimer = 0
  let now = Date.parse('2026-12-03T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'setInterval', (callback) => {
    const id = ++nextTimer
    intervals.set(id, callback)
    return id
  })
  t.mock.method(globalThis, 'clearInterval', id => intervals.delete(id))
  t.mock.method(globalThis, 'setTimeout', (callback) => {
    const id = ++nextTimer
    timeouts.set(id, callback)
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', id => timeouts.delete(id))
  let latency = 123
  const calls = []
  setGlobal(t, '__pingPrivacyCall', async (method, params) => {
    calls.push({ method, params })
    return method === 'common:getRecords'
      ? { records: [{ client: 'private-node', task_id: 7, time: new Date(now).toISOString(), value: latency }], tasks: [{ id: 7, name: 'private-target' }] }
      : [{ id: 7, name: 'private-target' }]
  })
  const { useNodePingStats } = await loadSource('src/composables/useNodePingStats.ts', {
    '@/utils/rpc': 'export const getSharedRpc = () => ({ getClient: () => ({ call: globalThis.__pingPrivacyCall }) })',
  })
  function mount() {
    let stats
    const app = renderer.createApp({
      setup() { stats = useNodePingStats('private-node', { hours: 24 }); return () => null },
    })
    app.mount({ children: [] })
    let mounted = true
    const unmount = () => {
      if (mounted) {
        app.unmount()
        mounted = false
      }
    }
    t.after(unmount)
    return { stats, unmount }
  }
  return {
    localStorage, intervals, calls, mount,
    async refresh(value) {
      latency = value
      now += 61_000
      for (const callback of [...intervals.values()])
        callback()
      await settle()
    },
    async expireTimeouts() {
      now += 61_000
      for (const [id, callback] of [...timeouts]) {
        timeouts.delete(id)
        callback()
      }
      await settle()
    },
  }
}

const legacyKey = 'komari-theme-lite:node-ping-stats:private-node:24'
const legacyStats = JSON.stringify({
  version: 6,
  stats: { avgLatency: 999, avgLoss: 0, avgVolatility: 0, history: [{ time: '2026-12-03T11:00:00Z', latency: 999, loss: 0 }], hasData: true, perTaskStats: [{ taskId: 7, name: 'old-private-target', avgLatency: 999, loss: 0 }] },
})

test('private RPC ping snapshots stay memory-only through refresh, reuse and disposal after legacy migration', async (t) => {
  const env = await environment(t, {
    [legacyKey]: legacyStats,
    'komari-theme-lite:node-ping-stats:another-private-node:1': legacyStats,
    komari_nodes_cache_v1: JSON.stringify([{ uuid: 'private-node', ipv4: 'private-address' }]),
    themeMode: 'dark',
  })
  const { useNodesStore } = await loadSource('src/stores/nodes.ts')
  setActivePinia(createPinia())
  const nodes = useNodesStore()
  assert.deepEqual(nodes.nodes, [], 'startup must not hydrate privileged nodes')
  assert.deepEqual(env.localStorage.snapshots(), {}, 'startup migrates all legacy ping keys')
  assert.equal(env.localStorage.getItem('komari_nodes_cache_v1'), null)
  assert.equal(env.localStorage.getItem('themeMode'), 'dark', 'migration preserves preferences')
  nodes.initNodes({ 'private-node': { uuid: 'private-node', name: 'Private node', group: '', weight: 0 } }, {})

  const first = env.mount()
  await settle()
  assert.equal(first.stats.hasData.value, true, 'real composable must consume the RPC response')
  assert.equal(first.stats.avgLatency.value, 123)
  assert.equal(first.stats.perTaskStats.value[0].name, 'private-target')
  const checkpoints = [env.localStorage.snapshots()]
  const second = env.mount()
  await settle()
  assert.equal(second.stats.avgLatency.value, 123)
  assert.equal(env.calls.length, 2, 'a fresh in-memory result is shared without another RPC pair')
  assert.equal(env.intervals.size, 1, 'subscribers share one refresh timer')

  await env.refresh(222)
  assert.equal(first.stats.avgLatency.value, 222)
  assert.equal(second.stats.avgLatency.value, 222)
  assert.equal(env.calls.length, 4, 'refresh must actually consume a new RPC result')
  checkpoints.push(env.localStorage.snapshots())
  nodes.clearNodes()
  first.unmount()
  assert.equal(env.intervals.size, 1, 'one remaining subscriber retains polling')
  second.unmount()
  await env.expireTimeouts()
  assert.equal(env.intervals.size, 0, 'the last disposal releases polling')
  checkpoints.push(env.localStorage.snapshots())
  assert.deepEqual(checkpoints, [{}, {}, {}], 'RPC success, refresh and disposal must never persist private snapshots')
  assert.deepEqual(env.localStorage.writes, [], 'no telemetry is written, including delayed work after disposal')
})

test('a seeded legacy private ping snapshot is never consumed before the RPC response', async (t) => {
  const env = await environment(t, { [legacyKey]: legacyStats })
  const consumer = env.mount()
  // Immediate setup must remain empty until the authorized response arrives.
  assert.equal(consumer.stats.hasData.value, false, 'a valid versioned private browser snapshot is not a hydration source')
  assert.deepEqual(env.localStorage.reads, [], 'the ping composable must not read browser snapshots')
  await settle()
  assert.equal(consumer.stats.avgLatency.value, 123)
  consumer.unmount()
  await env.expireTimeouts()
  assert.deepEqual(env.localStorage.writes, [], 'legacy data must not be recreated or updated')
})
