<script setup lang="ts">
import type { CurrencyCode } from '@/utils/financeHelper'
import { Icon } from '@iconify/vue'
import { computed, defineAsyncComponent, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { toast } from 'vue-sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CardX } from '@/components/ui/card-x'
import { Empty } from '@/components/ui/empty'
import { useNodeFormatters } from '@/composables/useNodeFormatters'
import { useAppStore } from '@/stores/app'
import { useNodesStore } from '@/stores/nodes'
import * as financeHelper from '@/utils/financeHelper'
import { copyTextToClipboard, formatDateTime } from '@/utils/helper'
import { getTrafficUsed, getTrafficUsedPercentage, showTrafficProgress } from '@/utils/nodeHelpers'
import { getOSImage, getOSName } from '@/utils/osImageHelper'
import { getFlagSrc, getRegionDisplayName } from '@/utils/regionHelper'
import { getExpireText, getExpireTextClass } from '@/utils/tagHelper'

const LoadChart = defineAsyncComponent(() => import('@/components/LoadChart.vue'))
const PingChart = defineAsyncComponent(() => import('@/components/PingChart.vue'))

const route = useRoute()
const router = useRouter()

const appStore = useAppStore()
const nodesStore = useNodesStore()
const { formatBytes, formatBytesPerSecond, formatUptime } = useNodeFormatters()
const exchangeRates = ref(financeHelper.sharedExchangeRates.value)
const financeBaseCurrency = ref<CurrencyCode>(financeHelper.getStoredFinanceCurrency())

onMounted(async () => {
  window.scrollTo({ top: 0, behavior: 'instant' })
  financeBaseCurrency.value = financeHelper.getStoredFinanceCurrency()

  const { rates } = await financeHelper.getDailyExchangeRates()
  exchangeRates.value = rates
})

const data = computed(() => nodesStore.nodes.find(node => node.uuid === route.params.id))

interface InfoItem {
  label: string
  value: string | undefined
  icon?: string
}

interface MetricCard {
  label: string
  value: string
  unit?: string
  icon: string
  valueClass?: string
  iconClass?: string
  cardBorderHoverClass?: string
}

const EXPIRES_IN_SUFFIX_REGEX = /^(\d+)\s*(天|days?)$/i
const CURRENCY_SUFFIX_REGEX = /^(\S.*\S)\s+([A-Z]{3})$/

function splitMetricValue(value: string): { value: string, unit?: string } {
  const cycleIndex = value.indexOf(' / ')
  if (cycleIndex > -1) {
    return {
      value: value.slice(0, cycleIndex),
      unit: value.slice(cycleIndex),
    }
  }

  const expiresInMatch = value.match(EXPIRES_IN_SUFFIX_REGEX)
  if (expiresInMatch) {
    return {
      value: expiresInMatch[1] ?? value,
      unit: expiresInMatch[2] ?? undefined,
    }
  }

  const currencyMatch = value.match(CURRENCY_SUFFIX_REGEX)
  if (currencyMatch) {
    return {
      value: currencyMatch[1] ?? value,
      unit: currencyMatch[2] ?? undefined,
    }
  }

  return { value }
}

function formatFinanceAmountObject(amountCNY: number, currency: CurrencyCode) {
  const targetRate = exchangeRates.value[currency] || 1
  return financeHelper.formatFinanceAmount(amountCNY * targetRate, currency)
}

const remainingTimeText = computed(() => {
  if (!data.value?.expired_at)
    return '-'

  return getExpireText(data.value.expired_at, appStore.lang)
})

const remainingTimeValueClass = computed(() => {
  if (!data.value?.expired_at)
    return ''

  return getExpireTextClass(data.value.expired_at)
})

const metricCards = computed<MetricCard[]>(() => {
  if (!data.value)
    return []

  const baseRemainingCNY = financeHelper.calculateBaseRemainingValueCNY(data.value, exchangeRates.value)
  const baseItem = formatFinanceAmountObject(baseRemainingCNY, financeBaseCurrency.value)

  const premiumCNY = financeHelper.getNodePremiumCNY(data.value, exchangeRates.value)
  const hasPremium = premiumCNY > 0
  const premiumItem = hasPremium ? formatFinanceAmountObject(premiumCNY, financeBaseCurrency.value) : null

  const isCycleValid = Number(data.value.billing_cycle) > 0
  const monthlyCostCNY = isCycleValid ? financeHelper.calculateMonthlyAverageCostCNY(data.value, exchangeRates.value) : 0
  const monthlyItem = isCycleValid ? formatFinanceAmountObject(monthlyCostCNY, financeBaseCurrency.value) : null

  const remainingTimeSplit = splitMetricValue(remainingTimeText.value)

  const totalRemainingCNY = financeHelper.calculateRemainingValueCNY(data.value, exchangeRates.value)
  const totalItem = formatFinanceAmountObject(totalRemainingCNY, financeBaseCurrency.value)

  const cards: MetricCard[] = [
    {
      label: '剩余价值',
      value: `${baseItem.symbol}${baseItem.value}`,
      unit: baseItem.symbol === '¥' ? undefined : baseItem.currency,
      icon: 'tabler:coins',
      valueClass: 'text-foreground',
      iconClass: 'text-slate-500/25 group-hover:text-slate-500',
      cardBorderHoverClass: 'hover:border-foreground/30',
    },
  ]

  if (hasPremium && premiumItem) {
    cards.push({
      label: '购入溢价',
      value: `${premiumItem.symbol}${premiumItem.value}`,
      unit: premiumItem.symbol === '¥' ? undefined : premiumItem.currency,
      icon: 'tabler:cash-plus',
      valueClass: 'text-foreground',
      iconClass: 'text-slate-500/25 group-hover:text-slate-500',
      cardBorderHoverClass: 'hover:border-foreground/30',
    })
  }

  cards.push(
    {
      label: '月均支出',
      value: monthlyItem ? `${monthlyItem.symbol}${monthlyItem.value}` : (appStore.lang === 'zh-CN' ? '不适用' : 'N/A'),
      unit: monthlyItem && monthlyItem.symbol !== '¥' ? monthlyItem.currency : undefined,
      icon: 'tabler:receipt-2',
      valueClass: 'text-foreground',
      iconClass: 'text-slate-500/25 group-hover:text-slate-500',
      cardBorderHoverClass: 'hover:border-foreground/30',
    },
    {
      label: '剩余时间',
      value: remainingTimeSplit.value,
      unit: remainingTimeSplit.unit,
      icon: 'tabler:calendar-dollar',
      valueClass: remainingTimeValueClass.value,
      iconClass: 'text-slate-500/25 group-hover:text-slate-500',
      cardBorderHoverClass: 'hover:border-foreground/30',
    },
  )

  if (hasPremium) {
    cards.push({
      label: '剩余总价值',
      value: `${totalItem.symbol}${totalItem.value}`,
      unit: totalItem.symbol === '¥' ? undefined : totalItem.currency,
      icon: 'tabler:wallet',
      valueClass: 'text-foreground',
      iconClass: 'text-slate-500/25 group-hover:text-slate-500',
      cardBorderHoverClass: 'hover:border-foreground/30',
    })
  }

  return cards
})

const hardwareInfo = computed<InfoItem[]>(() => {
  const items: InfoItem[] = [
    { label: 'CPU', value: data.value ? `${data.value.cpu_name} (×${data.value.cpu_cores})` : '-', icon: 'icon-park-outline:cpu' },
    { label: '架构', value: data.value?.arch ?? '-', icon: 'icon-park-outline:application-two' },
    { label: '虚拟化', value: data.value?.virtualization ? String(data.value.virtualization).toUpperCase() : '-', icon: 'icon-park-outline:server' },
  ]
  if (data.value?.gpu_name && data.value.gpu_name !== '-' && data.value.gpu_name.trim() !== '' && data.value.gpu_name.trim().toLowerCase() !== 'none') {
    items.push({ label: 'GPU', value: data.value.gpu_name, icon: 'icon-park-outline:video-one' })
  }
  return items
})

const systemInfo = computed<InfoItem[]>(() => [
  { label: '操作系统', value: data.value?.os ?? '-', icon: 'icon-park-outline:computer' },
  { label: '内核版本', value: data.value?.kernel_version ?? '-', icon: 'icon-park-outline:code' },
  { label: '运行时间', value: formatUptime(data.value?.uptime ?? 0, 'minute'), icon: 'icon-park-outline:timer' },
  { label: '最后上报', value: formatDateTime(data.value?.time), icon: 'icon-park-outline:time' },
])

const storageInfo = computed<InfoItem[]>(() => [
  { label: '内存', value: formatBytes(data.value?.mem_total ?? 0), icon: 'icon-park-outline:memory' },
  { label: 'Swap', value: formatBytes(data.value?.swap_total ?? 0), icon: 'icon-park-outline:switch' },
  { label: '硬盘', value: formatBytes(data.value?.disk_total ?? 0), icon: 'icon-park-outline:hard-disk' },
])

const trafficUsed = computed(() => {
  if (!data.value)
    return 0
  return getTrafficUsed(data.value)
})

const hasTrafficLimit = computed(() => data.value ? showTrafficProgress(data.value) : false)

const trafficUsedPercentage = computed(() => data.value ? getTrafficUsedPercentage(data.value) : 0)

const trafficUsageText = computed(() => {
  if (!hasTrafficLimit.value)
    return '无限流量'

  return `${formatBytes(trafficUsed.value)} / ${formatBytes(data.value?.traffic_limit ?? 0)}`
})

const trafficProgressStyle = computed(() => ({
  width: `${trafficUsedPercentage.value}%`,
}))

function copyText(text?: string, label?: string) {
  if (!text || text === '-')
    return
  copyTextToClipboard(text).then((ok) => {
    if (ok) {
      toast.success(`${label || '内容'} 已复制`)
    }
    else {
      toast.error('复制失败')
    }
  })
}
</script>

<template>
  <div class="instance-detail space-y-4">
    <div v-if="!data" class="p-4">
      <CardX
        class="border border-border bg-card transition-all rounded-md"
      >
        <Empty description="节点不存在或已被删除">
          <template #extra>
            <Button @click="router.push('/')">
              返回首页
            </Button>
          </template>
        </Empty>
      </CardX>
    </div>

    <template v-else>
      <div class="px-4 flex gap-4 items-center">
        <Button variant="ghost" size="icon-sm" class="bg-background/50 hover:bg-background" @click="router.push('/')">
          <Icon icon="tabler:arrow-left" :width="16" :height="16" />
        </Button>
        <div class="text-lg font-bold flex gap-2 items-center">
          <img
            :src="getFlagSrc(data.region)" :alt="getRegionDisplayName(data.region)"
            class="size-6"
          >
          <span>{{ data.name }}</span>
        </div>
        <Badge :variant="data.online ? 'default' : 'destructive'" class="text-xs !rounded">
          {{ data.online ? '在线' : '离线' }}
        </Badge>
      </div>

      <div class="px-4 grid gap-3" :class="metricCards.length <= 3 ? 'grid-cols-1 sm:grid-cols-3' : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-5'">
        <CardX
          v-for="(item, index) in metricCards" :key="item.label" hoverable size="small"
          class="group h-full border border-border/80 bg-card transition-all rounded-lg shadow-2xs"
          :class="[item.cardBorderHoverClass || 'hover:border-foreground/30 hover:shadow-xs', metricCards.length === 5 && index === 4 ? 'col-span-2 sm:col-span-2 lg:col-span-1' : '']"
          content-class="h-full !p-3"
        >
          <div class="flex h-full min-h-10 md:min-h-18 flex-col justify-between gap-3">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium tracking-wider text-muted-foreground">{{ item.label }}</span>
              <Icon
                :icon="item.icon" :width="20" :height="20"
                class="transition-colors"
                :class="item.iconClass || 'text-slate-500/25 group-hover:text-slate-500'"
              />
            </div>
            <div class="min-w-0 space-y-1">
              <div
                class="flex min-w-0 items-baseline gap-1 truncate font-semibold leading-none font-mono tabular-nums"
                :class="item.valueClass"
              >
                <span class="truncate text-base sm:text-2xl">{{ item.value }}</span>
                <span v-if="item.unit" class="shrink-0 text-[11px] font-medium text-muted-foreground sm:text-xs">
                  {{ item.unit }}
                </span>
              </div>
            </div>
          </div>
        </CardX>
      </div>

      <div class="px-4 gap-4 grid grid-cols-1 lg:grid-cols-2">
        <CardX
          title="硬件信息" size="small"
          class="group h-full border border-border bg-card transition-all rounded-lg hover:border-foreground/35 hover:shadow-xs shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
        >
          <div class="gap-3 grid" :class="hardwareInfo.length <= 3 ? 'grid-cols-2' : 'grid-cols-3'">
            <div
              v-for="(item, index) in hardwareInfo" :key="item.label"
              class="group/item min-w-0 flex flex-col justify-between gap-1 rounded-md bg-muted/40 p-2.5 border border-border/40 hover:bg-muted/60 transition-colors"
              :class="index === 0 ? (hardwareInfo.length <= 3 ? 'col-span-2' : 'col-span-3') : 'col-span-1'"
            >
              <div class="flex items-center justify-between text-muted-foreground">
                <div class="flex gap-1 items-center">
                  <Icon v-if="item.icon" :icon="item.icon" :width="14" :height="14" />
                  <span class="text-xs sm:text-sm">{{ item.label }}</span>
                </div>
                <button
                  v-if="item.value && item.value !== '-'"
                  type="button"
                  class="opacity-0 group-hover/item:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:text-foreground transition-opacity p-1.5 -m-1 rounded cursor-pointer"
                  title="复制"
                  @click.stop="copyText(item.value, item.label)"
                >
                  <Icon icon="tabler:copy" :width="13" :height="13" />
                </button>
              </div>
              <span class="text-xs sm:text-sm break-all font-mono tabular-nums text-foreground/90 font-medium">{{ item.value }}</span>
            </div>
          </div>
        </CardX>

        <CardX
          title="系统信息" size="small"
          class="group h-full border border-border bg-card transition-all rounded-lg hover:border-foreground/35 hover:shadow-xs shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
        >
          <div class="gap-3 grid grid-cols-1 sm:grid-cols-2">
            <div
              v-for="item in systemInfo" :key="item.label"
              class="group/item min-w-0 flex flex-col justify-between gap-1 rounded-md bg-muted/40 p-2.5 border border-border/40 hover:bg-muted/60 transition-colors"
            >
              <div class="flex items-center justify-between text-muted-foreground">
                <div class="flex gap-1 items-center">
                  <Icon v-if="item.icon" :icon="item.icon" :width="14" :height="14" />
                  <span class="text-xs sm:text-sm">{{ item.label }}</span>
                </div>
                <button
                  v-if="item.value && item.value !== '-'"
                  type="button"
                  class="opacity-0 group-hover/item:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:text-foreground transition-opacity p-1.5 -m-1 rounded cursor-pointer"
                  title="复制"
                  @click.stop="copyText(item.value, item.label)"
                >
                  <Icon icon="tabler:copy" :width="13" :height="13" />
                </button>
              </div>
              <div class="flex min-w-0 gap-2 items-center">
                <img
                  v-if="item.label === '操作系统'" :src="getOSImage(data.os)" :alt="getOSName(data.os)"
                  class="size-5 shrink-0"
                >
                <span class="text-xs sm:text-sm break-all font-mono tabular-nums text-foreground/90 font-medium">
                  {{ item.value }}
                </span>
              </div>
            </div>
          </div>
        </CardX>

        <CardX
          title="资源信息" size="small"
          class="group h-full border border-border bg-card transition-all rounded-lg hover:border-foreground/35 hover:shadow-xs shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
        >
          <div class="gap-3 grid grid-cols-3">
            <div
              v-for="item in storageInfo" :key="item.label"
              class="group/item min-w-0 flex flex-col justify-between gap-1 rounded-md bg-muted/40 p-2.5 border border-border/40 hover:bg-muted/60 transition-colors"
            >
              <div class="flex items-center justify-between text-muted-foreground">
                <div class="flex gap-1 items-center">
                  <Icon v-if="item.icon" :icon="item.icon" :width="14" :height="14" />
                  <span class="text-xs sm:text-sm">{{ item.label }}</span>
                </div>
                <button
                  v-if="item.value && item.value !== '-'"
                  type="button"
                  class="opacity-0 group-hover/item:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 hover:text-foreground transition-opacity p-1.5 -m-1 rounded cursor-pointer"
                  title="复制"
                  @click.stop="copyText(item.value, item.label)"
                >
                  <Icon icon="tabler:copy" :width="13" :height="13" />
                </button>
              </div>
              <span class="text-xs sm:text-sm break-all font-mono tabular-nums text-foreground/90 font-medium">{{ item.value }}</span>
            </div>
          </div>
        </CardX>

        <CardX
          title="网络信息" size="small"
          class="group h-full border border-border bg-card transition-all rounded-lg hover:border-foreground/35 hover:shadow-xs shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
          content-class="pt-0"
        >
          <div class="gap-3 grid grid-cols-2">
            <div class="relative min-w-0 overflow-hidden rounded-md bg-muted/40 p-2.5 border border-border/40">
              <div
                v-if="hasTrafficLimit"
                class="absolute inset-y-0 left-0 rounded-md bg-primary/10 pointer-events-none transition-[width] duration-300 ease-out"
                :style="trafficProgressStyle"
              />
              <div class="relative flex flex-col gap-1.5">
                <div class="flex gap-1 items-center text-muted-foreground">
                  <Icon icon="icon-park-outline:transfer-data" :width="14" :height="14" />
                  <span class="text-xs sm:text-sm">总流量</span>
                  <div class="flex-1" />
                  <div class="flex items-center gap-2 text-[11px] font-mono tabular-nums text-muted-foreground">
                    <span class="flex items-center gap-0.5" :title="`上行 ${formatBytes(data?.net_total_up ?? 0)}`">
                      <Icon icon="tabler:chevron-up" width="11" height="11" class="text-emerald-500" />
                      <span class="hidden sm:inline text-[10px] text-muted-foreground/80">上行</span>{{ formatBytes(data?.net_total_up ?? 0) }}
                    </span>
                    <span class="flex items-center gap-0.5" :title="`下行 ${formatBytes(data?.net_total_down ?? 0)}`">
                      <Icon icon="tabler:chevron-down" width="11" height="11" class="text-sky-500" />
                      <span class="hidden sm:inline text-[10px] text-muted-foreground/80">下行</span>{{ formatBytes(data?.net_total_down ?? 0) }}
                    </span>
                  </div>
                </div>
                <span class="text-xs sm:text-sm break-all font-mono tabular-nums" :title="`已用 / 总量：${trafficUsageText}`">
                  <span class="text-[10px] text-muted-foreground/80">已用</span> {{ trafficUsageText }}
                </span>
              </div>
            </div>
            <div class="min-w-0 flex flex-col gap-1 rounded-md bg-muted/40 p-2.5 border border-border/40">
              <div class="flex gap-1 items-center text-muted-foreground">
                <Icon icon="icon-park-outline:dashboard-one" :width="14" :height="14" />
                <span class="text-xs sm:text-sm">网络速率</span>
              </div>
              <span class="text-xs sm:text-sm break-all flex flex-row flex-wrap items-center gap-x-2 gap-y-0.5 font-mono tabular-nums">
                <span class="inline-flex items-center gap-1">
                  <Icon icon="tabler:chevron-up" width="12" height="12" class="text-emerald-500" />
                  <span class="text-[10px] text-muted-foreground/80">上行</span>
                  {{ formatBytesPerSecond(data?.net_out ?? 0) }}
                </span>
                <span class="inline-flex items-center gap-1">
                  <Icon icon="tabler:chevron-down" width="12" height="12" class="text-sky-500" />
                  <span class="text-[10px] text-muted-foreground/80">下行</span>
                  {{ formatBytesPerSecond(data?.net_in ?? 0) }}
                </span>
              </span>
            </div>
          </div>
        </CardX>
      </div>

      <LoadChart :uuid="data.uuid" class="px-4" />
      <PingChart :uuid="data.uuid" class="px-4" />
    </template>
  </div>
</template>
