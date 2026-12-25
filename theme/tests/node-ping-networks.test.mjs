/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import test from 'node:test'
import { h, reactive } from 'vue'
import { loadSource, memoryStorage, settle } from './helpers.mjs'
import { dispatchElement, findElements, mountNavigation } from './node-navigation-helpers.mjs'

const savedSetInterval = globalThis.setInterval
const savedClearInterval = globalThis.clearInterval
const intervals = new Map()
let nextInterval = 0

globalThis.window = { localStorage: memoryStorage() }
globalThis.document = { hidden: false }
globalThis.setInterval = (callback) => {
  const id = ++nextInterval
  intervals.set(id, callback)
  return id
}
globalThis.clearInterval = id => intervals.delete(id)

globalThis.__nodePingRecords = [
  ...Array.from({ length: 10 }, (_, index) => ({
    client: 'node-a',
    task_id: 3,
    time: new Date(Date.UTC(2025, 0, 1, 0, index)).toISOString(),
    value: 30,
  })),
  ...Array.from({ length: 10 }, (_, index) => ({
    client: 'node-a',
    task_id: 2,
    time: new Date(Date.UTC(2025, 0, 1, 0, index)).toISOString(),
    value: 200,
  })),
  ...Array.from({ length: 10 }, (_, index) => ({
    client: 'node-a',
    task_id: 1,
    time: new Date(Date.UTC(2025, 0, 1, 0, index)).toISOString(),
    value: -1,
  })),
]
globalThis.__nodePingTasks = [
  { id: 3, name: '江苏电信v4' },
  { id: 2, name: '江苏联通v4' },
  { id: 1, name: '江苏移动v4' },
]
globalThis.__nodePingRpc = async (method) => {
  if (method === 'common:getRecords')
    return { records: globalThis.__nodePingRecords, tasks: globalThis.__nodePingTasks }
  return globalThis.__nodePingTasks
}
globalThis.__nodePingNodes = reactive(new Map([
  ['node-a', reactive({
    ping: {
      1: { name: '江苏移动v4', avg: 11, loss: 0 },
      3: { name: '江苏电信v4', avg: 33, loss: 0 },
      2: { name: '江苏联通v4', avg: 44, loss: 0 },
    },
  })],
  ['node-b', reactive({
    ping: {
      3: { name: '江苏电信v4', avg: 0, loss: 0 },
      2: { name: '江苏联通v4', avg: 20, loss: 100 },
      1: { name: '江苏移动v4', avg: 10, loss: 0 },
    },
  })],
]))
globalThis.__nodePingNetworkOrder = ['江苏电信v4', '江苏联通v4', '江苏移动v4']

const summaryStubs = {
  '@/components/ui/data-tooltip': `
    import { h } from 'vue'
    export const DataTooltip = {
      inheritAttrs: false,
      props: ['as', 'class', 'content'],
      setup(props, { slots }) {
        return () => h(props.as || 'span', { class: props.class, title: props.content }, slots.default?.())
      },
    }
  `,
  '@/components/ui/badge': `
    import { h } from 'vue'
    export const Badge = { setup(_, { slots }) { return () => h('span', slots.default?.()) } }
  `,
  '@/stores/app': `
    export const useAppStore = () => ({
      lang: globalThis.__nodePingLang ?? 'zh-CN',
      pingNetworkOrder: globalThis.__nodePingNetworkOrder,
    })
  `,
  '@/stores/nodes': `
    export const useNodesStore = () => ({ nodesByUuid: globalThis.__nodePingNodes })
  `,
  '@/utils/rpc': `
    export const getSharedRpc = () => ({
      getClient: () => ({ call: (method, params) => globalThis.__nodePingRpc(method, params) }),
    })
  `,
}

async function loadNodePingSummary() {
  return (await loadSource('src/components/NodePingSummary.vue', {
    inlineTemplate: true,
    stubs: summaryStubs,
  })).default
}

const NodePingSummary = await loadNodePingSummary()

function networkRows(root) {
  return findElements(root, element => element.type === 'button')
}

