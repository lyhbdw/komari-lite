/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { parse } from '@vue/compiler-dom'
import { renderToString } from '@vue/server-renderer'
import { compile, optimize } from '@tailwindcss/node'
import postcss from 'postcss'
import selectorParser from 'postcss-selector-parser'
import { createSSRApp, h } from 'vue'
import { loadSource, memoryStorage } from './helpers.mjs'

const root = resolve(dirname(new URL(import.meta.url).pathname), '..')
const attribute = (element, name) => element.props?.find(prop => prop.type === 6 && prop.name === name)?.value?.content
const classes = element => (attribute(element, 'class') ?? '').split(/\s+/)
function elements(node) {
  return [node, ...(node.children ?? []).flatMap(elements)].filter(item => item.type === 1)
}
function text(node) {
  return node.type === 2 ? node.content : (node.children ?? []).map(text).join('')
}

// Evaluate actual compiled utility declarations, not the source class spelling.
// The fixture inherits the browser's initial 16px root size. Only simple class
// font-size utilities and their responsive media queries apply to these spans.
function fontSizeAt(css, element, width) {
  const variables = new Map()
  css.walkDecls(/^--/, declaration => variables.set(declaration.prop, declaration.value))
  function pixels(value) {
    const resolved = value.replace(/var\((--[^)]+)\)/g, (_, name) => variables.get(name) ?? '')
    const length = resolved.match(/^([\d.]+)(px|rem)$/)
    assert.ok(length, `unsupported compiled CSS length: ${resolved}`)
    return Number(length[1]) * (length[2] === 'rem' ? 16 : 1)
  }
  let size = 16
  css.walkDecls('font-size', (declaration) => {
    const rule = declaration.parent
    if (rule.type !== 'rule')
      return
    const matches = selectorParser().astSync(rule.selector).nodes.some(selector =>
      selector.nodes.length === 1 && selector.nodes[0].type === 'class' && classes(element).includes(selector.nodes[0].value),
    )
    if (!matches)
      return
    for (let parent = rule.parent; parent; parent = parent.parent) {
      if (parent.type === 'atrule' && parent.name === 'media') {
        const minimum = parent.params.match(/^\((?:width >= |min-width:\s*)([\d.]+(?:px|rem))\)$/)
        assert.ok(minimum, `unsupported responsive condition: ${parent.params}`)
        if (width < pixels(minimum[1]))
          return
      }
    }
    size = pixels(declaration.value)
  })
  return size
}

test('FOLLOWUP-780 keeps the rendered finance amount compact in the half-width summary without shrinking other metrics', async (t) => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: memoryStorage() })
  t.after(() => {
    if (storage)
      Object.defineProperty(globalThis, 'localStorage', storage)
    else
      delete globalThis.localStorage
  })
  const { default: NodeGeneralCards } = await loadSource('src/components/NodeGeneralCards.vue', {
    inlineTemplate: true,
    stubs: {
      '@iconify/vue': 'export const Icon = { render: () => null }',
      '@/stores/app': 'export const useAppStore = () => ({ earthViewMode: "maps", disablePageAnimation: true, byteDecimals: 2 })',
      '@/stores/nodes': 'export const useNodesStore = () => ({ nodes: [] })',
      '@/components/NodeEarthMaps.vue': 'export const __esModule = true; export default { render: () => null }',
      '@/components/ui/data-tooltip': `import { h } from 'vue'; export const DataTooltip = { setup(_, { slots }) { return () => h('span', slots.default?.()) } }`,
      '@/components/ui/dialog': 'const Hidden = { render: () => null }; export { Hidden as Dialog, Hidden as DialogContent, Hidden as DialogDescription, Hidden as DialogHeader, Hidden as DialogTitle }',
    },
  })
  // A far-future prepaid CNY node exercises real finance calculation/formatting
  // deterministically; no exchange-rate fetch runs during server rendering.
  const app = createSSRApp({ render: () => h(NodeGeneralCards, { nodes: [{ price: 1448.39, currency: 'CNY', billing_cycle: 30, expired_at: '2999-01-01T00:00:00Z' }] }) })
  const warnings = []
  app.config.warnHandler = warning => warnings.push(warning)
  const html = await renderToString(app)
  assert.deepEqual(warnings, [])
  const rendered = elements(parse(html))
  const cards = rendered.filter(element => attribute(element, 'data-slot') === 'card')
  assert.equal(cards.length, 6, 'render all six real CardX summary cards')
  const metrics = cards.map(card => ({
    label: text(elements(card).find(element => element.tag === 'span')).trim(),
    value: elements(card).find(element => classes(element).includes('tabular-nums')),
  }))
  const amount = metrics.find(metric => metric.label === '含溢价总价值')?.value
  assert.ok(amount, 'locate the actual rendered finance value')
  assert.equal(text(amount).trim(), '¥1,448.39')

  const path = resolve(root, 'src/styles/main.css')
  const compiler = await compile(await readFile(path, 'utf8'), { base: dirname(path), from: path, onDependency() {} })
  const candidates = [...new Set(rendered.flatMap(classes).filter(Boolean))]
  const css = postcss.parse(optimize(compiler.build(candidates), { minify: false }).code)
  // Start with the independently reported viewport so RED names the exact bug.
  for (const width of [780, 768, 820, 900, 1023, 390, 1024, 1440]) {
    assert.equal(fontSizeAt(css, amount, width), width < 1024 ? 16 : 24, `finance amount font size at ${width}px`)
    for (const metric of metrics.filter(metric => metric.value !== amount))
      assert.equal(fontSizeAt(css, metric.value, width), width < 768 ? 16 : 24, `${metric.label} must keep its existing font size at ${width}px`)
  }
})

test('summary resource totals use one node pass for memory and disk', async () => {
  const source = await readFile(resolve(root, 'src/components/NodeGeneralCards.vue'), 'utf8')
  assert.equal(
    (source.match(/for \(const node of summaryNodes\.value\)/g) ?? []).length,
    1,
    'memory and disk totals should share one summary-nodes pass',
  )
})
