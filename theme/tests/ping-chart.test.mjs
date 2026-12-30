import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
// eslint-disable-next-line test/no-import-node-test -- Built-in Node test runner.
import test from 'node:test'
import { parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { loadSource, renderer, settle } from './helpers.mjs'

let calls = []
const completions = []
let mode = 'immediate'
globalThis.__chartCall = async (method, params) => {
  calls.push([method, params])
  if (method === 'public:getPublicPingTasks')
    return [{ id: 1, name: 'Task' }]
  if (method === 'public:getPingMetricStats')
    return { stats: [{ task_id: '1', loss: 25, total: 4 }] }
  if (mode === 'deferred')
    await new Promise((resolve) => { completions.push(resolve) })
  return { series: [{ metric_key: 'ping.latency_ms', tags: { task_id: '1' }, points: [{ time: '2026-01-01', value: 20 }] }, { metric_key: 'ping.loss', tags: { task_id: '1' }, points: [{ time: '2026-01-01', value: 0.25 }] }] }
}
const ui = 'export const Button={}; export const DataTooltip={}; export const Empty={}; export const Spinner={}; export const Tabs={};export const TabsList={};export const TabsTrigger={};'
const { default: PingChart } = await loadSource('src/components/PingChart.vue', { stubs: {
  '@/utils/rpc': 'export class RpcError extends Error {}; export const getSharedRpc=()=>({getClient:()=>({call:globalThis.__chartCall})})',
  '@/stores/app': 'export const useAppStore=()=>({isDark:false,publicSettings:{ping_record_preserve_time:2160}})',
  '@/composables/useBackgroundSurface': 'export const useBackgroundSurface=()=>({pickSurfaceClass:()=>""})',
  '@/utils/echarts': 'export const getChartThemeColors=()=>({});export const formatChartTimeForTooltip=()=>""',
  'vue-echarts': 'export default {}',
  ...Object.fromEntries(['button', 'data-tooltip', 'empty', 'spinner', 'tabs'].map(name => [`@/components/ui/${name}`, ui])),
} })
test('chart combines latency and loss, retains both series and stats', async () => {
  calls = []
  mode = 'immediate'
  const app = renderer.createApp(PingChart, { uuid: 'one' })
  app.mount({ children: [] })
  await settle()
  try {
    const queries = calls.filter(([method]) => method === 'public:queryMetrics')
    assert.equal(queries.length, 1, 'latency and loss must share one history query')
    assert.deepEqual(queries[0][1].metric_keys, ['ping.latency_ms', 'ping.loss'])
    const state = app._instance.setupState
    assert.equal(state.remoteData.length, 1)
    assert.equal(state.lossRecordsData[0].loss, 0.25)
    assert.equal(state.tasks[0].loss, 25)
  }
  finally { app.unmount() }
})
test('unmounted chart discards late response and starts no follow-up queries', async () => {
  calls = []
  mode = 'deferred'
  const app = renderer.createApp(PingChart, { uuid: 'one' })
  app.mount({ children: [] })
  await settle()
  const state = app._instance.setupState
  app.unmount()
  for (const complete of completions.splice(0))
    complete()
  await settle()
  assert.equal(state.remoteData.length, 0)
  assert.equal(state.tasks.length, 0)
})

const epoch = Date.parse('2026-01-01T00:00:00Z')
function metricSeries(id, key, samples) {
  return {
    metric_key: key,
    tags: { task_id: String(id) },
    points: samples.map(([offset, value]) => ({ time: new Date(epoch + offset).toISOString(), value })),
  }
}

async function mountWithMetrics(t, series) {
  t.mock.method(globalThis, '__chartCall', async (method) => {
    if (method === 'public:getPublicPingTasks')
      return [{ id: 1, name: 'Alpha' }, { id: 2, name: 'Beta' }]
    if (method === 'public:getPingMetricStats')
      return { stats: ['1', '2'].map(task_id => ({ task_id, loss: 0, total: 0 })) }
    assert.equal(method, 'public:queryMetrics')
    return { series }
  })
  const app = renderer.createApp(PingChart, { uuid: 'one' })
  t.after(() => {
    if (app._instance)
      app.unmount()
  })
  app.mount({ children: [] })
  await settle()
  return app._instance.setupState
}

function lossMarkers(state) {
  return Object.fromEntries(state.pingChartOption.series.map(({ name, markLine }) => [name, markLine?.data.map(({ xAxis }) => xAxis)]))
}

test('chart marks the first in-tolerance bucket from both loss sources', async (t) => {
  const state = await mountWithMetrics(t, [
    metricSeries(1, 'ping.latency_ms', [
      [0, 20],
      [6000, null],
      [9000, 21],
      [18000, 22],
      [27000, -1],
      [36000, 24],
      [45000, 25],
    ]),
    metricSeries(2, 'ping.latency_ms', [[0, 11], [9000, 12]]),
    metricSeries(1, 'ping.loss', [[45000, 0.1], [24000, 0.2], [0, 0.5], [36000, 0], [51001, 0.8]]),
    metricSeries(2, 'ping.loss', [[9000, 0.3]]),
  ])
  // The raw loss at 6000 and aggregate loss at 24000 each fit two
  // buckets. The earlier bucket is exactly 6000 ms away but not the closest.
  assert.deepEqual(lossMarkers(state), { Alpha: [0, 2, 3, 5], Beta: [1] })
  state.showLoss = false
  assert.deepEqual(lossMarkers(state), { Alpha: undefined, Beta: undefined })
  state.showLoss = true
  assert.deepEqual(lossMarkers(state), { Alpha: [0, 2, 3, 5], Beta: [1] })
  state.hideAllTasks()
  assert.deepEqual(lossMarkers(state), {})
})

test('chart applies the loss marker cap per task with raw losses first', async (t) => {
  const offsets = Array.from({ length: 204 }, (_, index) => index * 12000)
  const state = await mountWithMetrics(t, [
    metricSeries(1, 'ping.latency_ms', offsets.map((offset, index) => [offset, index > 0 && index < 200 ? -1 : 12])),
    metricSeries(2, 'ping.latency_ms', offsets.map((offset, index) => [offset, index <= 200 ? -1 : 25])),
    metricSeries(1, 'ping.loss', [[offsets[3], 0.5], [offsets[202], 0.5], [0, 0.5], [offsets[203], 0.5]]),
    metricSeries(2, 'ping.loss', [[offsets[202], 0.5]]),
  ])
  assert.deepEqual(lossMarkers(state), {
    Alpha: [...Array.from({ length: 199 }, (_, index) => index + 1), 202],
    Beta: Array.from({ length: 200 }, (_, index) => index),
  })
})

test('chart keeps tooltip value ordering and units with loss markers', async (t) => {
  const state = await mountWithMetrics(t, [
    metricSeries(1, 'ping.latency_ms', [[0, 20.4]]),
    metricSeries(2, 'ping.latency_ms', [[0, 10.6]]),
    metricSeries(2, 'ping.loss', [[0, 0.2]]),
  ])
  assert.deepEqual(lossMarkers(state), { Alpha: undefined, Beta: [0] })
  const { formatter } = state.pingChartOption.tooltip
  const html = formatter([
    { seriesName: 'Alpha', dataIndex: 0, value: 20.4 },
    { seriesName: 'Beta', dataIndex: 0, value: 10.6 },
    { seriesName: 'Missing', dataIndex: 0, value: null },
  ])
  assert.match(html, />Beta<\/span>.*>11 ms<\/span>.*>Alpha<\/span>.*>20 ms<\/span>/)
  assert.doesNotMatch(html, />Missing</)
  assert.equal(formatter([]), '')
  assert.equal(formatter([{ seriesName: 'Alpha', dataIndex: 1, value: 20.4 }]), '')
})

test('chart shares one loss marker index lookup across both sources', async () => {
  const source = await readFile(new URL('../src/components/PingChart.vue', import.meta.url), 'utf8')
  const { descriptor } = parse(source)
  assert.ok(descriptor.scriptSetup)
  const ast = ts.createSourceFile('PingChart.ts', descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true)
  function find(root, predicate) {
    const matches = []
    function visit(node) {
      if (predicate(node))
        matches.push(node)
      ts.forEachChild(node, visit)
    }
    visit(root)
    return matches
  }
  const markers = find(ast, node => ts.isVariableDeclaration(node) && node.name.getText(ast) === 'packetLossMarkers')
  assert.equal(markers.length, 1)
  const loops = find(markers[0], node => ts.isForOfStatement(node)
    && ['taskLatencyLossRecords', 'taskLossRecords'].includes(node.expression.getText(ast)))
  assert.deepEqual(loops.map(loop => loop.expression.getText(ast)), ['taskLatencyLossRecords', 'taskLossRecords'])
  const helper = 'findLossMarkerIndex'
  assert.equal(find(ast, node => ts.isFunctionDeclaration(node) && node.name?.text === helper).length, 1, 'one shared loss marker index lookup')
  for (const loop of loops) {
    const calls = find(loop, node => ts.isCallExpression(node) && node.expression.getText(ast) === helper)
    assert.deepEqual(calls.map(call => call.arguments.map(arg => arg.getText(ast))), [['chartTimes', 'lossTs', 'toleranceMs']])
    assert.equal(find(loop, ts.isForStatement).length, 0, 'no repeated index scan in source loops')
  }
})
