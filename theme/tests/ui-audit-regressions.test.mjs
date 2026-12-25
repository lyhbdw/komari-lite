/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'

const root = resolve(dirname(new URL(import.meta.url).pathname), '..')
const read = path => readFile(resolve(root, path), 'utf8')

test('visitor card stays fixed at the bottom as the operator requested', async () => {
  const source = await read('src/components/VisitorInfoCard.vue')
  assert.ok(source.includes('class="pointer-events-none fixed inset-x-0 bottom-2.5 z-30 flex justify-center px-2"'))
})

test('footer reserves overlay padding and back-to-top floats at every width', async () => {
  const footer = await read('src/components/Footer.vue')
  assert.match(footer, /'pb-32 md:pb-20 md:mt-0': appStore\.visitorInfoCardEnabled/)

  const backTop = await read('src/components/ui/back-top/BackTop.vue')
  assert.ok(backTop.includes('class="fixed bottom-8 right-8 z-[9999] size-10'))
})

test('list header uses sortable buttons with columnheader semantics and aria-sort', async () => {
  const source = await read('src/components/NodeList.vue')
  assert.ok(source.includes("'columnheader'"))
  assert.match(source, /:aria-sort=/)
  assert.match(source, /:aria-label="`按\$\{col\.label\}排序`"/)
  assert.match(source, /minmax\(180px, 1fr\)/)
  assert.equal(source.includes('minmax(220px, 1fr)'), false)
})

test('progress track keeps a visible boundary in dark mode', async () => {
  const source = await read('src/components/ui/progress-thin/ProgressThin.vue')
  assert.match(source, /ring-inset ring-border\/60/)
})

test('instance detail omits duplicate ISO currency and uses normalized labels', async () => {
  const source = await read('src/views/InstanceDetail.vue')
  assert.equal(source.includes('${monthlyItem.currency} / 月'), false)
  assert.match(source, /unit: baseItem\.symbol === '¥' \? undefined : baseItem\.currency/)
  assert.match(source, /label: 'Swap'/)
  assert.equal(source.includes("label: '内存交换'"), false)
  assert.match(source, /title="资源信息"/)
  assert.ok(source.includes('(×'))
  assert.ok(source.includes("toLowerCase() !== 'none'"))
})

test('empty load and ping states name the active range and offer a refresh action', async () => {
  const load = await read('src/components/LoadChart.vue')
  assert.match(load, /暂无负载数据（\$\{selectedView\}）/)
  assert.match(load, /@click="fetchData\(\)"/)

  const ping = await read('src/components/PingChart.vue')
  assert.match(ping, /暂无延迟数据（\$\{selectedView\}）/)
  assert.match(ping, /@click="fetchRecords\(\)"/)
  assert.match(ping, /竖虚线表示该线路出现丢包的时间点/)
  assert.match(ping, /scale: true/)
})

test('follow-up: ping legend checkboxes, labelled availability pills, explicit up/down and day spacing', async () => {
  const ping = await read('src/components/PingChart.vue')
  assert.ok(ping.includes('aria-pressed'))
  assert.ok(ping.includes('tabler:check'))
  assert.ok(ping.includes('opacity-60'))

  const globe = await read('src/components/NodeEarthGlobe.vue')
  const maps = await read('src/components/NodeEarthMaps.vue')
  for (const source of [globe, maps]) {
    assert.ok(source.includes('在线 {{ onlineServers }}'))
    assert.ok(source.includes('离线 {{ offlineServers }}'))
  }
  assert.ok(globe.includes('共 ${totalServers} 台节点'))

  const detail = await read('src/views/InstanceDetail.vue')
  assert.ok(detail.includes('<span class="text-[10px] text-muted-foreground/80">上行</span>'))
  assert.ok(detail.includes('<span class="text-[10px] text-muted-foreground/80">下行</span>'))
  assert.ok(detail.includes('已用'))

  const card = await read('src/components/NodeCard.vue')
  assert.ok(card.includes("isZh ? `${billingCycle} 天` : `${billingCycle}d`"))
  assert.ok(card.includes("isZh ? `${days} 天` : `${days}d`"))
})
