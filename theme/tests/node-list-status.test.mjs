/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { compileScript, parse } from '@vue/compiler-sfc'
import { renderToString } from '@vue/server-renderer'
import { build } from 'esbuild'
import { createSSRApp, h } from 'vue'
import { clickElement, createNodeRouter, dispatchElement, findElements, mountNavigation } from './node-navigation-helpers.mjs'

const root = resolve(dirname(new URL(import.meta.url).pathname), '..')
const directory = await mkdtemp(resolve(root, 'tests/.tmp-list-'))
const outfile = resolve(directory, 'list.mjs')
const passthrough = `import { h } from 'vue'; export default { inheritAttrs: false, setup(_, { slots, attrs }) { return () => h('span', attrs, slots.default?.()) } }`
globalThis.__nodeListHelperCalls = { customTags: 0, priceTags: 0, disk: 0, mem: 0, trafficUsed: 0, trafficUsedPercentage: 0, showTrafficProgress: 0 }
globalThis.__nodeListPriceTagText = 'price'
const stubs = {
  '@iconify/vue': `import { h } from 'vue'; export const Icon = { render: () => h('i') }`,
  '@/components/NodePingListCell.vue': `import { h } from 'vue'; export default { render: () => h('div') }`,
  '@/components/TrafficProgress.vue': `import { h } from 'vue'; export default { render: () => h('div', { 'data-traffic-progress': 'true' }) }`,
  '@/components/ui/badge': `${passthrough.replace('export default', 'const Badge =')}; export { Badge }`,
  '@/components/ui/data-tooltip': `${passthrough.replace('export default', 'const DataTooltip =')}; export { DataTooltip }`,
  '@/components/ui/progress-thin': 'export const ProgressThin = { render: () => null }',
  '@/composables/useBackgroundSurface': 'export const useBackgroundSurface = () => ({ pickSurfaceClass: () => "" })',
  '@/composables/useNodeFormatters': 'export const useNodeFormatters = () => ({ formatBytes: () => "3 B", formatBytesPerSecond: () => "0 B/s", formatUptime: () => "1d" })',
  '@/stores/app': 'export const useAppStore = () => ({ lang: "zh-CN", disablePageAnimation: true })',
  '@/utils/helper': 'export const formatDateTime = timestamp => timestamp ? String(timestamp).slice(0, 10) : "-"; export const getStatus = () => "default"; export const getStatusTextClass = () => ""',
  '@/utils/nodeHelpers': 'export const formatOfflineTime = () => "2025-01-01"; export const getCustomTags = () => { globalThis.__nodeListHelperCalls.customTags++; return ["custom"] }; export const getDiskPercentage = () => { globalThis.__nodeListHelperCalls.disk++; return 0 }; export const getMemPercentage = () => { globalThis.__nodeListHelperCalls.mem++; return 0 }; export const getPriceTags = () => { globalThis.__nodeListHelperCalls.priceTags++; return [{ text: globalThis.__nodeListPriceTagText }] }; export const getRemainingTimeTagClass = () => ""; export const getTrafficUsed = node => { globalThis.__nodeListHelperCalls.trafficUsed++; return (node.net_total_up || 0) + (node.net_total_down || 0) }; export const getTrafficUsedPercentage = node => { globalThis.__nodeListHelperCalls.trafficUsedPercentage++; return node.traffic_limit > 0 ? ((node.net_total_up || 0) + (node.net_total_down || 0)) / node.traffic_limit * 100 : 0 }; export const hasRegion = () => false; export const showTrafficProgress = node => { globalThis.__nodeListHelperCalls.showTrafficProgress++; return node.traffic_limit > 0 }',
  '@/utils/osImageHelper': 'export const getOSImage = () => ""; export const getOSName = () => "Linux"',
  '@/utils/regionHelper': 'export const getFlagSrc = () => ""; export const getRegionDisplayName = () => ""',
}

