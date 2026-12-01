/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
  '@/utils/helper': 'export const formatDateTime = () => "2025-01-01"; export const getStatus = () => "default"; export const getStatusTextClass = () => ""',
  '@/utils/nodeHelpers': 'export const formatOfflineTime = () => "2025-01-01"; export const getCustomTags = () => []; export const getDiskPercentage = () => 0; export const getMemPercentage = () => 0; export const getPriceTags = () => []; export const getRemainingTimeTagClass = () => ""; export const getTrafficUsed = node => (node.net_total_up || 0) + (node.net_total_down || 0); export const getTrafficUsedPercentage = node => node.traffic_limit > 0 ? ((node.net_total_up || 0) + (node.net_total_down || 0)) / node.traffic_limit * 100 : 0; export const hasRegion = () => false; export const showTrafficProgress = node => node.traffic_limit > 0',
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

async function renderNode(trafficLimit, possibleChina, online = true, overrides = {}) {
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
  const app = createSSRApp({ render: () => h(NodeList, { nodes: [node] }) })
  app.use(await createNodeRouter('/monitor/'))
  const warnings = []
  app.config.warnHandler = message => warnings.push(message)
  const html = await renderToString(app)
  assert.deepEqual(warnings, [])
  return html
}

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
