import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
// eslint-disable-next-line test/no-import-node-test -- Built-in Node test runner.
import test from 'node:test'
import { parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { h } from 'vue'
import { loadSource, renderer, settle } from './helpers.mjs'

const charts = ['cpuChartOption', 'memoryChartOption', 'diskChartOption', 'networkChartOption', 'connectionsChartOption', 'processChartOption']
const record = {
  client: 'node-a',
  time: '2026-01-01T00:00:00.000Z',
  cpu: 12.34,
  gpu: null,
  ram: 512,
  ram_total: 1024,
  swap: 128,
  swap_total: 256,
  load: 0.5,
  temp: 42,
  disk: 1024,
  disk_total: 2048,
  net_in: 2048,
  net_out: 1024,
  net_total_up: 0,
  net_total_down: 0,
  process: 5,
  connections: 12,
  connections_udp: 3,
}

async function mountChart(t, records = []) {
  const saved = new Map(['window', 'document', '__loadChartRpc'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  let app
  t.after(() => {
    app?.unmount()
    for (const [name, descriptor] of saved) {
      if (descriptor)
        Object.defineProperty(globalThis, name, descriptor)
      else
        delete globalThis[name]
    }
  })

  const visibility = new Set()
  const document = {
    hidden: false,
    addEventListener(type, listener) {
      if (type === 'visibilitychange')
        visibility.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'visibilitychange')
        visibility.delete(listener)
    },
  }
  globalThis.document = document
  globalThis.window = { document, location: { origin: 'http://localhost' } }
  globalThis.__loadChartRpc = {
    getNodeRecentStatus: async () => ({ records }),
    getClient: () => ({ call: async () => ({ records: { 'node-a': records } }) }),
  }

  const { default: LoadChart } = await loadSource('src/components/LoadChart.vue', {
    stubs: {
      '@/stores/app': 'export const useAppStore = () => ({ isDark: false, publicSettings: { record_preserve_time: 720, theme_settings: { dataUpdateInterval: 3 } } })',
      '@/stores/nodes': 'export const useNodesStore = () => ({ nodesByUuid: new Map([["node-a", { mem_total: 1024, swap_total: 256, disk_total: 2048 }]]) })',
      '@/utils/echarts': 'export const getChartThemeColors = () => ({ textSecondary: "#theme-secondary", text: "#111", tooltipBg: "#fff", fontFamily: "sans-serif", tooltipShadow: "#ccc", textTertiary: "#888", crosshairColor: "#ddd" }); export const formatChartTimeForTooltip = (time, hours) => "stamp:" + time + ":" + hours',
      '@/utils/rpc': 'export const getSharedRpc = () => globalThis.__loadChartRpc',
      '@vueuse/core': 'export const useIntervalFn = () => ({ pause() {}, resume() {} })',
      '@iconify/vue': 'export const Icon = {}',
      'vue-echarts': 'export default {}',
      '@/components/ChartSkeleton.vue': 'export default {}',
      '@/components/ui/card-x': 'export const CardX = {}',
      '@/components/ui/empty': 'export const Empty = {}',
      '@/components/ui/tabs': 'export const Tabs = {}, TabsList = {}, TabsTrigger = {}',
    },
  })
  app = renderer.createApp({ setup: () => () => h(LoadChart, { uuid: 'node-a' }) })
  app.mount({ children: [] })
  await settle()
  return app._instance.subTree.component.setupState
}

function row(color, label, value) {
  return `<div style="display:flex;align-items:center"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:8px;flex-shrink:0"></span><span>${label}</span><span style="margin-left:auto;font-weight:600;margin-left:16px">${value}</span></div>`
}

function shell(rows) {
  return `<div style="font-weight:600;margin-bottom:6px;color:#theme-secondary">stamp:${record.time}:1</div><div style="display:flex;flex-direction:column;gap:4px">${rows}</div>`
}

test('all six LoadChart tooltip formatters preserve exact metric labels, units, values and theme color', async (t) => {
  const state = await mountChart(t, [record])
  const params = {
    cpuChartOption: [
      { dataIndex: 0, seriesName: 'CPU', value: 12.34, color: '#cpu' },
      { dataIndex: 0, seriesName: '负载', value: 0.5, color: '#load' },
    ],
    memoryChartOption: [
      { dataIndex: 0, seriesName: 'RAM', value: 1, color: '#ram' },
      { dataIndex: 0, seriesName: 'Swap', value: 1, color: '#swap' },
    ],
    diskChartOption: [{ dataIndex: 0, value: 1, color: '#disk' }],
    networkChartOption: [
      { dataIndex: 0, seriesName: '下载', value: 2048, color: '#down' },
      { dataIndex: 0, seriesName: '上传', value: 1024, color: '#up' },
    ],
    connectionsChartOption: [
      { dataIndex: 0, seriesName: 'TCP', value: 12.6, color: '#tcp' },
      { dataIndex: 0, seriesName: 'UDP', value: 3.4, color: '#udp' },
    ],
    processChartOption: [{ dataIndex: 0, value: 4.6, color: '#process' }],
  }

  const expected = {
    cpuChartOption: shell(row('#cpu', 'CPU', '12.3%') + row('#load', '系统负载', '0.50')),
    memoryChartOption: shell(row('#ram', 'RAM', '512 B (50.0%)') + row('#swap', 'Swap', '128 B (50.0%)')),
    diskChartOption: shell(row('#disk', '磁盘已用', '1 KB (50.0%)')),
    networkChartOption: shell(row('#down', '↓ 下载', '2 KB/s') + row('#up', '↑ 上传', '1 KB/s')),
    connectionsChartOption: shell(row('#tcp', 'TCP', '13') + row('#udp', 'UDP', '3')),
    processChartOption: shell(row('#process', '进程数', '5')),
  }

  for (const name of charts) {
    assert.equal(typeof state[name]?.tooltip?.formatter, 'function', `${name} formatter is available through the actual LoadChart setup`)
    assert.equal(state[name].tooltip.formatter(params[name]), expected[name], `${name} output stays byte-for-byte compatible`)
  }
})

test('LoadChart tooltips stay empty before their chart record exists', async (t) => {
  const state = await mountChart(t)
  for (const name of charts) {
    assert.equal(state[name].tooltip.formatter([]), '', `${name} hides an empty hover payload`)
    assert.equal(state[name].tooltip.formatter([{ dataIndex: 0, seriesName: 'CPU', value: 1, color: 'red' }]), '', `${name} hides a missing chart record`)
  }
})

test('all six chart formatters reuse one shared HTML shell', async () => {
  const source = await readFile(resolve('src/components/LoadChart.vue'), 'utf8')
  const { descriptor } = parse(source, { filename: 'LoadChart.vue' })
  assert.ok(descriptor.scriptSetup, 'LoadChart retains its script setup')
  const file = ts.createSourceFile('LoadChart.ts', descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const functions = []
  function findHelper(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'buildTooltipHtml')
      functions.push(node)
    ts.forEachChild(node, findHelper)
  }
  findHelper(file)
  assert.equal(functions.length, 1, 'one local buildTooltipHtml helper defines the common wrapper')
  for (const name of charts) {
    let declaration
    function findChart(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name)
        declaration = node
      ts.forEachChild(node, findChart)
    }
    findChart(file)
    assert.ok(declaration?.initializer, `${name} remains a computed chart option`)
    let calls = 0
    function findCall(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'buildTooltipHtml')
        calls++
      ts.forEachChild(node, findCall)
    }
    findCall(declaration.initializer)
    assert.equal(calls, 1, `${name} wraps its own metric rows once without moving metric formatting into the shared helper`)
  }
})