function networkBars(row, metric = 'latency') {
  const column = findElements(row, element => element.props?.['data-ping-metric'] === metric)[0]
  const root = column ?? row
  return findElements(root, element => typeof element.props?.title === 'string')
}

function metricValue(row, metric) {
  const cell = findElements(row, element => element.props?.['data-ping-metric'] === metric)[0]
  const value = findElements(cell, element =>
    typeof element.props?.class === 'string'
    && element.props.class.includes('font-mono')
    && element.props.class.includes('tabular-nums'))[0]
  return textContent(value).trim()
}

function textContent(element) {
  return `${element.text ?? ''}${(element.children ?? []).map(textContent).join('')}`
}

test('renders three independent network rows with task-specific history and realtime values', async () => {
  const mounted = await mountNavigation(NodePingSummary, { uuid: 'node-a', interactive: true })
  try {
    await settle()
    const rows = networkRows(mounted.root)
    assert.equal(rows.length, 3)
    assert.deepEqual(rows.map(row => row.props['aria-label']), [
      '江苏电信v4，延迟 33ms，丢包 0.0%',
      '江苏联通v4，延迟 44ms，丢包 0.0%',
      '江苏移动v4，延迟 11ms，丢包 0.0%',
    ])
    assert.ok(networkBars(rows[0], 'latency').some(bar => bar.props.title.includes('30 ms')))
    assert.ok(networkBars(rows[1], 'latency').some(bar => bar.props.title.includes('200 ms')))
    assert.ok(networkBars(rows[2], 'loss').every(bar => bar.props.class.includes('bg-rose-500/70')))
    assert.ok(networkBars(rows[2], 'latency').every(bar => bar.props.class.includes('bg-muted-foreground/15')))
  }
  finally {
    mounted.unmount()
  }
})

test('packet loss values do not repeat the column label', async () => {
  const mounted = await mountNavigation(NodePingSummary, { uuid: 'node-a', interactive: true })
  try {
    await settle()
    const rows = networkRows(mounted.root)
    assert.deepEqual(rows.map(row => metricValue(row, 'loss')), ['0.0%', '0.0%', '0.0%'])
  }
  finally {
    mounted.unmount()
  }
})

test('Chinese row accessible names distinguish latency from packet loss', async () => {
  const originalLang = globalThis.__nodePingLang
  let mounted
  globalThis.__nodePingLang = 'zh-CN'
  try {
    mounted = await mountNavigation(NodePingSummary, { uuid: 'node-a', interactive: true })
    await settle()
    assert.deepEqual(networkRows(mounted.root).map(row => row.props['aria-label']), [
      '江苏电信v4，延迟 33ms，丢包 0.0%',
      '江苏联通v4，延迟 44ms，丢包 0.0%',
      '江苏移动v4，延迟 11ms，丢包 0.0%',
    ])
  }
  finally {
    mounted?.unmount()
    if (originalLang === undefined)
      delete globalThis.__nodePingLang
    else
      globalThis.__nodePingLang = originalLang
  }
})

test('English row accessible names distinguish latency from packet loss', async () => {
  const originalLang = globalThis.__nodePingLang
  let mounted
  globalThis.__nodePingLang = 'en-US'
  try {
    mounted = await mountNavigation(NodePingSummary, { uuid: 'node-a', interactive: true })
    await settle()
    assert.deepEqual(networkRows(mounted.root).map(row => row.props['aria-label']), [
      '江苏电信v4, latency 33ms, 0.0% loss',
      '江苏联通v4, latency 44ms, 0.0% loss',
      '江苏移动v4, latency 11ms, 0.0% loss',
    ])
  }
  finally {
    mounted?.unmount()
    if (originalLang === undefined)
      delete globalThis.__nodePingLang
    else
      globalThis.__nodePingLang = originalLang
  }
})