let NodeList
try {
  await build({
    entryPoints: [resolve(root, 'src/components/NodeList.vue')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    alias: { '@': resolve(root, 'src') },
    plugins: [{ name: 'render-list', setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => args.path in stubs ? { path: args.path, namespace: 'stub' } : undefined)
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'ts', resolveDir: root }))
      builder.onLoad({ filter: /\.vue$/ }, async (args) => {
        const source = await readFile(args.path, 'utf8')
        const { descriptor } = parse(source, { filename: args.path })
        const compiled = compileScript(descriptor, { id: 'list-test', genDefaultAs: '__component', inlineTemplate: true })
        return { contents: `${compiled.content}${String.fromCharCode(10)}export default __component`, loader: 'ts' }
      })
    } }],
  })
  NodeList = (await import(pathToFileURL(outfile).href)).default
}
finally {
  await rm(directory, { recursive: true, force: true })
}

async function renderNode(trafficLimit, possibleChina, online = true, overrides = {}, additionalNodes = []) {
  const node = {
    uuid: 'node',
    name: 'Edge node',
    online,
    time: '2025-01-01T00:00:00Z',
    region: '',
    tags: '',
    os: 'Linux',
    price: 0,
    billing_cycle: 30,
    currency: 'CNY',
    traffic_limit: trafficLimit,
    traffic_limit_type: 'sum',
    net_total_up: 1,
    net_total_down: 2,
    net_out: 0,
    net_in: 0,
    uptime: 1,
    cpu: 0,
    load: 0,
    load5: 0,
    load15: 0,
    ram: 0,
    mem_total: 1,
    disk: 0,
    disk_total: 1,
    possible_china: possibleChina,
    ...overrides,
  }
  const app = createSSRApp({ render: () => h(NodeList, { nodes: [node, ...additionalNodes] }) })
  app.use(await createNodeRouter('/monitor/'))
  const warnings = []
  app.config.warnHandler = message => warnings.push(message)
  const html = await renderToString(app)
  assert.deepEqual(warnings, [])
  return html
}

function textContent(node) {
  return node.text ?? (node.children ?? []).map(textContent).join('')
}

function installElementStub(testContext) {
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  const restoreElement = () => {
    if (previousDescriptor)
      Object.defineProperty(globalThis, 'Element', previousDescriptor)
    else
      delete globalThis.Element
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'Element'), previousDescriptor)
  }
  testContext.after(restoreElement)
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: class {} })
  return restoreElement
}

test('Element descriptor teardown runs even when unmount fails', () => {
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  const teardowns = []
  try {
    installElementStub({
      after: (callback) => {
        teardowns.push(callback)
      },
    })
    assert.equal(teardowns.length, 1, 'register restoration before mounting can throw')
    const unmountError = new Error('simulated unmount failure')
    assert.throws(
      () => {
        throw unmountError
      },
      error => error === unmountError,
    )
    for (const teardown of teardowns)
      teardown()
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'Element'), previousDescriptor)
  }
  finally {
    if (teardowns.length)
      teardowns[0]()
    else if (previousDescriptor)
      Object.defineProperty(globalThis, 'Element', previousDescriptor)
    else
      delete globalThis.Element
  }
})

