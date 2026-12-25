import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- Use the project's built-in Node runner.
import test from 'node:test'
import { h, ref } from 'vue'
import { loadSource, renderer, settle } from './helpers.mjs'

async function setup(t, initialUuid = 'node-a') {
  const requests = []
  const intervals = new Map()
  const visibilityListeners = new Set()
  let nextInterval = 0
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const document = {
    hidden: false,
    addEventListener(type, listener) {
      if (type === 'visibilitychange')
        visibilityListeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'visibilitychange')
        visibilityListeners.delete(listener)
    },
  }
  globalThis.document = document
  globalThis.window = { document, location: { origin: 'http://localhost' } }
  t.mock.method(globalThis, 'setInterval', (callback, delay) => {
    const id = ++nextInterval
    intervals.set(id, { callback, delay })
    return id
  })
  t.mock.method(globalThis, 'clearInterval', id => intervals.delete(id))
  t.mock.method(globalThis, 'fetch', (_url, options) => new Promise((resolve, reject) => {
    // Deliberately non-cooperative transport: cancellation must also revoke
    // ownership when an already received/late response still completes.
    const request = JSON.parse(options.body)
    requests.push({
      ...request,
      signal: options.signal,
      succeed(result) { resolve(Response.json({ jsonrpc: '2.0', id: request.id, result })) },
      fail: reject,
    })
  }))
  const { default: LoadChart } = await loadSource('src/components/LoadChart.vue', {
    stubs: {
      '@/stores/app': 'export const useAppStore = () => ({ isDark: false, publicSettings: { record_preserve_time: 720, theme_settings: { dataUpdateInterval: 3 } } })',
      '@/stores/nodes': 'export const useNodesStore = () => ({ nodesByUuid: new Map() })',
      '@/utils/echarts': 'export const getChartThemeColors = () => ({}); export const formatChartTimeForTooltip = () => ""',
      '@iconify/vue': 'export const Icon = {}',
      'vue-echarts': 'export default {}',
      '@/components/ChartSkeleton.vue': 'export default {}',
      '@/components/ui/card-x': 'export const CardX = {}',
      '@/components/ui/empty': 'export const Empty = {}',
      '@/components/ui/tabs': 'export const Tabs = {}, TabsList = {}, TabsTrigger = {}',
    },
  })
  const uuid = ref(initialUuid)
  const app = renderer.createApp({ setup: () => () => h(LoadChart, { uuid: uuid.value }) })
  app.mount({ children: [] })
  const state = app._instance.subTree.component.setupState
  let mounted = true
  function unmount() {
    if (mounted) {
      app.unmount()
      mounted = false
    }
  }
  t.after(async () => {
    unmount()
    for (const request of requests)
      request.succeed({ records: [] })
    await settle()
    globalThis.window = savedWindow
    globalThis.document = savedDocument
  })
  await settle()
  return {
    requests,
    state,
    uuid,
    document,
    intervals,
    visibilityListeners,
    unmount,
    async tick() {
      for (const { callback } of [...intervals.values()])
        callback()
      await settle()
    },
    async visible(hidden) {
      document.hidden = hidden
      for (const listener of visibilityListeners)
        listener()
      await settle()
    },
  }
}

function record(client, cpu = 1, seconds = 0) {
  return { client, cpu, time: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString() }
}

test('uuid replacement starts its realtime request before the previous owner settles', async (t) => {
  const f = await setup(t)
  assert.deepEqual(f.requests.map(r => r.params.uuid), ['node-a'])
  f.uuid.value = 'node-b'
  await settle()
  assert.deepEqual(f.requests.map(r => r.params.uuid), ['node-a', 'node-b'], 'new node must not wait for old in-flight data')
  f.requests[1].succeed({ records: [record('node-b', 2)] })
  await settle()
  f.requests[0].succeed({ records: [record('node-a', 99)] })
  await settle()
  assert.deepEqual(f.state.remoteData.map(r => r.client), ['node-b'], 'late old-node data must not replace the current node')
  assert.equal(f.state.loading, false)
})

