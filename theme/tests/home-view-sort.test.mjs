/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import test from 'node:test'
import { reactive } from 'vue'
import { loadSource, mountSetup } from './helpers.mjs'

const nodes = [
  { uuid: 'offline', online: false, expired_at: null, monthlyCost: 50, trafficPct: 20 },
  { uuid: 'second', online: true, expired_at: '10', monthlyCost: 10, trafficPct: 80 },
  { uuid: 'third', online: true, expired_at: '20', monthlyCost: 30, trafficPct: 40 },
  { uuid: 'fourth', online: true, expired_at: '40', monthlyCost: 20, trafficPct: 60 },
  { uuid: 'fifth', online: true, expired_at: '15', monthlyCost: 30, trafficPct: 10 },
]

const fixture = globalThis.__homeSortFixture = {
  calls: { expiry: 0, cost: 0, traffic: 0 },
  regionCalls: [],
  appStore: reactive({
    homeScrollPosition: 0,
    nodeSelectedGroup: 'all',
    nodeViewMode: 'card',
    earthViewMode: 'hide',
    loading: false,
    connectionError: false,
    disablePageAnimation: true,
  }),
  nodesStore: reactive({ nodes: [...nodes], earthNodes: [], groups: [] }),
}

const emptyComponent = 'export default {}'
const uiStub = `const Stub = {}; export { Stub as Alert, Stub as AlertDescription, Stub as AlertTitle, Stub as Dialog, Stub as DialogContent, Stub as DialogHeader, Stub as DialogTitle, Stub as Empty, Stub as Input, Stub as Tabs, Stub as TabsContent, Stub as TabsList, Stub as TabsTrigger }`
const stubs = {
  '@iconify/vue': 'export const Icon = {}',
  '@vueuse/core': 'export const useDebounceFn = fn => fn',
  'vue-router': 'export const useRouter = () => ({ push() {} })',
  '@/components/NodeCard.vue': emptyComponent,
  '@/components/NodeCardSkeleton.vue': emptyComponent,
  '@/components/NodeGeneralCards.vue': emptyComponent,
  '@/components/NodeGeneralCardsSkeleton.vue': emptyComponent,
  '@/components/NodeList.vue': emptyComponent,
  '@/components/NodeExpiryBanner.vue': emptyComponent,
  '@/components/PingChart.vue': emptyComponent,
  '@/components/ui/alert': uiStub,
  '@/components/ui/dialog': uiStub,
  '@/components/ui/empty': uiStub,
  '@/components/ui/input': uiStub,
  '@/components/ui/tabs': uiStub,
  '@/composables/useBackgroundSurface': 'export const useBackgroundSurface = () => ({ pickSurfaceClass: () => "" })',
  '@/composables/useViewActivity': 'export const provideViewActivity = () => {}',
  '@/stores/app': 'export const useAppStore = () => globalThis.__homeSortFixture.appStore',
  '@/stores/nodes': 'export const useNodesStore = () => globalThis.__homeSortFixture.nodesStore',
  '@/utils/financeHelper': `
    export const sharedExchangeRates = { value: {} }
    export function calculateMonthlyAverageCostCNY(node) {
      globalThis.__homeSortFixture.calls.cost++
      return node.monthlyCost
    }
  `,
  '@/utils/nodeHelpers': `
    export function getTrafficUsedPercentage(node) {
      globalThis.__homeSortFixture.calls.traffic++
      return node.trafficPct
    }
    export function isNodeInGroup() { return true }
    export function parseNodeGroups(group) {
      return typeof group === 'string' ? group.split(',').map(value => value.trim()).filter(Boolean) : []
    }
  `,
  '@/utils/regionHelper': `
    export function isRegionMatch(region, search, normalizedSearch) {
      globalThis.__homeSortFixture.regionCalls.push([region, search, normalizedSearch])
      return region.toLowerCase().includes(normalizedSearch ?? search.toLowerCase().trim())
    }
  `,
  '@/utils/tagHelper': `
    export function getDaysUntilExpired(expiredAt) {
      globalThis.__homeSortFixture.calls.expiry++
      return Number(expiredAt)
    }
  `,
}

const { default: HomeView } = await loadSource('src/views/HomeView.vue', { stubs })

function mountHomeView() {
  let bindings
  const app = mountSetup(() => {
    bindings = HomeView.setup({}, { expose() {} })
    return () => null
  })
  return { app, bindings }
}

