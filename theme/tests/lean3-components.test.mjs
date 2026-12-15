import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- Existing Node entry point.
import test from 'node:test'
import { defineComponent, h, onMounted, onUnmounted, ref } from 'vue'
import { loadSource, renderer, settle } from './helpers.mjs'

const pass = `import {h} from 'vue'; export default {setup(_p,{slots}){return()=>h('div',slots.default?.())}}`

test('App scope key retires the whole KeepAlive, including an inactive HomeView', async () => {
  const { default: App } = await loadSource('src/App.vue', { inlineTemplate: true, stubs: {
    '@/utils/init': `import * as scope from '@/utils/telemetryScope'; globalThis.__lean3AppScope=scope; export const initApp=async()=>{}; export const destroyInitManager=()=>{}`,
    '@/components/ui/sonner': 'export const Toaster={render:()=>null}',
    './components/Provider.vue': pass,
    './components/Header.vue': 'export default {render:()=>null}',
    './components/Footer.vue': 'export default {render:()=>null}',
  } })
  const mounts = { home: 0, detail: 0 }, unmounts = { home: 0, detail: 0 }
  const route = ref('home')
  const views = Object.fromEntries(['home', 'detail'].map(key => [key, defineComponent({
    name: key === 'home' ? 'HomeView' : 'DetailView',
    setup() {
      onMounted(() => mounts[key]++)
      onUnmounted(() => unmounts[key]++)
      return () => h('div', `${key}-private-sentinel`)
    },
  })]))
  const app = renderer.createApp(App)
  app.component('RouterView', { setup(_props, { slots }) { return () => slots.default({ Component: views[route.value] }) } })
  app.mount({ children: [] })
  try {
    await settle()
    route.value = 'detail'
    await settle()
    assert.deepEqual(mounts, { home: 1, detail: 1 })
    assert.equal(unmounts.home, 0, 'Home must really be cached and inactive before scope retirement')
    globalThis.__lean3AppScope.invalidateTelemetry()
    await settle()
    assert.deepEqual(unmounts, { home: 1, detail: 1 }, 'keying only current component would leave inactive Home cached')
    route.value = 'home'
    await settle()
    assert.equal(mounts.home, 2, 'returning Home cannot reuse the old setup/dialog/chart owners')
  }
  finally { app.unmount(); delete globalThis.__lean3AppScope }
})

test('LoadChart renders the same byte strings while formatting each displayed value once', async (t) => {
  const calls = []
  const previousCalls = Object.getOwnPropertyDescriptor(globalThis, '__unitFormatCalls')
  Object.defineProperty(globalThis, '__unitFormatCalls', { configurable: true, writable: true, value: calls })
  t.after(() => {
    if (previousCalls)
      Object.defineProperty(globalThis, '__unitFormatCalls', previousCalls)
    else
      delete globalThis.__unitFormatCalls
  })
  const helperStub = `import { formatBytesSplit as realFormatBytesSplit, formatBytes as realFormatBytes } from '@/utils/unitCore'; export function formatBytesSplit(value) { globalThis.__unitFormatCalls.push(value); return realFormatBytesSplit(value) }; export const formatBytes=realFormatBytes`
  const responses = []
  const previousFetcher = Object.getOwnPropertyDescriptor(globalThis, '__loadChartGetData')
  Object.defineProperty(globalThis, '__loadChartGetData', {
    configurable: true,
    value: () => {
      const gate = deferred()
      responses.push(gate)
      return gate.promise
    },
  })
  t.after(() => {
    if (previousFetcher)
      Object.defineProperty(globalThis, '__loadChartGetData', previousFetcher)
    else
      delete globalThis.__loadChartGetData
  })
  const rpcStub = 'export const getSharedRpc=()=>({getNodeRecentStatus:()=>globalThis.__loadChartGetData(),getClient:()=>({call:async()=>({})})})'
  const f = await chartFixture(t, 'LoadChart', { inlineTemplate: true, helperStub, rpcStub, nodeInfo: { mem_total: 20, disk_total: 40 } })
  const text = () => renderText(f.container)
  await settle()
  responses[0].resolve({ count: 1, records: [{ client: 'P', time: '2026-12-04T00:00:00Z', ram: 11, disk: 31, net_out: 51, net_in: 61 }] })
  await settle()
  assert.ok(text().includes('11B'))
  assert.ok(text().includes('20B'))
  assert.ok(text().includes('31B'))
  assert.ok(text().includes('40B'))
  assert.ok(text().includes('51 B/s'))
  assert.ok(text().includes('61 B/s'))
  assert.deepEqual(calls.sort((a, b) => a - b), [11, 20, 31, 40, 51, 61])

  calls.length = 0
  globalThis.document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  responses[1].resolve({ count: 1, records: [{ client: 'P', time: '2026-12-04T00:00:01Z', ram: 12, disk: 32, net_out: 52, net_in: 62 }] })
  await settle()
  assert.ok(text().includes('12B'))
  assert.ok(text().includes('32B'))
  assert.ok(text().includes('52 B/s'))
  assert.ok(text().includes('62 B/s'))
  assert.deepEqual(calls.sort((a, b) => a - b), [12, 32, 52, 62])
})

