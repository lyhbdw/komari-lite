import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- Existing Node entry point.
import test from 'node:test'
import { loadSource, renderer, settle } from './helpers.mjs'

const metricsMethods = ['public:queryMetrics', 'public:getPingMetricStats', 'public:getPublicPingTasks']
const legacyMethods = ['common:getRecords', 'public:getPublicPingTasks']

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function fixture(t, { holdFirstStats = false } = {}) {
  const calls = [], requests = [], trace = [], deliveries = []
  const { default: Chart } = await loadSource('src/components/PingChart.vue', { stubs: {
    '@/stores/app': `import * as scope from '@/utils/telemetryScope'; import * as realSDK from '@/utils/rpc'; globalThis.__widgetOwnerSdk={scope,realSDK}; export const useAppStore=()=>({isDark:false,publicSettings:{ping_record_preserve_time:2160}})`,
    '@/composables/useBackgroundSurface': 'export const useBackgroundSurface=()=>({pickSurfaceClass:()=>""})',
    '@/utils/echarts': 'export const getChartThemeColors=()=>({});export const formatChartTimeForTooltip=()=>""',
    'vue-echarts': 'export default {}',
    '@iconify/vue': 'export const Icon={}',
    ...Object.fromEntries(['button', 'data-tooltip', 'empty', 'spinner', 'tabs'].map(key => [`@/components/ui/${key}`, 'export const Button={},DataTooltip={},Empty={},Spinner={},Tabs={},TabsList={},TabsTrigger={}'])),
  } })
  const { scope, realSDK } = globalThis.__widgetOwnerSdk
  const client = realSDK.getSharedRpc().getClient()
  const originalCall = client.call.bind(client)
  // The native-boundary cases return the exact real SDK promise. The explicitly
  // named delivery-seam cases hold only notification of an already settled SDK
  // outcome, so a new owner can commit a non-null capability before it resumes.
  // Every transport and the real SDK still fully enforce AbortSignal.
  t.mock.method(client, 'call', (method, params, signal) => {
    const promise = originalCall(method, params, signal)
    const entry = { method, signal, promise, status: 'pending' }
    calls.push(entry)
    promise.then(
      () => { entry.status = 'fulfilled' },
      error => { entry.status = 'rejected'; entry.error = error },
    )
    if (holdFirstStats && method === 'public:getPingMetricStats' && deliveries.length === 0) {
      const delivery = deferred()
      deliveries.push(delivery)
      entry.deliver = () => { trace.push('settled-delivery-released'); delivery.resolve() }
      return promise.then(
        result => delivery.promise.then(() => result),
        error => delivery.promise.then(() => { throw error }),
      )
    }
    return promise
  })
  t.mock.method(globalThis, 'fetch', (_url, options) => {
    const request = JSON.parse(options.body)
    const gate = deferred()
    const entry = { ...request, signal: options.signal, pending: true }
    const finish = (callback) => {
      if (!entry.pending) return
      entry.pending = false
      options.signal.removeEventListener('abort', abort)
      callback()
    }
    const abort = () => finish(() => gate.reject(new DOMException('Transport cancelled', 'AbortError')))
    options.signal.addEventListener('abort', abort, { once: true })
    entry.respond = (result, error) => finish(() => {
      const response = Response.json({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) })
      if (request.method === 'public:queryMetrics' && !error) {
        const json = response.json.bind(response)
        response.json = async () => {
          const data = await json()
          const series = data.result.series
          // A read-only witness that the real fetchMetricRecords post-await
          // conversion ran, before the outer fetchRecords continuation resumes.
          Object.defineProperty(data.result, 'series', { get() { trace.push('metric-helper-read'); return series } })
          return data
        }
      }
      gate.resolve(response)
    })
    requests.push(entry)
    if (options.signal.aborted) abort()
    return gate.promise
  })
  const app = renderer.createApp(Chart, { uuid: 'P' })
  app.mount({ children: [] })
  const state = app._instance.setupState
  t.after(async () => {
    deliveries.forEach(delivery => delivery.resolve())
    app.unmount()
    await settle()
    assert.ok(requests.every(request => !request.pending), 'transport must settle or really observe abort during cleanup')
    delete globalThis.__widgetOwnerSdk
  })
  await settle()
  assert.equal(state.metricRpcSupported, null)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(call => call.method), metricsMethods)
  return { state, scope, realSDK, calls, requests, trace }
}