test('keeps realtime zero-ms and full-loss values while missing history stays neutral', async () => {
  const mounted = await mountNavigation(NodePingSummary, { uuid: 'node-b', interactive: true })
  try {
    await settle()
    const rows = networkRows(mounted.root)
    assert.equal(rows.length, 3)
    assert.equal(rows[0].props['aria-label'], '江苏电信v4，延迟 0ms，丢包 0.0%')
    assert.equal(rows[1].props['aria-label'], '江苏联通v4，延迟 --，丢包 100.0%')
    for (const row of rows) {
      assert.equal(networkBars(row, 'latency').length, 10)
      assert.equal(networkBars(row, 'loss').length, 10)
      assert.ok(networkBars(row, 'latency').every(bar => bar.props.class.includes('bg-muted-foreground/10')))
      assert.ok(networkBars(row, 'loss').every(bar => bar.props.class.includes('bg-muted-foreground/10')))
    }
  }
  finally {
    mounted.unmount()
  }
})

test('keeps configured order and fallback padding without changing compact output', async () => {
  const originalOrder = [...globalThis.__nodePingNetworkOrder]
  globalThis.__nodePingNetworkOrder.splice(0, globalThis.__nodePingNetworkOrder.length, '江苏移动v4', 'missing-network')
  const ordered = await mountNavigation(NodePingSummary, { uuid: 'node-a', interactive: true })
  try {
    await settle()
    assert.deepEqual(networkRows(ordered.root).map(row => row.props['aria-label'].split('，')[0]), [
      '江苏移动v4',
      '江苏联通v4',
      '江苏电信v4',
    ])
  }
  finally {
    ordered.unmount()
    globalThis.__nodePingNetworkOrder.splice(0, globalThis.__nodePingNetworkOrder.length, ...originalOrder)
  }

  const compact = await mountNavigation(NodePingSummary, { uuid: 'node-a', compact: true, interactive: true })
  try {
    await settle()
    assert.equal(networkRows(compact.root).length, 0)
    const compactText = textContent(compact.root)
    assert.match(compactText, /电/)
    assert.match(compactText, /联/)
    assert.match(compactText, /移/)
  }
  finally {
    compact.unmount()
  }
})

test('interactive rows use native button activation once without bubbling to the card', async () => {
  let pingClicks = 0
  let cardClicks = 0
  const Wrapper = {
    setup() {
      return () => h('article', {
        onClick: () => {
          cardClicks++
        },
      }, [
        h(NodePingSummary, {
          uuid: 'node-a',
          interactive: true,
          onClick: () => { pingClicks++ },
        }),
      ])
    },
  }
  const mounted = await mountNavigation(Wrapper, {})
  try {
    await settle()
    const [row] = networkRows(mounted.root)
    assert.equal(row.props.type, 'button')
    assert.equal(row.props.onKeydown, undefined, 'native buttons own Enter/Space keyboard activation')

    for (const key of [undefined, 'Enter', ' ']) {
      const event = await dispatchElement(row, 'onClick', key === undefined ? {} : { key })
      assert.equal(event.cancelBubble, true)
      assert.equal(pingClicks, key === undefined ? 1 : key === 'Enter' ? 2 : 3)
      assert.equal(cardClicks, 0)
    }
  }
  finally {
    mounted.unmount()
  }
})