function order(bindings, mode) {
  bindings.currentSort.value = mode
  return bindings.nodeList.value.map(node => node.uuid)
}

function resetCalls() {
  fixture.calls.expiry = 0
  fixture.calls.cost = 0
  fixture.calls.traffic = 0
}

test('HomeView preserves case-insensitive, trimmed search across node fields', (t) => {
  const searchNodes = [
    { uuid: 'name', name: 'Alpha Host', region: '', os: '', group: '', tags: '', public_remark: '', online: true },
    { uuid: 'region', name: 'Beta Host', region: 'US-West', os: '', group: '', tags: '', public_remark: '', online: true },
    { uuid: 'os', name: 'Gamma Host', region: '', os: 'Debian Linux', group: '', tags: '', public_remark: '', online: true },
    { uuid: 'group', name: 'Delta Host', region: '', os: '', group: 'Blue Team', tags: '', public_remark: '', online: true },
    { uuid: 'tags', name: 'Epsilon Host', region: '', os: '', group: '', tags: 'VIP node', public_remark: '', online: true },
    { uuid: 'remark', name: 'Zeta Host', region: '', os: '', group: '', tags: '', public_remark: 'Watch this', online: true },
  ]
  fixture.nodesStore.nodes = searchNodes
  fixture.regionCalls.length = 0
  const { app, bindings } = mountHomeView()
  t.after(() => {
    app.unmount()
    fixture.nodesStore.nodes = [...nodes]
    fixture.regionCalls.length = 0
  })

  for (const [query, expected] of [
    ['  aLPHa ', ['name']],
    ['  WEST ', ['region']],
    [' LINUX ', ['os']],
    [' BLUE ', ['group']],
    [' vip ', ['tags']],
    [' WATCH ', ['remark']],
    ['   ', searchNodes.map(node => node.uuid)],
  ]) {
    bindings.debouncedSearchText.value = query
    assert.deepEqual(bindings.nodeList.value.map(node => node.uuid), expected, `query ${JSON.stringify(query)}`)
  }

  assert.ok(fixture.regionCalls.some(([region, search, normalizedSearch]) =>
    region === 'US-West' && search === '  WEST ' && normalizedSearch === 'west'),
  'region matching receives the original and pre-normalized query')
})

test('HomeView normalizes the search query once per filter pass', (t) => {
  const searchNodes = Array.from({ length: 6 }, (_, index) => ({
    uuid: `search-${index}`,
    name: `Host ${index}`,
    region: 'US-West',
    os: '',
    group: '',
    tags: '',
    public_remark: '',
    online: true,
  }))
  fixture.nodesStore.nodes = searchNodes
  const { app, bindings } = mountHomeView()
  t.after(() => {
    app.unmount()
    fixture.nodesStore.nodes = [...nodes]
  })

  const query = '  UNIQUE-QUERY  '
  const trimmedQuery = 'UNIQUE-QUERY'
  const normalizedQuery = trimmedQuery.toLowerCase()
  const lowercaseUntrimmedQuery = '  unique-query  '
  const normalizationInputs = new Set([query, trimmedQuery, normalizedQuery, lowercaseUntrimmedQuery])
  const originalTrim = String.prototype.trim
  const originalToLowerCase = String.prototype.toLowerCase
  let queryTrimCalls = 0
  let queryLowercaseCalls = 0
  String.prototype.trim = function () {
    if (normalizationInputs.has(String(this)))
      queryTrimCalls++
    return originalTrim.call(this)
  }
  String.prototype.toLowerCase = function () {
    if (normalizationInputs.has(String(this)))
      queryLowercaseCalls++
    return originalToLowerCase.call(this)
  }

  try {
    bindings.debouncedSearchText.value = query
    assert.equal(bindings.nodeList.value.length, 0)
  }
  finally {
    String.prototype.trim = originalTrim
    String.prototype.toLowerCase = originalToLowerCase
  }

  assert.deepEqual({ trim: queryTrimCalls, lowercase: queryLowercaseCalls }, { trim: 1, lowercase: 1 },
    'normalize the query once outside the node loop')
})