async function metricsAtLastAwait(f) {
  const owner = f.calls[0].signal
  const query = f.requests.find(request => request.method === 'public:queryMetrics')
  const tasks = f.requests.find(request => request.method === 'public:getPublicPingTasks')
  assert.ok(query && tasks)
  query.respond({ series: [{ metric_key: 'ping.latency_ms', tags: { task_id: '7' }, points: [{ time: '2026-12-04', value: 99 }] }] })
  tasks.respond([{ id: 7, name: 'obsolete' }])
  await settle()
  assert.deepEqual(f.calls.map(call => call.status), ['fulfilled', 'pending', 'fulfilled'])
  const last = f.calls.find(call => call.method === 'public:getPingMetricStats')
  const transport = f.requests.find(request => request.method === last.method)
  assert.ok(transport?.pending)
  assert.equal(owner.aborted, false)
  return { owner, last, transport }
}

function retireBetweenHelperAndChart(f, old, outcome) {
  const gate = deferred()
  // Promise.all registered its reaction before this observer. Its reaction
  // queues fetchMetricRecords; this observer then queues reset. The helper runs
  // first and queues fetchRecords AFTER reset. All real SDK outcomes are already
  // formed with a live signal; no request is made to ignore abort to reach W01.
  old.last.promise.then(
    () => enqueue('fulfilled'),
    error => enqueue(error),
  )
  function enqueue(value) {
    try {
      if (outcome === 'success') assert.equal(value, 'fulfilled')
      else assert.ok(value instanceof f.realSDK.RpcError && value.code === -32601)
      assert.equal(old.owner.aborted, false, 'SDK settled before retirement, not after an ignored abort')
      assert.ok(f.calls.slice(0, 3).every(call => call.status !== 'pending'))
      assert.ok(f.requests.every(request => !request.pending))
      f.trace.push(`sdk-${outcome}-formed`)
      queueMicrotask(() => {
        try {
          if (outcome === 'success') assert.ok(f.trace.includes('metric-helper-read'), 'real helper conversion precedes reset')
          assert.equal(f.state.metricRpcSupported, null, 'outer chart continuation has not run yet')
          f.scope.invalidateTelemetry()
          assert.equal(old.owner.aborted, true)
          assert.equal(f.state.metricRpcSupported, null)
          f.trace.push('scope-reset')
          const replacement = f.state.fetchRecords()
          assert.equal(f.state.loading, true)
          assert.deepEqual(f.calls.slice(3).map(call => call.method), metricsMethods)
          gate.resolve({ replacement })
        }
        catch (error) { gate.reject(error) }
      })
    }
    catch (error) { gate.reject(error) }
  }
  // Do not assimilate the replacement's still-pending promise into this barrier.
  return gate.promise
}

function snapshot(f, owner) {
  return {
    capability: f.state.metricRpcSupported,
    staleFallbackAttempts: f.calls.slice(3).filter(call => call.signal === owner && legacyMethods.includes(call.method)).map(call => call.method),
    replacementLoading: f.state.loading,
    records: f.state.remoteData.length,
    tasks: f.state.tasks.length,
    error: f.state.error,
  }
}

const cleanReplacement = {
  capability: null,
  staleFallbackAttempts: [],
  replacementLoading: true,
  records: 0,
  tasks: 0,
  error: null,
}

test('stale metrics success cannot overwrite the new scope capability reset or release its loading owner', { timeout: 10000 }, async (t) => {
  const f = await fixture(t)
  const old = await metricsAtLastAwait(f)
  const reset = retireBetweenHelperAndChart(f, old, 'success')
  old.transport.respond({ stats: [{ task_id: '7', name: 'obsolete', loss: 0, total: 1 }] })
  await reset
  await settle()
  const observed = snapshot(f, old.owner)
  t.diagnostic(JSON.stringify({ trace: f.trace, observed }))
  assert.deepEqual(observed, cleanReplacement, 'obsolete success must not commit capability=true into a new scope')
  const nextStart = f.calls.length
  void f.state.fetchRecords()
  assert.deepEqual(f.calls.slice(nextStart).map(call => call.method), metricsMethods, 'the next owner must still probe metrics')
})