test('loading and RPC errors keep realtime rows visible without fabricating history', async () => {
  const nodeC = reactive({
    ping: {
      3: { name: '江苏电信v4', avg: 0, loss: 0 },
      2: { name: '江苏联通v4', avg: 18, loss: 0 },
      1: { name: '江苏移动v4', avg: 99, loss: 2 },
    },
  })
  globalThis.__nodePingNodes.set('node-c', nodeC)
  const savedRpc = globalThis.__nodePingRpc
  const rejectors = []
  globalThis.__nodePingRpc = () => new Promise((_resolve, reject) => rejectors.push(reject))
  const FreshSummary = await loadNodePingSummary()
  const mounted = await mountNavigation(FreshSummary, { uuid: 'node-c', interactive: true })
  try {
    await settle()
    const rowsWhileLoading = networkRows(mounted.root)
    assert.equal(rowsWhileLoading.length, 3)
    assert.ok(rowsWhileLoading.every(row => networkBars(row, 'latency').every(bar => bar.props.class.includes('bg-muted-foreground/10'))))
    assert.ok(rowsWhileLoading.every(row => networkBars(row, 'loss').every(bar => bar.props.class.includes('bg-muted-foreground/10'))))

    rejectors.forEach(reject => reject(new Error('offline')))
    await settle()
    const rowsAfterError = networkRows(mounted.root)
    assert.equal(rowsAfterError.length, 3)
    assert.ok(rowsAfterError.every(row => networkBars(row, 'latency').every(bar => bar.props.class.includes('bg-muted-foreground/10'))))
    assert.ok(rowsAfterError.every(row => networkBars(row, 'loss').every(bar => bar.props.class.includes('bg-muted-foreground/10'))))
  }
  finally {
    mounted.unmount()
    globalThis.__nodePingRpc = savedRpc
    globalThis.__nodePingNodes.delete('node-c')
  }
})

test('network latency and loss tooltips use separate line breaks and labels', async () => {
  const mounted = await mountNavigation(NodePingSummary, { uuid: 'node-a', interactive: true })
  try {
    await settle()
    const rows = networkRows(mounted.root)
    assert.equal(rows.length, 3)
    const latencyTooltip = networkBars(rows[0], 'latency')[0].props.title
    const lossTooltip = networkBars(rows[0], 'loss')[0].props.title
    assert.equal(latencyTooltip.split(String.fromCharCode(10)).at(-1), '30 ms')
    assert.equal(lossTooltip.split(String.fromCharCode(10)).at(-1), '丢包 0.0%')
    assert.equal(latencyTooltip.includes('丢包'), false)
  }
  finally {
    mounted.unmount()
  }
})

test('renders three network rows with separate latency and loss columns', async () => {
  const mounted = await mountNavigation(NodePingSummary, { uuid: 'node-a', interactive: true })
  try {
    await settle()
    const rows = networkRows(mounted.root)
    assert.equal(rows.length, 3)

    const columns = rows.map(row => findElements(row, element =>
      element.props?.['data-ping-metric'] === 'latency' || element.props?.['data-ping-metric'] === 'loss'))
    assert.deepEqual(columns.map(row => row.map(column => column.props['data-ping-metric'])), [
      ['latency', 'loss'],
      ['latency', 'loss'],
      ['latency', 'loss'],
    ])

    assert.match(textContent(rows[0]), /电信/)
    assert.match(textContent(columns[0][0]), /33ms/)
    assert.match(textContent(columns[0][1]), /0\.0%/)

    const latencyBars = findElements(columns[0][0], element => typeof element.props?.title === 'string')
    const lossBars = findElements(columns[0][1], element => typeof element.props?.title === 'string')
    assert.equal(latencyBars.length, 10)
    assert.equal(lossBars.length, 10)
    assert.ok(latencyBars.some(bar => bar.props.title.includes('30 ms')))
    assert.ok(latencyBars.every(bar => !bar.props.title.includes('丢包')))
    assert.ok(lossBars.every(bar => bar.props.title.includes('丢包')))

    const mobileColumns = columns[2]
    const mobileLatencyBars = findElements(mobileColumns[0], element => typeof element.props?.title === 'string')
    const mobileLossBars = findElements(mobileColumns[1], element => typeof element.props?.title === 'string')
    assert.ok(mobileLatencyBars.every(bar => bar.props.class.includes('bg-muted-foreground/15')))
    assert.ok(mobileLossBars.every(bar => bar.props.class.includes('bg-rose-500/70')))
  }
  finally {
    mounted.unmount()
  }
})

test.after(() => {
  globalThis.setInterval = savedSetInterval
  globalThis.clearInterval = savedClearInterval
  delete globalThis.__nodePingRecords
  delete globalThis.__nodePingTasks
  delete globalThis.__nodePingRpc
  delete globalThis.__nodePingNodes
  delete globalThis.__nodePingNetworkOrder
})
