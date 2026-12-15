import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
// eslint-disable-next-line test/no-import-node-test -- this workspace runs node --test
import test from 'node:test'
import { loadSource, renderer } from './helpers.mjs'

const root = resolve(new URL('..', import.meta.url).pathname)

test('list ping wrapper preserves the summary UUID and compact mode', async (t) => {
  const previousSummary = globalThis.__nodePingSummary
  delete globalThis.__nodePingSummary
  t.after(() => {
    if (previousSummary === undefined)
      delete globalThis.__nodePingSummary
    else
      globalThis.__nodePingSummary = previousSummary
  })

  const module = await loadSource('src/components/NodePingListCell.vue', {
    inlineTemplate: true,
    stubs: {
      '@/components/NodePingSummary.vue': `import { h } from 'vue'; export default {
        props: { uuid: String, compact: Boolean },
        setup(props, { attrs }) {
          globalThis.__nodePingSummary = { uuid: props.uuid, compact: props.compact, attrs: { ...attrs } }
          return () => h('span')
        }
      }`,
    },
  })
  const app = renderer.createApp(module.default, { uuid: 'node-1' })
  app.config.warnHandler = () => {}
  app.mount({ children: [] })

  assert.deepEqual(globalThis.__nodePingSummary, {
    uuid: 'node-1',
    compact: true,
    attrs: {},
  })
})

test('list ping wrapper and caller do not carry an unused online prop', async () => {
  const [wrapper, list] = await Promise.all([
    readFile(resolve(root, 'src/components/NodePingListCell.vue'), 'utf8'),
    readFile(resolve(root, 'src/components/NodeList.vue'), 'utf8'),
  ])

  assert.doesNotMatch(wrapper, /\bonline\s*:\s*boolean/)
  assert.doesNotMatch(list, /:online="node\.online"/)
})
