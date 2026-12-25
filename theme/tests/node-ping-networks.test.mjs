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
      lang: 'zh-CN',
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

function networkBars(row) {
  return findElements(row, element => typeof element.props?.title === 'string')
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
      '江苏电信v4 33ms，丢包 0.0%',
      '江苏联通v4 44ms，丢包 0.0%',
      '江苏移动v4 11ms，丢包 0.0%',
    ])
    assert.equal(findElements(rows[0], element => element.props?.title?.includes('30 ms')).length, 10)
    assert.equal(findElements(rows[1], element => element.props?.title?.includes('200 ms')).length, 10)
    assert.equal(findElements(rows[2], element => element.props?.title?.includes('100.0%')).length, 10)
    assert.ok(networkBars(rows[2]).every(bar => bar.props.class.includes('bg-rose-500/70')))
  }
  finally {
    mounted.unmount()
  }
})

test('keeps realtime zero-ms and full-loss values while missing history stays neutral', async () => {
  const mounted = await mountNavigation(NodePingSummary, { uuid: 'node-b', interactive: true })
  try {
    await settle()
    const rows = networkRows(mounted.root)
    assert.equal(rows.length, 3)
    assert.equal(rows[0].props['aria-label'], '江苏电信v4 0ms，丢包 0.0%')
    assert.equal(rows[1].props['aria-label'], '江苏联通v4 --，丢包 100.0%')
    for (const row of rows) {
      assert.equal(networkBars(row).length, 10)
      assert.ok(networkBars(row).every(bar => bar.props.class.includes('bg-muted-foreground/10')))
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
    assert.deepEqual(networkRows(ordered.root).map(row => row.props['aria-label'].split(' ')[0]), [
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
    assert.ok(rowsWhileLoading.every(row => networkBars(row).every(bar => bar.props.class.includes('bg-muted-foreground/10'))))

    rejectors.forEach(reject => reject(new Error('offline')))
    await settle()
    const rowsAfterError = networkRows(mounted.root)
    assert.equal(rowsAfterError.length, 3)
    assert.ok(rowsAfterError.every(row => networkBars(row).every(bar => bar.props.class.includes('bg-muted-foreground/10'))))
  }
  finally {
    mounted.unmount()
    globalThis.__nodePingRpc = savedRpc
    globalThis.__nodePingNodes.delete('node-c')
  }
})

test('network history tooltips use real line breaks for time, latency and loss', async () => {
  const mounted = await mountNavigation(NodePingSummary, { uuid: 'node-a', interactive: true })
  try {
    await settle()
    const rows = networkRows(mounted.root)
    assert.equal(rows.length, 3)
    const tooltip = networkBars(rows[0])[0].props.title
    assert.match(tooltip, /\n30 ms\n丢包 0\.0%$/)
    assert.equal(tooltip.includes('\\n'), false, 'tooltips must not display literal backslash-n')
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