test('Element descriptor teardown runs after a failing node:test body', async () => {
  const directory = await mkdtemp(resolve(root, 'tests/.tmp-element-after-'))
  const testFile = resolve(directory, 'element-after.test.mjs')
  const source = `import assert from 'node:assert/strict'
import test from 'node:test'
const initialDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Element')
Object.defineProperty(globalThis, 'Element', { configurable: true, enumerable: false, get: () => 'prior Element value' })
const expectedDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Element')
${installElementStub.toString()}
test('intentional failure triggers registered teardown', (t) => {
  installElementStub(t)
  throw new Error('intentional node:test body failure')
})
test('runner restores the complete prior descriptor after failure', () => {
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'Element'), expectedDescriptor)
})
test.after(() => {
  if (initialDescriptor)
    Object.defineProperty(globalThis, 'Element', initialDescriptor)
  else
    delete globalThis.Element
})
`
  try {
    await writeFile(testFile, source)
    const environment = { ...process.env }
    delete environment.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', testFile], {
      cwd: root,
      encoding: 'utf8',
      env: environment,
    })
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    assert.equal(result.error, undefined, 'launch child node:test runner')
    assert.equal(result.status, 1, `expect only the deliberate child test failure:\n${output}`)
    assert.match(output, /^# tests 2$/m)
    assert.match(output, /^# pass 1$/m)
    assert.match(output, /^# fail 1$/m)
    assert.match(output, /^not ok 1 - intentional failure triggers registered teardown$/m)
    assert.match(output, /^ok 2 - runner restores the complete prior descriptor after failure$/m)
    assert.match(output, /intentional node:test body failure/)
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
})

function makeSortableNode(uuid, name, os = 'Linux') {
  return {
    uuid,
    name,
    os,
    online: true,
    time: '2025-01-01T00:00:00Z',
    region: '',
    tags: '',
    price: 0,
    billing_cycle: 30,
    currency: 'CNY',
    traffic_limit: 0,
    traffic_limit_type: 'sum',
    net_total_up: 0,
    net_total_down: 0,
    net_out: 0,
    net_in: 0,
    uptime: 1,
    cpu: 0,
    load: 0,
    load5: 0,
    load15: 0,
    ram: 0,
    mem_total: 1,
    disk: 0,
    disk_total: 1,
    possible_china: null,
  }
}

test('list avoids recomputing traffic percentage while sorting cached nodes', async (t) => {
  const restoreElement = installElementStub(t)
  const makeNode = (uuid, name, traffic) => ({
    uuid,
    name,
    online: true,
    tags: '',
    os: 'Linux',
    price: 0,
    billing_cycle: 30,
    currency: 'CNY',
    traffic_limit: 10,
    traffic_limit_type: 'sum',
    net_total_up: traffic,
    net_total_down: 0,
    net_out: 0,
    net_in: 0,
    uptime: 1,
    cpu: 0,
    load: 0,
    load5: 0,
    load15: 0,
    ram: 0,
    mem_total: 1,
    disk: 0,
    disk_total: 1,
    possible_china: null,
  })
  let mounted
  try {
    mounted = await mountNavigation(NodeList, {
      nodes: [makeNode('one', 'One', 1), makeNode('two', 'Two', 2), makeNode('three', 'Three', 3)],
    })
    const trafficHeader = findElements(mounted.root, element => element.props?.class?.includes('cursor-pointer') && textContent(element).includes('流量'))[0]
    assert.ok(trafficHeader, 'find the traffic sort header')

    globalThis.__nodeListHelperCalls.trafficUsedPercentage = 0
    await clickElement(trafficHeader)

    assert.equal(globalThis.__nodeListHelperCalls.trafficUsedPercentage, 0)
  }
  finally {
    mounted?.unmount()
    restoreElement()
  }
})

test('list preserves case-insensitive text sorting, empty values and stable ties', async (t) => {
  const makeNode = (uuid, name, os) => ({
    uuid,
    name,
    os,
    online: true,
    time: '2025-01-01T00:00:00Z',
    tags: '',
    region: '',
    price: 0,
    billing_cycle: 30,
    currency: 'CNY',
    traffic_limit: 0,
    traffic_limit_type: 'sum',
    net_total_up: 0,
    net_total_down: 0,
    net_out: 0,
    net_in: 0,
    uptime: 1,
    cpu: 0,
    load: 0,
    load5: 0,
    load15: 0,
    ram: 0,
    mem_total: 1,
    disk: 0,
    disk_total: 1,
    possible_china: null,
  })
  const nodes = [
    makeNode('a', 'delta', 'Windows'),
    makeNode('b', 'BRAVO', 'linux'),
    makeNode('c', 'bravo', 'LINUX'),
    makeNode('d', 'Alpha', undefined),
    makeNode('e', 'echo', 'freebsd'),
    makeNode('f', '', ''),
  ]
  const restoreElement = installElementStub(t)
  let mounted
  try {
    mounted = await mountNavigation(NodeList, { nodes })
    const sortedNames = () => findElements(mounted.root, element => element.type === 'a').map(textContent)
    const header = label => findElements(
      mounted.root,
      element => element.props?.class?.includes('cursor-pointer') && textContent(element).trim() === label,
    )[0]
    const nameHeader = header('节点')
    assert.ok(nameHeader, 'find the sortable node-name header')
    await clickElement(nameHeader)
    assert.deepEqual(sortedNames(), ['', 'Alpha', 'BRAVO', 'bravo', 'delta', 'echo'])
    await clickElement(nameHeader)
    assert.deepEqual(sortedNames(), ['echo', 'delta', 'BRAVO', 'bravo', 'Alpha', ''])

    const osHeader = header('系统')
    assert.ok(osHeader, 'find the sortable OS header')
    await clickElement(osHeader)
    assert.deepEqual(sortedNames(), ['Alpha', '', 'echo', 'BRAVO', 'bravo', 'delta'])
    await clickElement(osHeader)
    assert.deepEqual(sortedNames(), ['delta', 'BRAVO', 'bravo', 'echo', 'Alpha', ''])
  }
  finally {
    mounted?.unmount()
    restoreElement()
  }
})

test('name sorting treats undefined as empty and keeps stable ties', async (t) => {
  const nodes = [
    makeSortableNode('missing-name', undefined),
    makeSortableNode('alpha-name', 'Alpha'),
    makeSortableNode('empty-name', ''),
  ]
  const clickedNodes = []
  const previousElementDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  const restoreElement = installElementStub(t)
  let mounted
  try {
    mounted = await mountNavigation(NodeList, {
      nodes,
      onClick: node => clickedNodes.push(node),
    })
    const nameHeader = findElements(
      mounted.root,
      element => element.props?.class?.includes('cursor-pointer') && textContent(element).trim() === '节点',
    )[0]
    assert.ok(nameHeader, 'find the sortable node-name header')
    await clickElement(nameHeader)
    for (const row of findElements(mounted.root, element => element.props?.class?.includes('group/row')))
      await clickElement(row)
    assert.deepEqual(clickedNodes.map(node => node.uuid), ['missing-name', 'empty-name', 'alpha-name'])
  }
  finally {
    mounted?.unmount()
    restoreElement()
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'Element'), previousElementDescriptor)
  }
})