test('formed MethodNotFound rejection cannot poison the new scope, attempt fallback, or change the next owner method', { timeout: 10000 }, async (t) => {
  const f = await fixture(t)
  const old = await metricsAtLastAwait(f)
  const reset = retireBetweenHelperAndChart(f, old, 'method-not-found')
  old.transport.respond(undefined, { code: -32601, message: 'Method not found' })
  await reset
  await settle()
  const observed = snapshot(f, old.owner)
  const legacyTransportsBeforeNext = f.requests.filter(request => request.method === 'common:getRecords').length
  const nextStart = f.calls.length
  void f.state.fetchRecords()
  const nextMethods = f.calls.slice(nextStart).map(call => call.method)
  t.diagnostic(JSON.stringify({ trace: f.trace, observed, nextMethods, legacyTransportsBeforeNext }))
  assert.deepEqual({ ...observed, nextMethods, legacyTransportsBeforeNext }, { ...cleanReplacement, nextMethods: metricsMethods, legacyTransportsBeforeNext: 0 }, 'obsolete MethodNotFound must not set capability=false, enter legacy, or release a replacement')
})

async function answerCurrentOwner(f, mode) {
  for (let turn = 0; turn < 8; turn++) {
    for (const request of f.requests.filter(request => request.pending)) {
      if (request.method === 'public:queryMetrics') {
        if (mode === 'legacy') request.respond(undefined, { code: -32601, message: 'Method not found' })
        else request.respond({ series: [{ metric_key: 'ping.latency_ms', tags: { task_id: '8' }, points: [{ time: '2026-12-04', value: 5 }] }] })
      }
      else if (request.method === 'public:getPingMetricStats') request.respond({ stats: [{ task_id: '8', name: 'new-owner', loss: 0, total: 1 }] })
      else if (request.method === 'public:getPublicPingTasks') request.respond([{ id: 8, name: 'new-owner' }])
      else request.respond({ records: [{ client: 'P', task_id: 8, time: '2026-12-04', value: 5 }], tasks: [{ id: 8, name: 'new-owner', loss: 0, interval: 60 }] })
    }
    await settle()
  }
}

for (const outcome of ['success', 'method-not-found']) {
  test(`settled-delivery seam: stale ${outcome} cannot overwrite a new owner's committed capability or method choice`, { timeout: 10000 }, async (t) => {
    const f = await fixture(t, { holdFirstStats: true })
    const old = await metricsAtLastAwait(f)
    if (outcome === 'success') old.transport.respond({ stats: [{ task_id: '7', name: 'obsolete', loss: 0, total: 1 }] })
    else old.transport.respond(undefined, { code: -32601, message: 'Method not found' })
    await settle()
    assert.equal(old.last.status, outcome === 'success' ? 'fulfilled' : 'rejected')
    if (outcome !== 'success') assert.ok(old.last.error instanceof f.realSDK.RpcError && old.last.error.code === -32601)
    assert.ok(f.calls.every(call => call.status !== 'pending'))
    assert.ok(f.requests.every(request => !request.pending))
    assert.equal(old.owner.aborted, false, 'the held SDK outcome really formed before abort')
    f.trace.push(`settled-${outcome}-held`)
    f.scope.invalidateTelemetry()
    assert.equal(old.owner.aborted, true)
    assert.equal(f.state.metricRpcSupported, null)
    const replacement = f.state.fetchRecords()
    const mode = outcome === 'success' ? 'legacy' : 'metrics'
    await answerCurrentOwner(f, mode)
    await replacement
    const capability = mode === 'metrics'
    const methods = capability ? metricsMethods : legacyMethods
    assert.equal(f.state.metricRpcSupported, capability, 'the new capability is set by real current-owner fetchRecords, never by a test assignment')
    assert.equal(f.state.remoteData[0].value, 5)
    assert.equal(f.state.tasks[0].name, 'new-owner')
    assert.equal(f.state.loading, false)
    const loadingStart = f.calls.length
    void f.state.fetchRecords()
    assert.deepEqual(f.calls.slice(loadingStart).map(call => call.method), methods)
    assert.equal(f.state.loading, true)
    old.last.deliver()
    await settle()
    const observed = snapshot(f, old.owner)
    const nextStart = f.calls.length
    void f.state.fetchRecords()
    const nextMethods = f.calls.slice(nextStart).map(call => call.method)
    t.diagnostic(JSON.stringify({ trace: f.trace, observed, nextMethods }))
    assert.deepEqual({ ...observed, nextMethods }, { capability, staleFallbackAttempts: [], replacementLoading: true, records: 1, tasks: 1, error: null, nextMethods: methods }, 'a retired formed outcome must preserve the replacement capability, retained data, loading and future method choice')
    assert.equal(f.state.remoteData[0].value, 5)
    assert.equal(f.state.tasks[0].name, 'new-owner')
  })
}
