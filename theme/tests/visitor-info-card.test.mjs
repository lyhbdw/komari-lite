/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parse } from '@vue/compiler-dom'
import { registerTS } from '@vue/compiler-sfc'
import { renderToString } from '@vue/server-renderer'
import ts from 'typescript'
import { createRenderer, createSSRApp, h, reactive } from 'vue'
import { loadSource, memoryStorage, settle } from './helpers.mjs'
import { clickElement, dispatchElement, findElements } from './node-navigation-helpers.mjs'

// Existing helper compiles SFCs; imported reka PrimitiveProps needs TS resolution.
// Register only in this dedicated Node test process; do not alter the old helper.
registerTS(() => ts)

const label = node => node.props?.['aria-label']
const text = node => String(node.text ?? '') + (node.children ?? []).map(text).join('')
const buttons = root => findElements(root, node => node.type === 'button')
function control(root, name) {
  const matches = buttons(root).filter(node => label(node) === name)
  assert.equal(matches.length, 1, `one native button named ${name}`)
  return matches[0]
}
const paragraphs = root => findElements(root, node => node.type === 'p').map(text)
const expanded = root => control(root, '收起访客信息').props['aria-expanded']

// Only the DOM host is synthetic. Vue's renderer, component handlers, Button /
// reka Primitive, reactive state, privacy functions and TransitionGroup are real.
// A zero-duration style host runs transitions without claiming browser geometry.
async function fixture(t, { ip = '198.51.100.42', footer = false, enabled = true } = {}) {
  const state = reactive({ enabled, countryCode: '' })
  const settingWrites = []
  const storage = memoryStorage()
  const requests = []
  const appStore = {
    get visitorInfoCardEnabled() { return state.enabled },
    set visitorInfoCardEnabled(value) { settingWrites.push(value); state.enabled = value },
    get visitorCountryCode() { return state.countryCode },
    set visitorCountryCode(value) { state.countryCode = value },
  }
  const saved = new Map(['__visitorUX', 'window', 'document', 'navigator', 'Element', 'requestAnimationFrame', 'fetch', 'localStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const install = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  install('__visitorUX', { appStore })
  const { default: Component } = await loadSource(footer ? 'src/components/Footer.vue' : 'src/components/VisitorInfoCard.vue', {
    inlineTemplate: true,
    stubs: {
      '@iconify/vue': 'export const Icon = { render: () => null }',
      '@/stores/app': 'export const useAppStore = () => globalThis.__visitorUX.appStore',
      '@/utils/api': 'export const getSharedApi = () => ({ getVersion: async () => ({ version: "synthetic" }) })',
      '@/components/ui/data-tooltip': `import { h } from 'vue'; export const DataTooltip = { setup(_, { slots }) { return () => h('span', slots.default?.()) } }`,
    },
  })
  let active = null
  let parentClicks = 0
  const document = { body: { offsetHeight: 0 }, get activeElement() { return active } }
  const window = { setTimeout, clearTimeout, getComputedStyle: () => ({ transitionDelay: '0s', transitionDuration: '0s', animationDelay: '0s', animationDuration: '0s', transitionProperty: 'none' }) }
  class HostElement {
    constructor(type) {
      this.type = type
      this.nodeType = 1
      this.props = {}
      this.children = []
      this.style = {}
      this.ownerDocument = document
      const tokens = new Set()
      this.classList = { add: value => tokens.add(value), remove: value => tokens.delete(value) }
    }

    get parentNode() { return this.parent }
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 } }
    cloneNode() { return new HostElement(this.type) }
    appendChild(node) { insert(node, this) }
    removeChild(node) { remove(node) }
    focus() { active = this }
    getAttribute(name) { return this.props[name] }
  }
  function remove(node) {
    if (node.parent)
      node.parent.children = node.parent.children.filter(child => child !== node)
    node.parent = null
  }
  function insert(node, parent, anchor = null) {
    remove(node)
    node.parent = parent
    const index = anchor ? parent.children.indexOf(anchor) : -1
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
  }
  install('window', window)
  install('document', document)
  install('navigator', { userAgent: 'Synthetic Android Chrome/130.0' })
  install('Element', HostElement)
  install('requestAnimationFrame', callback => { queueMicrotask(() => callback(0)); return 1 })
  install('localStorage', storage)
  install('fetch', async (url) => {
    requests.push(String(url))
    assert.equal(url, 'https://api.ip.sb/geoip', 'only the unchanged initial lookup may run, fully intercepted')
    return { ok: true, json: async () => ({ ip, isp: 'Synthetic ISP', country: 'Synthetic Country', city: 'QA City', country_code: 'ZZ' }) }
  })
  const renderer = createRenderer({
    createElement: type => new HostElement(type),
    createText: value => ({ type: '#text', text: value, children: [] }),
    createComment: value => ({ type: '#comment', text: '', comment: value, children: [] }),
    setText: (node, value) => { node.text = value },
    setElementText: (node, value) => { node.text = value; node.children = [] },
    parentNode: node => node.parent ?? null,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    insert,
    remove,
    patchProp: (node, key, _previous, value) => { node.props[key] = value },
  })
  const root = { children: [] }
  const warnings = []
  const errors = []
  const app = renderer.createApp({ render: () => h('section', { onClick: () => { parentClicks++ } }, [h(Component)]) })
  app.config.warnHandler = warning => warnings.push(warning)
  app.config.errorHandler = error => errors.push(String(error?.stack ?? error))
  t.after(async () => {
    app.unmount()
    await settle()
    for (const [key, descriptor] of saved) {
      if (descriptor)
        Object.defineProperty(globalThis, key, descriptor)
      else
        delete globalThis[key]
    }
    assert.deepEqual(warnings, [], 'no Vue render warnings')
    assert.deepEqual(errors, [], 'no swallowed transition/component errors')
    assert.deepEqual(settingWrites, [], 'local controls must never write the global enable setting')
    assert.deepEqual(storage.writes, [], 'local controls must never persist preferences')
  })
  app.mount(root)
  await settle()
  return { root, Component, appStore, state, requests, document, get parentClicks() { return parentClicks }, async flush() { await settle() } }
}