test('sorting leaves the caller node array order unchanged', async (t) => {
  const nodes = [makeSortableNode('zulu', 'Zulu'), makeSortableNode('alpha', 'Alpha')]
  const originalOrder = [...nodes]
  const restoreElement = installElementStub(t)
  let mounted
  try {
    mounted = await mountNavigation(NodeList, { nodes })
    const nameHeader = findElements(
      mounted.root,
      element => element.props?.class?.includes('cursor-pointer') && textContent(element).trim() === '节点',
    )[0]
    assert.ok(nameHeader, 'find the sortable node-name header')
    await clickElement(nameHeader)
    assert.strictEqual(nodes[0], originalOrder[0])
    assert.strictEqual(nodes[1], originalOrder[1])
  }
  finally {
    mounted?.unmount()
    restoreElement()
  }
})

test('sorted row events retain the original node object references', async (t) => {
  const nodes = [makeSortableNode('zulu', 'Zulu'), makeSortableNode('alpha', 'Alpha')]
  const clickedNodes = []
  const restoreElement = installElementStub(t)
  let mounted
  try {
    mounted = await mountNavigation(NodeList, {
      nodes,
      onClick: node => clickedNodes.push(node),
    })
    const nameHeader = findElements(
      mounted.root,
      element => element.props?.class?.includes('cursor-pointer') && textContent(element).trim() === '节点',
    )[0]
    assert.ok(nameHeader, 'find the sortable node-name header')
    await clickElement(nameHeader)
    for (const row of findElements(mounted.root, element => element.props?.class?.includes('group/row')))
      await clickElement(row)
    assert.equal(clickedNodes.length, 2)
    assert.strictEqual(clickedNodes[0], nodes[1])
    assert.strictEqual(clickedNodes[1], nodes[0])
  }
  finally {
    mounted?.unmount()
    restoreElement()
  }
})

