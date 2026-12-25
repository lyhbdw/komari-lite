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

// Keep the inherited SFC compilation setup for the Footer integration fixture.
registerTS(() => ts)

const label = node => node.props?.['aria-label']
const text = node => String(node.text ?? '') + (node.children ?? []).map(text).join('')
const buttons = root => findElements(root, node => node.type === 'button')
function control(root, name) {
  const matches = buttons(root).filter(node => label(node) === name)
  assert.equal(matches.length, 1, `one native button named ${name}`)
  return matches[0]
}
// Accept the predecessor's paragraphs as well, so RED reaches the old behavior.
const values = root => findElements(root, node => node.type === 'p' || node.props?.['data-visitor-value'] !== undefined).map(text)
const expanded = root => control(root, '收起访客信息').props['aria-expanded']
const isIcon = node => String(node.props?.class).split(/\s+/).includes('h-4')

// Only the DOM host is synthetic. Vue's renderer, component handlers, reactive
// state, privacy functions and TransitionGroup are real. This has no geometry.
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

test('visitor card content toggles the whole card without separate action buttons', async (t) => {
  const f = await fixture(t)
  const firstValue = findElements(f.root, node => node.type === 'p' || node.props?.['data-visitor-value'] !== undefined)[0]
  await clickElement(firstValue)
  await f.flush()
  assert.equal(buttons(f.root).some(node => label(node) === '收起访客信息'), true, 'clicking visitor content expands the card')
  assert.equal(buttons(f.root).length, 1, 'the card is the only button; no close or separate toggle')
  const card = control(f.root, '收起访客信息')
  assert.equal(values(card).length, 6, 'the action encloses the entire visitor card content')
  card.focus()
  await clickElement(card)
  await f.flush()
  assert.equal(control(f.root, '展开访客信息'), card, 'collapse keeps the same native button')
  assert.equal(values(card).length, 3)
  assert.equal(f.document.activeElement, card, 'focus stays on the card')
  assert.equal(f.parentClicks, 0, 'one activation never bubbles into an ancestor')
  assert.equal(f.requests.length, 1)
})

test('visitor SSR exposes one named native card button with valid phrasing content', async (t) => {
  const f = await fixture(t)
  const app = createSSRApp({ render: () => h(f.Component) })
  const html = await renderToString(app)
  const walk = node => [node, ...(node.children ?? []).flatMap(walk)]
  const nodes = walk(parse(html))
  const attr = (node, name) => node.props?.find(prop => prop.type === 6 && prop.name === name)?.value?.content
  const renderedButtons = nodes.filter(node => node.type === 1 && node.tag === 'button')
  assert.equal(renderedButtons.length, 1, 'no separate expand, hide or restore controls remain')
  const toggle = renderedButtons[0]
  assert.equal(attr(toggle, 'aria-label'), '展开访客信息')
  assert.equal(attr(toggle, 'type'), 'button')
  assert.equal(attr(toggle, 'aria-expanded'), 'false')
  assert.ok(attr(toggle, 'class').includes('focus-visible:ring-'), 'retain a visible keyboard focus indicator')
  assert.ok(nodes.some(node => attr(node, 'id') === attr(toggle, 'aria-controls')))
  assert.equal(attr(toggle, 'aria-describedby'), attr(toggle, 'aria-controls'), 'visitor information remains available to assistive technology')
  assert.equal(walk(toggle).slice(1).some(node => ['button', 'a', 'input', 'select', 'textarea', 'div', 'p'].includes(node.tag)), false, 'native card button has phrasing content and no nested interactions')
})

