import { createRenderer, h, nextTick, ref, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

// Use real RouterLink resolution, including encoded params and a non-root base.
export async function createNodeRouter(base = '/') {
  const component = { render: () => null }
  const router = createRouter({
    history: createMemoryHistory(base),
    routes: [
      { path: '/', name: 'home', component },
      { path: '/instance/:id', name: 'instance-detail', component },
    ],
  })
  await router.push('/')
  await router.isReady()
  return router
}

// Keep real Vue components and RouterLink handlers; only the DOM host is in memory.
const renderer = createRenderer({
  createElement: type => ({ type, props: {}, children: [] }),
  createText: text => ({ text, children: [] }),
  createComment: text => ({ text, children: [] }),
  setText: (node, text) => { node.text = text },
  setElementText: (node, text) => {
    node.text = text
    node.children = []
  },
  parentNode: node => node.parent ?? null,
  nextSibling: (node) => {
    const siblings = node.parent?.children ?? []
    return siblings[siblings.indexOf(node) + 1] ?? null
  },
  insert: (node, parent, anchor = null) => {
    if (node.parent)
      node.parent.children = node.parent.children.filter(child => child !== node)
    node.parent = parent
    const index = anchor ? parent.children.indexOf(anchor) : -1
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
  },
  remove: (node) => {
    if (node.parent)
      node.parent.children = node.parent.children.filter(child => child !== node)
  },
  patchProp: (node, key, _previous, value) => { node.props[key] = value },
})

export async function mountNavigation(component, props) {
  const router = await createNodeRouter()
  const root = { children: [] }
  const currentProps = shallowRef(props)
  const componentRef = ref(null)
  const app = renderer.createApp({
    render: () => h(component, { ...currentProps.value, ref: componentRef }),
  })
  app.use(router)
  app.mount(root)
  await nextTick()
  return {
    root,
    router,
    get componentInstance() { return componentRef.value },
    async updateProps(patch) {
      currentProps.value = { ...currentProps.value, ...patch }
      await nextTick()
    },
    unmount: () => app.unmount(),
  }
}

export function findElements(node, predicate) {
  return [
    ...(node.type && predicate(node) ? [node] : []),
    ...(node.children ?? []).flatMap(child => findElements(child, predicate)),
  ]
}

export async function dispatchElement(target, handlerKey, overrides = {}) {
  const pending = []
  const event = {
    button: 0,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.cancelBubble = true },
    ...overrides,
  }
  for (let current = target; current; current = current.parent) {
    event.currentTarget = { getAttribute: key => current.props?.[key] }
    const handler = current.props?.[handlerKey]
    for (const callback of [handler].flat().filter(Boolean))
      pending.push(callback(event))
    if (event.cancelBubble)
      break
  }
  await Promise.all(pending)
  await nextTick()
  return event
}

export function clickElement(target, overrides = {}) {
  return dispatchElement(target, 'onClick', overrides)
}