// The memory renderer has no browser default actions. Guard native button
// semantics, dispatch real handlers without preventing Enter/Space, then model
// the platform's one default click. This is not an independent browser key test.
async function pressNativeButton(button, key) {
  assert.equal(button.type, 'button')
  assert.equal(button.props.type, 'button', 'never submit a surrounding form')
  assert.notEqual(button.props.tabindex, -1)
  assert.notEqual(button.props.disabled, true)
  const down = await dispatchElement(button, 'onKeydown', { key })
  const up = await dispatchElement(button, 'onKeyup', { key })
  assert.equal(down.defaultPrevented || up.defaultPrevented, false, 'retain native Enter/Space activation')
  await clickElement(button, { detail: 0 })
  await settle()
}

test('visitor SSR exposes real shared Button controls with no nested interactions', async (t) => {
  const f = await fixture(t)
  const app = createSSRApp({ render: () => h(f.Component) })
  const html = await renderToString(app)
  const walk = node => [node, ...(node.children ?? []).flatMap(walk)]
  const nodes = walk(parse(html))
  const attr = (node, name) => node.props?.find(prop => prop.type === 6 && prop.name === name)?.value?.content
  const renderedButtons = nodes.filter(node => node.type === 1 && node.tag === 'button')
  const toggle = renderedButtons.find(node => attr(node, 'aria-label') === '展开访客信息')
  assert.ok(toggle, 'collapsed visitor must have a native named expand button')
  assert.equal(attr(toggle, 'type'), 'button')
  assert.equal(attr(toggle, 'aria-expanded'), 'false')
  assert.equal(attr(toggle, 'data-slot'), 'button', 'use the real existing Vue Button, not a lookalike')
  assert.equal(attr(toggle, 'data-variant'), 'ghost')
  assert.equal(attr(toggle, 'data-size'), 'icon-xs')
  assert.ok(attr(toggle, 'class').includes('focus-visible:ring-'), 'retain shared Button focus indication')
  assert.ok(nodes.some(node => attr(node, 'id') === attr(toggle, 'aria-controls')))
  assert.ok(renderedButtons.some(node => attr(node, 'aria-label') === '隐藏访客信息'))
  for (const button of renderedButtons)
    assert.equal(walk(button).slice(1).some(node => ['button', 'a', 'input', 'select', 'textarea'].includes(node.tag)), false, 'buttons must be siblings, never nested')
})