test('text sorting lowercases each node name once per sort pass', async (t) => {
  let calls = 0
  const nodes = Array.from({ length: 16 }, (_, i) => {
    const name = `SortNode-${(i * 11) % 16}`
    return {
      uuid: `sort-${i}`,
      name: {
        toLowerCase() {
          calls++
          return name.toLowerCase()
        },
        toString: () => name,
      },
      os: 'Linux',
      online: true,
      time: '2025-01-01T00:00:00Z',
      tags: '',
      region: '',
      price: 0,
      billing_cycle: 30,
      currency: 'CNY',
      traffic_limit: 0,
      traffic_limit_type: 'sum',
      net_total_up: 0,
      net_total_down: 0,
      net_out: 0,
      net_in: 0,
      uptime: 1,
      cpu: 0,
      load: 0,
      load5: 0,
      load15: 0,
      ram: 0,
      mem_total: 1,
      disk: 0,
      disk_total: 1,
      possible_china: null,
    }
  })
  const restoreElement = installElementStub(t)
  let mounted
  try {
    mounted = await mountNavigation(NodeList, { nodes })
    const nameHeader = findElements(
      mounted.root,
      element => element.props?.class?.includes('cursor-pointer') && textContent(element).trim() === '节点',
    )[0]
    assert.ok(nameHeader, 'find the sortable node-name header')
    await clickElement(nameHeader)
  }
  finally {
    mounted?.unmount()
    restoreElement()
  }
  assert.equal(calls, nodes.length)
})

test('list shows one derived verdict, used traffic and no empty meter for unlimited nodes', async () => {
  const html = await renderNode(0, true)
  const traffic = html.slice(html.indexOf('<!-- 流量 -->'), html.indexOf('<!-- 速率 -->'))
  assert.match(html, /送中/)
  assert.doesNotMatch(html, /未送中/)
  assert.match(traffic, /3 B \/ ∞/)
  assert.doesNotMatch(traffic, /data-traffic-progress/)
  assert.doesNotMatch(traffic, /0\.0%/)
})

test('list shows neutral unknown verdict and utilization meter when limited', async () => {
  const html = await renderNode(10, null)
  assert.match(html, /未知/)
  assert.match(html, /30\.0%/)
  assert.match(html, /data-traffic-progress="true"/)
})

test('list keeps the reroute verdict visible in the offline row', async () => {
  const html = await renderNode(0, false, false)
  assert.match(html, /离线/)
  assert.match(html, /未送中/)
})

test('offline identity renders once while preserving its status and report time', async () => {
  const html = await renderNode(0, false, false)
  const text = html.replace(/<!--[\s\S]*?-->|<[^>]*>/g, '')
  assert.equal((text.match(/Edge node/g) ?? []).length, 1, 'the offline node name must not be duplicated under its native link')
  assert.equal((text.match(/未送中/g) ?? []).length, 1, 'the offline verdict must not be duplicated in an overlay')
  assert.match(text, /离线/)
  assert.match(text, /2025-01-01/)
})

test('list node name is a native detail link for online and offline nodes', async () => {
  for (const online of [true, false]) {
    const html = await renderNode(0, null, online, { uuid: 'edge/one' })
    const link = html.match(/<a\b[^>]+href="\/monitor\/instance\/edge%2Fone"[^>]*>\s*Edge node\s*<\/a>/)
    assert.ok(link, 'the node name must render as a real, base-aware detail anchor')
    assert.doesNotMatch(link[0], /tabindex="-1"|role="button"/)
    assert.equal((html.match(/<a\b/g) ?? []).length, 1, 'only the name is linked, never the row or Ping controls')
  }
})

test('list name link has visible keyboard focus for online and offline rows', async () => {
  for (const online of [true, false]) {
    const html = await renderNode(0, null, online)
    const link = html.match(/<a\b[^>]+href="[^"]*\/instance\/node"[^>]*>/)?.[0] ?? ''
    assert.match(link, /focus-visible:outline-2/)
    assert.match(link, /focus-visible:outline-offset-2/)
    assert.match(link, /focus-visible:outline-ring/)
    assert.match(link, /focus-visible:bg-card/)
  }
})

