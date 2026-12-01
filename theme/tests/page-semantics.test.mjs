/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { renderToString } from '@vue/server-renderer'
import { createSSRApp, h } from 'vue'
import { loadSource } from './helpers.mjs'

const root = new URL('../', import.meta.url)
const passthrough = `import { h } from 'vue'; const Component = { setup(_, { slots, attrs }) { return () => h('div', attrs, slots.default?.()) } };`

test('entry HTML declares the actual default visitor language', async () => {
  const html = await readFile(new URL('index.html', root), 'utf8')
  const store = await readFile(new URL('src/stores/app.ts', root), 'utf8')
  const defaultLanguage = store.match(/const lang = ref<Lang>\('([^']+)'\)/)?.[1]
  assert.equal(defaultLanguage, 'zh-CN')
  assert.equal(html.match(/<html\b[^>]+\blang="([^"]*)"/)?.[1], defaultLanguage)
})

test('site title is the page h1 without changing its existing visual classes', async () => {
  const { default: Header } = await loadSource('src/components/Header.vue', {
    inlineTemplate: true,
    stubs: {
      '@/stores/app': 'export const useAppStore = () => ({ publicSettings: { sitename: "Visitor status" }, themeMode: "auto", isDark: false, isLoggedIn: false })',
      '@/components/ui/button': `${passthrough} export { Component as Button }`,
      '@/components/ui/data-tooltip': `${passthrough} export { Component as DataTooltip }`,
      '@/components/ui/dropdown-menu': `${passthrough} export { Component as DropdownMenu, Component as DropdownMenuContent, Component as DropdownMenuItem, Component as DropdownMenuTrigger }`,
    },
  })
  const app = createSSRApp({ render: () => h(Header) })
  const warnings = []
  app.config.warnHandler = message => warnings.push(message)
  const html = await renderToString(app)
  assert.match(html, /<h1 class="m-0 text-lg font-semibold">\s*Visitor status\s*<\/h1>/)
  assert.equal((html.match(/<h1\b/g) ?? []).length, 1)
  assert.doesNotMatch(html, /<h3\b/)
  assert.deepEqual(warnings, [])
})