test('visitor expands and collapses via native controls while preserving rows and IPv4 masking', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(paragraphs(f.root), ['Synthetic Country · QA City', '198.51.***.42', 'Chrome'])
  const row = findElements(f.root, node => node.type === 'p')[0]
  await clickElement(row)
  assert.equal(control(f.root, '展开访客信息').props['aria-expanded'], false, 'clicking passive content must not toggle through a container')
  await clickElement(control(f.root, '展开访客信息'))
  await f.flush()
  assert.equal(expanded(f.root), true)
  assert.equal(paragraphs(f.root).length, 6)
  assert.deepEqual(paragraphs(f.root).slice(0, 5), ['Synthetic Country · QA City', 'Android 手机', '198.51.100.42', 'Chrome', 'Synthetic ISP'])
  assert.match(paragraphs(f.root)[5], /\d{4}\/\d{2}\/\d{2}/)
  await clickElement(control(f.root, '收起访客信息'))
  await f.flush()
  assert.deepEqual(paragraphs(f.root), ['Synthetic Country · QA City', '198.51.***.42', 'Chrome'])
  assert.equal(control(f.root, '展开访客信息').props['aria-expanded'], false)
  assert.equal(f.requests.length, 1, 'UI toggles must not add lookups')
})

test('visitor hide removes the pill and restore returns collapsed locally with keyboard focus', async (t) => {
  const f = await fixture(t)
  await clickElement(control(f.root, '展开访客信息'))
  await f.flush()
  assert.equal(expanded(f.root), true)
  await clickElement(control(f.root, '隐藏访客信息'))
  await f.flush()
  assert.deepEqual(paragraphs(f.root), [], 'hidden state removes the original content, not merely makes it transparent')
  assert.equal(buttons(f.root).length, 1)
  const restore = control(f.root, '显示访客信息')
  assert.equal(text(restore).trim(), '显示访客信息')
  assert.equal(f.document.activeElement, restore, 'focus follows the replacement restore control')
  assert.equal(f.appStore.visitorInfoCardEnabled, true)
  assert.equal(text(f.root).includes('198.51.100.42'), false)
  await clickElement(restore)
  await f.flush()
  assert.equal(f.document.activeElement, control(f.root, '展开访客信息'))
  assert.equal(control(f.root, '展开访客信息').props['aria-expanded'], false)
  assert.ok(paragraphs(f.root).includes('198.51.***.42'), 'restoring must not reveal the previous expanded IP')
  assert.equal(f.requests.length, 1)
})

test('visitor native Enter and Space activation changes state exactly once without bubbling', async (t) => {
  const f = await fixture(t)
  await pressNativeButton(control(f.root, '展开访客信息'), 'Enter')
  assert.equal(expanded(f.root), true)
  await pressNativeButton(control(f.root, '收起访客信息'), ' ')
  assert.equal(control(f.root, '展开访客信息').props['aria-expanded'], false)
  await pressNativeButton(control(f.root, '隐藏访客信息'), 'Enter')
  await pressNativeButton(control(f.root, '显示访客信息'), ' ')
  assert.equal(control(f.root, '展开访客信息').props['aria-expanded'], false)
  assert.equal(f.parentClicks, 0, 'controls must not also activate a click ancestor')
  assert.equal(f.requests.length, 1)
})

test('visitor IPv6 privacy survives expansion, hiding and restoration', async (t) => {
  const ip = '2001:db8:abcd:1234:5678:9abc:def0:1234'
  const f = await fixture(t, { ip })
  assert.ok(paragraphs(f.root).includes('2001:db8:abcd:1234:*'))
  assert.equal(text(f.root).includes(ip), false)
  await clickElement(control(f.root, '展开访客信息'))
  await f.flush()
  assert.ok(paragraphs(f.root).includes(ip))
  await clickElement(control(f.root, '隐藏访客信息'))
  await f.flush()
  await clickElement(control(f.root, '显示访客信息'))
  await f.flush()
  assert.ok(paragraphs(f.root).includes('2001:db8:abcd:1234:*'))
  assert.equal(text(f.root).includes(ip), false)
  assert.equal(f.requests.length, 1)
})

test('the real Footer enable switch still gates both visitor pill and recovery entry', async (t) => {
  const f = await fixture(t, { footer: true, enabled: false })
  assert.deepEqual(buttons(f.root), [])
  assert.equal(f.requests.length, 0)
  f.state.enabled = true
  await f.flush()
  await clickElement(control(f.root, '隐藏访客信息'))
  await f.flush()
  control(f.root, '显示访客信息')
  f.state.enabled = false
  await f.flush()
  assert.deepEqual(buttons(f.root), [], 'disabled global setting must not leave a bypass restore control')
  f.state.enabled = true
  await f.flush()
  assert.equal(control(f.root, '展开访客信息').props['aria-expanded'], false, 'a fresh mount uses the original visible/collapsed default')
  assert.equal(buttons(f.root).some(button => label(button) === '显示访客信息'), false)
  assert.equal(f.requests.length, 2, 'only the existing lookup on each enabled mount may run')
})