test('unknown CPU and memory series still propagate color getter errors', async (t) => {
  const state = await mountChart(t, [record])
  const error = new Error('color getter failed')
  for (const name of ['cpuChartOption', 'memoryChartOption']) {
    await t.test(name, () => {
      const item = {
        dataIndex: 0,
        seriesName: 'unknown',
        get color() { throw error },
      }
      assert.throws(() => state[name].tooltip.formatter([item]), cause => cause === error)
    })
  }
})

test('LoadChart tooltips preserve observable theme and row evaluation order', async (t) => {
  const state = await mountChart(t, [record])
  // Resolve the chart options before observing tooltip-only theme reads.
  const formatters = Object.fromEntries(charts.map(name => [name, state[name].tooltip.formatter]))
  const steps = []
  function readColor(name, color) {
    steps.push(`${name}.get`)
    return {
      toString() {
        steps.push(`${name}.toString`)
        return color
      },
    }
  }
  Object.defineProperty(state.chartThemeColors, 'textSecondary', {
    get() { return readColor('theme', '#theme-secondary') },
  })
  const [sample] = state.chartData
  const { time } = sample
  Object.defineProperty(sample, 'time', {
    get() {
      steps.push('time')
      return time
    },
  })

  const title = ['theme.get', 'theme.toString']
  const dot = ['color.get', 'color.toString']
  const beforeRows = ['time', ...title, 'iterate']
  const ignored = [...beforeRows, ...dot, 'seriesName', 'seriesName']
  const round = ['value', 'value', 'round']
  const cases = {
    cpuChartOption: { steps: ignored, rows: '' },
    memoryChartOption: { steps: ignored, rows: '' },
    diskChartOption: { steps: ['time', ...dot, ...title, 'formatBytes'], rows: row('#metric', '磁盘已用', '1 KB (50.0%)') },
    networkChartOption: { steps: [...beforeRows, ...dot, 'seriesName', 'value'], rows: row('#metric', '↑ 上传', '1 KB/s'), value: 1024 },
    connectionsChartOption: { steps: [...beforeRows, ...dot, ...round, 'seriesName'], rows: row('#metric', 'TCP', '5'), seriesName: 'TCP' },
    processChartOption: { steps: ['time', ...dot, ...round, ...title], rows: row('#metric', '进程数', '5') },
  }
  for (const [name, expected] of Object.entries(cases)) {
    await t.test(name, (t) => {
      steps.length = 0
      const item = {
        dataIndex: 0,
        get color() { return readColor('color', '#metric') },
        get seriesName() {
          steps.push('seriesName')
          return expected.seriesName ?? 'unknown'
        },
        get value() {
          steps.push('value')
          return expected.value ?? {
            valueOf() {
              steps.push('round')
              return 4.6
            },
          }
        },
      }
      const params = [item]
      Object.defineProperty(params, Symbol.iterator, {
        get() {
          steps.push('iterate')
          return Array.prototype[Symbol.iterator]
        },
      })
      if (name === 'diskChartOption') {
        // Observe the real formatBytes call via its finiteness check.
        const isFinite = Number.isFinite
        t.mock.method(Number, 'isFinite', (value) => {
          steps.push('formatBytes')
          return isFinite(value)
        })
      }
      const html = formatters[name](params)
      t.mock.restoreAll()
      assert.deepEqual({ steps: [...steps], html }, { steps: expected.steps, html: shell(expected.rows) })
    })
  }
})