test('unfocused offline name link remains directly pointer-accessible', async () => {
  const html = await renderNode(0, null, false)
  const link = html.match(/<a\b[^>]+href="[^"]*\/instance\/node"[^>]*>/)?.[0] ?? ''
  const classes = link.match(/\bclass="([^"]*)"/)?.[1].split(/\s+/) ?? []
  // Guard the pointer contract; dispatched events cannot test pointer hit targets.
  assert.doesNotMatch(html, /class="absolute inset-0 z-2\b/, 'no duplicate offline overlay may intercept the row')
  assert.ok(classes.includes('relative'), 'the name link must be positioned without keyboard focus')
  assert.ok(classes.includes('z-3'), 'the unfocused name link must retain its stacking level')
  assert.ok(!classes.includes('pointer-events-none'), 'the name link must accept pointer events')
})

test('list name navigation does not bubble into row clicks or interfere with Ping', async () => {
  let rowClicks = 0
  const pingClicks = []
  const node = { uuid: 'node', name: 'Edge node', online: true, tags: '', os: 'Linux', price: 0, load: 0, load5: 0, load15: 0 }
  const mounted = await mountNavigation(NodeList, {
    nodes: [node],
    onClick: () => { rowClicks++ },
    onPingClick: value => pingClicks.push(value),
  })
  try {
    const [link] = findElements(mounted.root, element => element.type === 'a')
    const [row] = findElements(mounted.root, element => element.props.class?.includes('group/row'))
    const [ping] = findElements(mounted.root, element => element.props['aria-label'] === 'Edge node 延迟 / 丢包')
    assert.ok(link)
    assert.ok(ping)
    await clickElement(link)
    assert.equal(mounted.router.currentRoute.value.fullPath, '/instance/node')
    assert.equal(rowClicks, 0, 'RouterLink must not also emit the row navigation event')

    await mounted.router.push('/')
    const modifiedClick = await clickElement(link, { ctrlKey: true })
    assert.equal(modifiedClick.defaultPrevented, false)
    assert.equal(mounted.router.currentRoute.value.fullPath, '/')
    assert.equal(rowClicks, 0)

    await clickElement(ping)
    for (const key of ['Enter', ' ']) {
      const event = await dispatchElement(ping, 'onKeydown', { key })
      assert.equal(event.defaultPrevented, true)
    }
    assert.deepEqual(pingClicks, [node, node, node])
    assert.equal(rowClicks, 0)
    assert.equal(mounted.router.currentRoute.value.fullPath, '/')

    await clickElement(row)
    assert.equal(rowClicks, 1, 'clicking the row outside the name still emits once')
  }
  finally {
    mounted.unmount()
  }
})

test('list keeps per-node metric helpers from repeating within one render', async () => {
  for (const key of Object.keys(globalThis.__nodeListHelperCalls))
    globalThis.__nodeListHelperCalls[key] = 0

  await renderNode(10, null)

  assert.deepEqual({
    disk: globalThis.__nodeListHelperCalls.disk,
    mem: globalThis.__nodeListHelperCalls.mem,
    trafficUsed: globalThis.__nodeListHelperCalls.trafficUsed,
    trafficUsedPercentage: globalThis.__nodeListHelperCalls.trafficUsedPercentage,
    showTrafficProgress: globalThis.__nodeListHelperCalls.showTrafficProgress,
  }, {
    disk: 1,
    mem: 1,
    trafficUsed: 1,
    trafficUsedPercentage: 1,
    showTrafficProgress: 1,
  })
})

test('list recalculates time-sensitive price tags once per render without persisting them', async () => {
  for (const key of Object.keys(globalThis.__nodeListHelperCalls))
    globalThis.__nodeListHelperCalls[key] = 0

  globalThis.__nodeListPriceTagText = 'first-price'
  const firstHtml = await renderNode(10, null)
  globalThis.__nodeListPriceTagText = 'next-price'
  const secondHtml = await renderNode(10, null)

  assert.match(firstHtml, /custom/)
  assert.match(firstHtml, /first-price/)
  assert.match(secondHtml, /next-price/)
  assert.equal(globalThis.__nodeListHelperCalls.customTags, 2)
  assert.equal(globalThis.__nodeListHelperCalls.priceTags, 2)
})