function renderText(node) {
  if (Array.isArray(node))
    return node.map(renderText).join('')
  if (!node || typeof node !== 'object')
    return ''
  return `${node.text ?? ''}${(node.children ?? []).map(renderText).join('')}`
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function chartFixture(t, name, { inlineTemplate = false, helperStub, nodeInfo, rpcStub } = {}) {
  const document = new EventTarget()
  document.hidden = false
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  const requests = [], intervals = new Map()
  let timer = 0
  t.mock.method(globalThis, 'setInterval', (callback, delay) => { const id = ++timer; intervals.set(id, { callback, delay }); return id })
  t.mock.method(globalThis, 'clearInterval', id => intervals.delete(id))
  t.mock.method(globalThis, 'fetch', (_url, options) => {
    const request = JSON.parse(options.body), gate = deferred()
    requests.push({ ...request, signal: options.signal, success: result => gate.resolve(Response.json({ jsonrpc: '2.0', id: request.id, result })), rpcError: (code, message) => gate.resolve(Response.json({ jsonrpc: '2.0', id: request.id, error: { code, message } })), failure: gate.reject })
    return gate.promise
  })
  const ui = inlineTemplate
    ? `import { h } from 'vue'; const slotComponent = { setup(_props, { slots }) { return () => h('div', slots.default?.()) } }; const cardComponent={setup(_props,{slots}){return()=>h('div',[slots.header?.(),slots.default?.()])}}; export const Button=slotComponent,DataTooltip=slotComponent,Empty=slotComponent,Spinner=slotComponent,CardX=cardComponent,Tabs=slotComponent,TabsList=slotComponent,TabsTrigger=slotComponent`
    : 'export const Button={},DataTooltip={},Empty={},Spinner={},CardX={},Tabs={},TabsList={},TabsTrigger={}'
  const nodeStore = nodeInfo
    ? `export const useNodesStore=()=>({nodesByUuid:new Map([["P",${JSON.stringify(nodeInfo)}]])})`
    : 'export const useNodesStore=()=>({nodesByUuid:new Map()})'
  const { default: Chart } = await loadSource(`src/components/${name}.vue`, { inlineTemplate, stubs: {
    '@/stores/app': `import * as scope from '@/utils/telemetryScope'; globalThis.__lean3ChartScope=scope; export const useAppStore=()=>({isDark:false,publicSettings:{record_preserve_time:2160,ping_record_preserve_time:2160}})`,
    '@/stores/nodes': nodeStore,
    '@/composables/useBackgroundSurface': 'export const useBackgroundSurface=()=>({pickSurfaceClass:()=>""})',
    '@/utils/echarts': 'export const getChartThemeColors=()=>({});export const formatChartTimeForTooltip=()=>""',
    'vue-echarts': inlineTemplate ? 'export default {render:()=>null}' : 'export default {}',
    '@iconify/vue': inlineTemplate ? 'export const Icon={render:()=>null}' : 'export const Icon={}',
    '@/components/ChartSkeleton.vue': inlineTemplate ? 'export default {render:()=>null}' : 'export default {}',
    ...Object.fromEntries(['button', 'data-tooltip', 'empty', 'spinner', 'tabs', 'card-x'].map(key => [`@/components/ui/${key}`, ui])),
    ...(helperStub ? { '@/utils/helper': helperStub } : {}),
    ...(rpcStub ? { '@/utils/rpc': rpcStub } : {}),
  } })
  const scope = globalThis.__lean3ChartScope
  const app = renderer.createApp(Chart, { uuid: 'P' })
  const container = { children: [] }
  app.mount(container)
  const state = app._instance.setupState
  t.after(async () => {
    app.unmount()
    for (const request of requests) request.success({ records: [], series: [], stats: [] })
    await settle()
    assert.equal(intervals.size, 0)
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else delete globalThis.document
    delete globalThis.__lean3ChartScope
  })
  await settle()
  return { requests, state, scope, intervals, container }
}

test('LoadChart synchronously erases local arrays and cancels obsolete owner without old success/finally repopulation', async (t) => {
  const f = await chartFixture(t, 'LoadChart')
  f.requests[0].success({ records: [{ client: 'P', cpu: 99.9, time: '2026-12-04' }] })
  await settle()
  const retained = f.state.remoteData
  assert.equal(retained.length, 1)
  void f.state.fetchData()
  await settle()
  const old = f.requests[1]
  f.scope.invalidateTelemetry()
  assert.equal(f.state.remoteData.length, 0, 'scope reset is synchronous, not a later component unmount')
  assert.equal(retained.length, 0, 'an outside reference to the old local array must also be erased')
  assert.equal(old.signal.aborted, true)
  void f.state.fetchData()
  await settle()
  old.success({ records: [{ client: 'P', cpu: 88, time: '2026-12-04' }] })
  await settle()
  assert.equal(f.state.loading, true)
  assert.equal(f.state.remoteData.length, 0)
  f.requests[2].success({ records: [{ client: 'P', cpu: 2, time: '2026-12-04' }] })
  await settle()
  assert.equal(f.state.remoteData[0].cpu, 2)
  assert.equal(f.state.loading, false)
})

async function answerPing(f, mode, value) {
  for (let turn = 0; turn < 8; turn++) {
    for (const request of f.requests.filter(x => !x.served)) {
      request.served = true
      if (request.method === 'public:queryMetrics') {
        if (mode === 'legacy') request.rpcError(-32601, 'Method not found')
        else request.success({ series: [{ metric_key: 'ping.latency_ms', tags: { task_id: '7' }, points: [{ time: '2026-12-04', value }] }, { metric_key: 'ping.loss', tags: { task_id: '7' }, points: [{ time: '2026-12-04', value: 0.25 }] }] })
      }
      else if (request.method === 'public:getPingMetricStats') request.success({ stats: [{ task_id: '7', name: 'private-task', loss: 25, total: 4 }] })
      else if (request.method === 'public:getPublicPingTasks') request.success([{ id: 7, name: 'private-task' }])
      else request.success({ records: [{ client: 'P', task_id: 7, time: '2026-12-04', value }], tasks: [{ id: 7, name: 'private-task', loss: 25 }] })
    }
    await settle()
  }
}

for (const mode of ['metrics', 'legacy']) {
  test(`PingChart ${mode} synchronously erases retained arrays/tasks/selection and rejects old owners`, async (t) => {
    const f = await chartFixture(t, 'PingChart')
    await answerPing(f, mode, 123)
    assert.equal(f.state.remoteData[0].value, 123)
    const retained = [f.state.remoteData, f.state.lossRecordsData, f.state.tasks, f.state.selectedTaskIds]
    void f.state.fetchRecords()
    await settle()
    const old = f.requests.filter(x => !x.served)
    old.forEach(x => x.served = true)
    f.scope.invalidateTelemetry()
    assert.deepEqual([f.state.remoteData.length, f.state.lossRecordsData.length, f.state.tasks.length, f.state.selectedTaskIds.length], [0, 0, 0, 0])
    assert.deepEqual(retained.map(x => x.length), [0, 0, 0, 0], 'old setup arrays cannot retain private sample/target names')
    assert.equal(f.state.pingChartOption.series.length, 0)
    assert.ok(old.every(x => x.signal.aborted))
    void f.state.fetchRecords()
    old.forEach(x => mode === 'metrics' ? x.failure(new Error('obsolete request')) : x.success({ records: [{ value: 999 }], tasks: [{ id: 99, name: 'obsolete' }] }))
    await settle()
    assert.equal(f.state.remoteData.length, 0)
    assert.equal(f.state.loading, true, 'old finally cannot release the new chart owner')
    await answerPing(f, mode, 5)
    assert.equal(f.state.remoteData[0].value, 5)
    assert.equal(f.state.error, null)
  })
}