test('replaced realtime HTTP request is aborted without releasing the new flight', async (t) => {
  const f = await setup(t)
  f.uuid.value = 'node-b'
  await settle()
  assert.equal(f.requests[0].signal.aborted, true, 'owner replacement must reach the real SDK transport signal')
  f.requests[0].fail(new Error('late old failure'))
  await settle()
  assert.equal(f.state.loading, true, 'obsolete finally must not hide the current loading state')
  assert.equal(f.state.error, null, 'obsolete error must not overwrite the current state')
  await f.tick()
  assert.equal(f.requests.length, 2, 'obsolete finally must not admit overlapping realtime work')
  f.requests[1].succeed({ records: [record('node-b', 3)] })
  await settle()
  assert.equal(f.state.loading, false)
  await f.tick()
  assert.equal(f.requests.length, 3, 'settled current flight permits the next poll')
})

test('view replacement aborts realtime and superseded queued history windows', async (t) => {
  const f = await setup(t)
  f.state.selectedView = '1 小时'
  await settle()
  assert.equal(f.requests[0].signal.aborted, true, 'history selection must cancel the previous realtime transport')
  assert.deepEqual(f.requests[1].params, { type: 'load', uuid: 'node-a', hours: 1, load_type: 'all' })
  assert.equal(f.intervals.size, 0, 'history mode pauses polling')
  f.state.selectedView = '6 小时'
  await settle()
  assert.equal(f.requests[1].signal.aborted, true, 'history window replacement must cancel the active transport')
  f.state.selectedView = '1 天'
  await settle()
  f.state.selectedView = '实时'
  await settle()
  assert.equal(f.requests.length, 3, 'realtime can resume while cancelled history transport is still settling')
  assert.equal(f.requests[2].method, 'common:getNodeRecentStatus')
  f.requests[2].succeed({ records: [record('node-a', 7)] })
  await settle()
  f.requests[1].succeed({ records: { 'node-a': [record('node-a', 99)] } })
  f.requests[0].succeed({ records: [record('node-a', 88)] })
  await settle()
  assert.equal(f.requests.length, 3, 'cancelled queued windows must never reach the transport')
  assert.deepEqual(f.state.remoteData.map(r => r.cpu), [7], 'late history and realtime owners cannot overwrite the new view')
  assert.equal(f.state.error, null)
})

test('batched node and view replacement admits only one realtime owner', async (t) => {
  const f = await setup(t)
  f.requests[0].succeed({ records: [] })
  await settle()
  f.state.selectedView = '1 小时'
  await settle()
  f.state.selectedView = '实时'
  f.uuid.value = 'node-b'
  await settle()
  assert.equal(f.requests.filter(r => r.method === 'common:getNodeRecentStatus' && r.params.uuid === 'node-b').length, 1, 'one batched owner change must not start duplicate realtime requests')
  assert.equal(f.requests[1].signal.aborted, true)
})

test('realtime polling retains its visible single flight and sorted 150-point bound', async (t) => {
  const f = await setup(t)
  assert.equal(f.intervals.size, 1)
  assert.deepEqual(Array.from(f.intervals.values(), timer => timer.delay), [3000])
  await f.tick()
  await f.tick()
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0].signal.aborted, false, 'same-owner ticks must not cancel a live request')
  f.requests[0].succeed({ records: Array.from({ length: 180 }, (_, index) => record('node-a', 179 - index, 179 - index)) })
  await settle()
  assert.equal(f.state.remoteData.length, 150)
  assert.equal(f.state.remoteData[0].cpu, 30)
  assert.equal(f.state.latestStatus.cpu, 179)
  const oldTick = [...f.intervals.values()][0].callback
  await f.visible(true)
  assert.equal(f.intervals.size, 0)
  oldTick()
  await settle()
  assert.equal(f.requests.length, 1, 'even a previously queued tick must respect hidden state')
  await f.visible(false)
  assert.equal(f.requests.length, 2)
  assert.equal(f.intervals.size, 1)
  await f.tick()
  assert.equal(f.requests.length, 2)
  f.requests[1].fail(new Error('temporary failure'))
  await settle()
  assert.match(f.state.error, /temporary failure/)
  assert.equal(f.state.loading, false)
  await f.tick()
  f.requests[2].succeed({ records: [record('node-a', 5)] })
  await settle()
  assert.equal(f.state.error, null)
  assert.deepEqual(f.state.remoteData.map(r => r.cpu), [5])
})

