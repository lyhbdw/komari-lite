/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { compile, optimize } from '@tailwindcss/node'
import { parse } from '@vue/compiler-dom'
import { renderToString } from '@vue/server-renderer'
import postcss from 'postcss'
import selectorParser from 'postcss-selector-parser'
import { createSSRApp, h } from 'vue'
import { loadSource } from './helpers.mjs'

const root = resolve(dirname(new URL(import.meta.url).pathname), '..')
const attribute = (element, name) => element.props?.find(prop => prop.type === 6 && prop.name === name)?.value?.content
const classes = element => (attribute(element, 'class') ?? '').split(/\s+/)
function paths(node, ancestors = []) {
  const next = node.type === 1 ? [...ancestors, node] : ancestors
  return [next, ...(node.children ?? []).flatMap(child => paths(child, next))]
}

// Evaluate the real compiled display utilities at a 16px root size. Inline
// projection opacity remains responsible for hiding the globe's back side.
function displayAt(css, element, width) {
  let display = element.tag === 'div' ? 'block' : 'inline'
  css.walkDecls('display', (declaration) => {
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
        const minimum = parent.params.match(/^\((?:width >= |min-width:\s*)([\d.]+)(px|rem)\)$/)
        assert.ok(minimum, `unsupported responsive condition: ${parent.params}`)
        if (width < Number(minimum[1]) * (minimum[2] === 'rem' ? 16 : 1))
          return
      }
    }
    display = declaration.value
  })
  return display
}

test('globe country flags are not display-hidden on phones or desktops', async () => {
  const { default: NodeEarthGlobe } = await loadSource('src/components/NodeEarthGlobe.vue', {
    inlineTemplate: true,
    stubs: {
      '@iconify/vue': 'export const Icon = { render: () => null }',
      '@/stores/app': 'export const useAppStore = () => ({ isDark: false, earthViewMode: "earth-stop", byteDecimals: 2 })',
      '@/stores/nodes': 'export const useNodesStore = () => ({ earthNodes: [] })',
    },
  })
  const nodes = ['CN', 'US'].map(region => ({ region, online: true, net_in: 1024, net_out: 2048 }))
  const app = createSSRApp({ render: () => h(NodeEarthGlobe, { nodes }) })
  const warnings = []
  app.config.warnHandler = warning => warnings.push(warning)
  const html = await renderToString(app)
  assert.deepEqual(warnings, [])
  const renderedPaths = paths(parse(html))
  const flagPaths = renderedPaths.filter(path => path.at(-1)?.tag === 'img' && attribute(path.at(-1), 'src')?.startsWith('/assets/flags/'))
  assert.deepEqual(flagPaths.map(path => attribute(path.at(-1), 'src')).sort(), ['/assets/flags/CN.svg', '/assets/flags/US.svg'])

  const cssPath = resolve(root, 'src/styles/main.css')
  const compiler = await compile(await readFile(cssPath, 'utf8'), { base: dirname(cssPath), from: cssPath, onDependency() {} })
  const candidates = [...new Set(renderedPaths.flat().flatMap(classes).filter(Boolean))]
  const css = postcss.parse(optimize(compiler.build(candidates), { minify: false }).code)
  for (const width of [390, 320, 375, 430, 639, 640, 768, 1440]) {
    for (const path of flagPaths) {
      const code = attribute(path.at(-1), 'alt')
      for (const element of path)
        assert.notEqual(displayAt(css, element, width), 'none', `${code} flag and its ancestors must not be display-hidden at ${width}px`)
    }
  }
})