test('visitor card toggles preserve rows, IPv4 masking and consistent sibling styling', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(values(f.root), ['Synthetic Country · QA City', '198.51.***.42', 'Chrome'])
  const maskedIp = findElements(f.root, node => node.props?.['data-visitor-value'] !== undefined && text(node) === '198.51.***.42')[0]
  assert.ok(maskedIp, 'collapsed visitor pill retains its masked IP')
  assert.ok(text(f.root).includes('IP'), 'the collapsed bottom pill visibly identifies the IP value')
  const ipGroup = findElements(f.root, node => node.props?.role === 'group')[0]
  assert.ok(ipGroup, 'the IP readout retains its accessible group label')
  assert.equal(ipGroup.props['aria-label'], '访客 IP：198.51.***.42', 'the collapsed label preserves the masked address')
  assert.equal(String(ipGroup.props.class).split(/\s+/).includes('bg-primary/5'), false, 'the collapsed IP readout avoids a nested highlight capsule')
  assert.equal(findElements(ipGroup, isIcon).length, 0, 'the collapsed readout omits its redundant network icon')
  const ipTextClasses = String(maskedIp.props.class).split(/\s+/)
  assert.ok(ipTextClasses.includes('text-xs') && ipTextClasses.includes('font-medium') && ipTextClasses.includes('text-muted-foreground'), 'IP value uses the shared visitor text style')
  assert.equal(ipTextClasses.includes('font-mono'), false, 'IP value does not switch to a different font')
  const ipLabel = findElements(ipGroup, node => node.type === 'span' && text(node).trim() === 'IP')[0]
  assert.ok(String(ipLabel?.props.class).split(/\s+/).includes('text-xs'), 'IP label uses the shared text size')
  assert.equal(String(ipLabel?.props.class).split(/\s+/).includes('font-semibold'), false, 'IP label does not add a different weight')
  assert.equal(String(maskedIp.parent?.props?.class).split(/\s+/).includes('hidden'), false, 'masked IP stays visible on narrow screens')
  await clickElement(control(f.root, '展开访客信息'))
  await f.flush()
  assert.equal(expanded(f.root), true)
  assert.equal(values(f.root).length, 6)
  assert.deepEqual(values(f.root).slice(0, 5), ['Synthetic Country · QA City', 'Android 手机', '198.51.100.42', 'Chrome', 'Synthetic ISP'])
  const expandedIpGroup = findElements(f.root, node => node.props?.role === 'group')[0]
  assert.equal(expandedIpGroup.props['aria-label'], '访客 IP：198.51.100.42', 'the expanded label reflects the revealed address')
  const expandedIpIcon = findElements(expandedIpGroup, isIcon)[0]
  assert.ok(String(expandedIpIcon?.props.class).split(/\s+/).includes('bg-emerald-500/10'), 'expanded IP icon uses the same background as other visitor icons')
  assert.ok(String(expandedIpIcon?.props.class).split(/\s+/).includes('text-emerald-600'), 'expanded IP icon uses the same foreground color as other visitor icons')
  assert.match(values(f.root)[5], /\d{4}\/\d{2}\/\d{2}/)
  await clickElement(control(f.root, '收起访客信息'))
  await f.flush()
  assert.deepEqual(values(f.root), ['Synthetic Country · QA City', '198.51.***.42', 'Chrome'])
  assert.equal(control(f.root, '展开访客信息').props['aria-expanded'], false)
  assert.equal(f.requests.length, 1, 'UI toggles must not add lookups')
})

test('expanded visitor layout uses content-sized shrinkable columns instead of equal tracks', async (t) => {
  const f = await fixture(t)
  const card = control(f.root, '展开访客信息')
  const content = () => findElements(card, node => node.props?.id === card.props['aria-controls'])[0]
  assert.ok(String(content().props.class).split(/\s+/).includes('flex'), 'collapsed pill keeps its existing flex layout')
  await clickElement(card)
  await f.flush()
  const classes = String(content().props.class).split(/\s+/)
  assert.ok(classes.includes('grid-cols-[minmax(0,max-content)_minmax(0,max-content)]'), 'expanded tracks follow their own content and can shrink on narrow screens')
  assert.equal(classes.includes('grid-cols-2'), false, 'shorter right column must not inherit the left column width')
  assert.equal(values(card).length, 6, 'compact layout keeps all six information rows')
  const ipValue = findElements(card, node => node.props?.['data-visitor-value'] !== undefined && text(node) === '198.51.100.42')[0]
  const ipClasses = String(ipValue.props.class).split(/\s+/)
  assert.ok(ipClasses.includes('whitespace-normal') && ipClasses.includes('break-all'), 'content sizing retains address wrapping')
})