test('history node replacement retains the new sorted window without applying the realtime point cap', async (t) => {
  const f = await setup(t)
  f.requests[0].succeed({ records: [] })
  await settle()
  f.state.selectedView = '1 小时'
  await settle()
  f.uuid.value = 'node-b'
  await settle()
  assert.equal(f.requests[1].signal.aborted, true)
  f.requests[1].succeed({ records: { 'node-a': [record('node-a', 99)], 'node-b': [record('node-b', 98)] } })
  await settle()
  assert.equal(f.requests[2].params.uuid, 'node-b')
  assert.deepEqual(f.state.remoteData, [])
  f.requests[2].succeed({ records: { 'node-b': Array.from({ length: 160 }, (_, index) => record('node-b', 159 - index, 159 - index)) } })
  await settle()
  assert.equal(f.state.remoteData.length, 160)
  assert.equal(f.state.remoteData[0].cpu, 0)
  assert.equal(f.state.latestStatus.cpu, 159)
  assert.equal(f.state.loading, false)
})

for (const replacement of ['hidden', 'empty']) {
  test(`a ${replacement} owner replacement clears pending loading without admitting a request`, async (t) => {
    const f = await setup(t)
    if (replacement === 'hidden')
      await f.visible(true)
    f.uuid.value = replacement === 'hidden' ? 'node-b' : ''
    await settle()
    assert.equal(f.requests[0].signal.aborted, true)
    assert.equal(f.requests.length, 1)
    assert.equal(f.state.loading, false, 'an owner with no admitted request cannot retain obsolete loading')
    f.requests[0].succeed({ records: [record('node-a', 99)] })
    await settle()
    assert.deepEqual(f.state.remoteData, [])
    assert.equal(f.state.error, null)
    if (replacement === 'empty') {
      f.uuid.value = 'node-b'
      await settle()
    }
    else {
      await f.visible(false)
    }
    assert.equal(f.requests.length, 2, 'the valid visible replacement can resume')
    assert.equal(f.state.loading, true)
  })
}

test('hidden node replacement discards a previous owner error', async (t) => {
  const f = await setup(t)
  f.requests[0].fail(new Error('node-a unavailable'))
  await settle()
  assert.match(f.state.error, /node-a unavailable/)
  await f.visible(true)
  f.uuid.value = 'node-b'
  await settle()
  assert.equal(f.state.error, null, 'errors belong to the replaced owner even when no replacement fetch is admitted')
})

for (const view of ['实时', '1 小时']) {
  for (const outcome of ['success', 'failure']) {
    test(`unmount revokes ${view} ownership before a late ${outcome}`, async (t) => {
      const f = await setup(t)
      if (view !== '实时') {
        f.requests[0].succeed({ records: [] })
        await settle()
        f.state.selectedView = view
        await settle()
      }
      const pending = f.requests.at(-1)
      f.unmount()
      assert.equal(pending.signal.aborted, true, 'unmount must cancel the pending SDK request')
      assert.equal(f.intervals.size, 0)
      assert.equal(f.visibilityListeners.size, 0)
      const snapshot = () => ({ data: f.state.remoteData, error: f.state.error, loading: f.state.loading, initial: f.state.isInitialLoad })
      const afterUnmount = snapshot()
      if (outcome === 'failure')
        pending.fail(new Error('late unmounted error'))
      else
        pending.succeed({ records: view === '实时' ? [record('node-a', 99)] : { 'node-a': [record('node-a', 99)] } })
      await settle()
      assert.deepEqual(snapshot(), afterUnmount, 'settlement after unmount must not write any chart state')
      assert.equal(f.requests.length, view === '实时' ? 1 : 2)
    })
  }
}