test('HomeView keeps existing default, expiry, cost, traffic and stable-tie ordering', (t) => {
  fixture.nodesStore.nodes = [...nodes]
  const { app, bindings } = mountHomeView()
  t.after(() => app.unmount())

  assert.deepEqual(order(bindings, 'default'), ['second', 'third', 'fourth', 'fifth', 'offline'])
  assert.deepEqual(order(bindings, 'expiry'), ['second', 'fifth', 'third', 'fourth', 'offline'])
  assert.deepEqual(order(bindings, 'cost_desc'), ['offline', 'third', 'fifth', 'fourth', 'second'])
  assert.deepEqual(order(bindings, 'cost_asc'), ['second', 'fourth', 'third', 'fifth', 'offline'])
  assert.deepEqual(order(bindings, 'traffic'), ['second', 'fourth', 'third', 'offline', 'fifth'])
})

test('HomeView selected numeric sort derives one key per participating node', (t) => {
  fixture.nodesStore.nodes = [...nodes]
  const { app, bindings } = mountHomeView()
  t.after(() => app.unmount())

  for (const [mode, metric, expected] of [
    ['expiry', 'expiry', nodes.filter(node => node.expired_at).length],
    ['cost_desc', 'cost', nodes.length],
    ['cost_asc', 'cost', nodes.length],
    ['traffic', 'traffic', nodes.length],
  ]) {
    resetCalls()
    bindings.currentSort.value = mode
    assert.equal(bindings.nodeList.value.length, nodes.length)
    assert.equal(fixture.calls[metric], expected, `${mode} should derive a sort key once per applicable node`)
  }

  resetCalls()
  bindings.currentSort.value = 'default'
  bindings.nodeList.value
  assert.deepEqual(fixture.calls, { expiry: 0, cost: 0, traffic: 0 })
})

test('HomeView does no numeric sort work for zero or one node', (t) => {
  const { app, bindings } = mountHomeView()
  t.after(() => app.unmount())

  for (const subset of [[], nodes.slice(0, 1)]) {
    fixture.nodesStore.nodes = subset
    for (const mode of ['expiry', 'cost_desc', 'cost_asc', 'traffic']) {
      resetCalls()
      bindings.currentSort.value = mode
      assert.deepEqual(bindings.nodeList.value.map(node => node.uuid), subset.map(node => node.uuid))
      assert.deepEqual(fixture.calls, { expiry: 0, cost: 0, traffic: 0 }, `${mode} should skip an unneeded comparison`)
    }
  }
})

test('HomeView sorting benchmark with synthetic keys (opt in)', {
  skip: process.env.KOMARI_SORT_BENCH !== '1',
}, (t) => {
  const { app, bindings } = mountHomeView()
  t.after(() => {
    app.unmount()
    fixture.nodesStore.nodes = [...nodes]
  })
  const benchNodes = Array.from({ length: 1000 }, (_, index) => ({
    uuid: `bench-${index}`,
    online: index % 4 !== 0,
    expired_at: String((index * 61) % 365 + 1),
    monthlyCost: (index * 83) % 997,
    trafficPct: (index * 73) % 1000,
  }))
  fixture.nodesStore.nodes = benchNodes
  bindings.currentSort.value = 'cost_desc'
  for (let i = 0; i < 10; i++) {
    fixture.nodesStore.nodes = benchNodes.slice()
    bindings.nodeList.value
  }
  if (globalThis.gc)
    globalThis.gc()
  const heapBefore = process.memoryUsage().heapUsed
  const samples = []
  let result
  let totalMetricCalls = 0
  for (let i = 0; i < 50; i++) {
    fixture.nodesStore.nodes = benchNodes.slice()
    resetCalls()
    const start = process.hrtime.bigint()
    result = bindings.nodeList.value
    samples.push(Number(process.hrtime.bigint() - start) / 1e6)
    totalMetricCalls += fixture.calls.cost
  }
  const heapAfter = process.memoryUsage().heapUsed
  const sorted = [...samples].sort((a, b) => a - b)
  const report = {
    fixture: 'synthetic 1000-node list; sort key stub records calls',
    iterations: samples.length,
    nodes: result.length,
    medianMs: sorted[Math.floor(sorted.length / 2)],
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
    heapDeltaBytes: heapAfter - heapBefore,
    totalMetricCalls,
    avgMetricCallsPerSort: totalMetricCalls / samples.length,
  }
  assert.equal(result.length, benchNodes.length)
  t.diagnostic(`HOME_SORT_BENCH ${JSON.stringify(report)}`)
})