test('visitor card radius switches from collapsed pill to one small expanded radius', async (t) => {
  const f = await fixture(t)
  const card = control(f.root, '展开访客信息')
  const radiusClasses = () => String(card.props.class).split(/\s+/).filter(value => value.startsWith('rounded-'))
  assert.deepEqual(radiusClasses(), ['rounded-[15px]'], 'collapsed card uses its finite half-height radius instead of Tailwind full/infinite radius')
  for (let i = 0; i < 3; i++) {
    await clickElement(card)
    await f.flush()
    assert.deepEqual(radiusClasses(), ['rounded-xl'], 'expanded card has one small radius, without a conflicting pill class')
    assert.equal(values(card).length, 6)
    await clickElement(card)
    await f.flush()
    assert.deepEqual(radiusClasses(), ['rounded-[15px]'], 'collapse restores only the finite pill radius')
  }
  assert.equal(f.requests.length, 1, 'radius transitions never add lookups')
})

test('visitor native Enter and Space activation changes state exactly once without bubbling', async (t) => {
  const f = await fixture(t)
  await pressNativeButton(control(f.root, '展开访客信息'), 'Enter')
  assert.equal(expanded(f.root), true)
  await pressNativeButton(control(f.root, '收起访客信息'), ' ')
  assert.equal(control(f.root, '展开访客信息').props['aria-expanded'], false)
  assert.equal(buttons(f.root).length, 1)
  assert.equal(f.parentClicks, 0, 'controls must not also activate a click ancestor')
  assert.equal(f.requests.length, 1)
})

test('visitor IPv6 privacy survives repeated whole-card expansion and collapse', async (t) => {
  const ip = '2001:db8:abcd:1234:5678:9abc:def0:1234'
  const f = await fixture(t, { ip })
  assert.ok(values(f.root).includes('2001:db8:abcd:1234:*'))
  assert.equal(text(f.root).includes(ip), false)
  for (let i = 0; i < 3; i++) {
    await clickElement(control(f.root, '展开访客信息'))
    await f.flush()
    assert.ok(values(f.root).includes(ip))
    await clickElement(control(f.root, '收起访客信息'))
    await f.flush()
    assert.ok(values(f.root).includes('2001:db8:abcd:1234:*'))
    assert.equal(text(f.root).includes(ip), false)
    assert.equal(findElements(f.root, node => String(node.props?.['aria-label'] ?? '').includes(ip)).length, 0, 'collapsed accessible labels must not reveal full IPv6')
  }
  assert.equal(f.requests.length, 1)
})

test('the real Footer enable switch still gates the whole visitor card', async (t) => {
  const f = await fixture(t, { footer: true, enabled: false })
  assert.deepEqual(buttons(f.root), [])
  assert.equal(f.requests.length, 0)
  f.state.enabled = true
  await f.flush()
  await clickElement(control(f.root, '展开访客信息'))
  await f.flush()
  assert.equal(expanded(f.root), true)
  f.state.enabled = false
  await f.flush()
  assert.deepEqual(buttons(f.root), [], 'disabled global setting must remove the entire visitor card')
  f.state.enabled = true
  await f.flush()
  assert.equal(control(f.root, '展开访客信息').props['aria-expanded'], false, 'a fresh mount uses the original visible/collapsed default')
  assert.equal(buttons(f.root).length, 1)
  assert.equal(f.requests.length, 2, 'only the existing lookup on each enabled mount may run')
})