test('mounted list updates price-tag text and expiry tooltip on the same instance', async (t) => {
  const restoreElement = installElementStub(t)
  for (const key of Object.keys(globalThis.__nodeListHelperCalls))
    globalThis.__nodeListHelperCalls[key] = 0

  const node = {
    uuid: 'price-node',
    name: 'Price node',
    online: true,
    time: '2025-01-01T00:00:00Z',
    region: '',
    tags: '',
    os: 'Linux',
    price: 10,
    billing_cycle: 30,
    currency: 'CNY',
    expired_at: '2025-01-01T00:00:00Z',
    traffic_limit: 10,
    traffic_limit_type: 'sum',
    net_total_up: 1,
    net_total_down: 2,
    net_out: 0,
    net_in: 0,
    uptime: 1,
    cpu: 0,
    load: 0,
    load5: 0,
    load15: 0,
    ram: 0,
    mem_total: 1,
    disk: 0,
    disk_total: 1,
    possible_china: null,
  }
  globalThis.__nodeListPriceTagText = 'first-price'
  let mounted
  try {
    mounted = await mountNavigation(NodeList, { nodes: [node] })
    const originalInstance = mounted.componentInstance
    assert.ok(originalInstance, 'capture the mounted NodeList component instance before updating props')
    const findPriceTooltip = expiry => findElements(
      mounted.root,
      element => element.type === 'span' && element.props?.content === expiry,
    )[0]

    const initialTooltip = findPriceTooltip('2025-01-01')
    assert.ok(initialTooltip, 'render the price tag expiry as tooltip content')
    assert.match(textContent(initialTooltip), /first-price/, 'render the initial price-tag text')

    globalThis.__nodeListPriceTagText = 'next-price'
    await mounted.updateProps({ nodes: [{ ...node, expired_at: '2025-01-02T00:00:00Z' }] })

    assert.equal(mounted.componentInstance, originalInstance, 'updating node data should preserve the mounted NodeList instance')
    const updatedTooltip = findPriceTooltip('2025-01-02')
    assert.ok(updatedTooltip, 'update the expiry tooltip content after a same-instance render')
    assert.match(textContent(updatedTooltip), /next-price/, 'update the visible price-tag text after a same-instance render')
    assert.doesNotMatch(textContent(updatedTooltip), /first-price/, 'do not retain the prior price-tag text')
  }
  finally {
    mounted?.unmount()
    restoreElement()
  }
})

test('list caches metrics and custom tags independently for each node', async () => {
  for (const key of Object.keys(globalThis.__nodeListHelperCalls))
    globalThis.__nodeListHelperCalls[key] = 0

  const secondNode = {
    uuid: 'node-two',
    name: 'Second node',
    online: true,
    tags: '',
    os: 'Linux',
    price: 0,
    traffic_limit: 20,
    traffic_limit_type: 'sum',
    net_total_up: 2,
    net_total_down: 3,
    net_out: 0,
    net_in: 0,
    cpu: 0,
    load: 0,
    load5: 0,
    load15: 0,
    ram: 0,
    mem_total: 1,
    disk: 0,
    disk_total: 1,
  }
  const html = await renderNode(10, null, true, {}, [secondNode])

  assert.match(html, /Edge node/)
  assert.match(html, /Second node/)
  assert.equal(globalThis.__nodeListHelperCalls.customTags, 2)
  assert.equal(globalThis.__nodeListHelperCalls.priceTags, 2)
  assert.equal(globalThis.__nodeListHelperCalls.disk, 2)
  assert.equal(globalThis.__nodeListHelperCalls.mem, 2)
  assert.equal(globalThis.__nodeListHelperCalls.trafficUsed, 2)
  assert.equal(globalThis.__nodeListHelperCalls.showTrafficProgress, 2)
})
