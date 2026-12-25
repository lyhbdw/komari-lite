<script setup lang="ts">
import type { PublicPingTaskOrderItem } from '@/utils/pingTaskOrder'
import { Icon } from '@iconify/vue'
import dayjs from 'dayjs'
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import VChart from 'vue-echarts'
import { Button } from '@/components/ui/button'
import { DataTooltip } from '@/components/ui/data-tooltip'
import { Empty } from '@/components/ui/empty'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useBackgroundSurface } from '@/composables/useBackgroundSurface'
import { useAppStore } from '@/stores/app'
import { buildRetentionOptions } from '@/utils/chartRetention'
import { formatChartTimeForTooltip as formatTimeForTooltip, getChartThemeColors } from '@/utils/echarts'
import {

  sortTasksByPublicOrder,
} from '@/utils/pingTaskOrder'
import { cutPeakValues, interpolateNullsLinear } from '@/utils/recordHelper'
import { getSharedRpc, RpcError } from '@/utils/rpc'
import { telemetryEpoch } from '@/utils/telemetryScope'

const props = defineProps<{
  uuid: string
}>()

const appStore = useAppStore()
const { pickSurfaceClass } = useBackgroundSurface()
const isDark = computed(() => appStore.isDark)
// 使用共享的 RPC 实例，避免重复创建连接
const rpc = getSharedRpc()

// 图表主题相关颜色
const chartThemeColors = computed(() => getChartThemeColors(isDark.value))

// 优化后的图表配色方案（多任务时使用）
const chartColors = [
  '#FF6B6B', // 珊瑚红
  '#4ECDC4', // 青绿色
  '#A78BFA', // 紫罗兰
  '#60A5FA', // 天蓝色
  '#FFB347', // 琥珀黄
  '#F472B6', // 粉红色
  '#34D399', // 翠绿色
  '#FB923C', // 橙色
]

// 从 publicSettings 获取记录保留时间
const maxPingRecordPreserveTime = computed(() => appStore.publicSettings?.ping_record_preserve_time || 168)

// 视图选项（与 LoadChart 对齐，12 小时仅网络图有；60/90 天仅在实际保留时间足够时显示）
const presetViews = [
  { label: '1 小时', hours: 1 },
  { label: '6 小时', hours: 6 },
  { label: '12 小时', hours: 12 },
  { label: '1 天', hours: 24 },
  { label: '7 天', hours: 168 },
  { label: '30 天', hours: 720 },
  { label: '60 天', hours: 1440 },
  { label: '90 天', hours: 2160 },
]

// 可用视图列表
const availableViews = computed(() => buildRetentionOptions(presetViews, maxPingRecordPreserveTime.value))

// 当前选中的视图
const selectedView = ref<string>('')
const selectedHours = computed(() => {
  const view = availableViews.value.find(v => v.label === selectedView.value)
  return view?.hours || 1
})

// 初始化默认视图
watch(availableViews, (views) => {
  const firstView = views[0]
  if (firstView && !selectedView.value) {
    selectedView.value = firstView.label
  }
}, { immediate: true })

// ==================== 类型定义 ====================

interface PingRecord {
  client: string
  task_id: number
  time: string
  value: number
}

interface TaskInfo {
  id: number
  name: string
  interval: number
  loss: number
  p99?: number
  p50?: number
  p99_p50_ratio?: number
  min?: number
  max?: number
  avg?: number
  latest?: number
  total?: number
  type?: string
}

interface MetricPoint {
  time: string
  value: number | null
  tags?: Record<string, string>
  tag?: Record<string, string>
}

interface MetricSeries {
  metric_key: 'ping.latency_ms' | 'ping.loss'
  tags?: Record<string, string>
  tag?: Record<string, string>
  points: MetricPoint[]
}

interface MetricQueryResponse {
  series: MetricSeries[]
}

interface PingMetricTaskStats {
  task_id: string
  name?: string
  type?: string
  interval?: number
  loss: number
  min?: number
  max?: number
  avg?: number
  latest?: number
  total: number
  p50?: number
  p99?: number
  p99_p50_ratio?: number
}

interface PingMetricStatsResponse {
  stats: PingMetricTaskStats[]
}

interface PingRecordsResponse {
  records: PingRecord[]
  tasks?: TaskInfo[]
}

interface LossRecord {
  task_id: number
  time: string
  loss: number
}

interface PingChartData {
  records: PingRecord[]
  tasks: TaskInfo[]
  lossRecords?: LossRecord[]
}

// 数据状态
const remoteData = shallowRef<PingRecord[]>([])
const lossRecordsData = shallowRef<LossRecord[]>([])
const tasks = shallowRef<TaskInfo[]>([])
const loading = ref(false)
const error = ref<string | null>(null)
let fetchRequestId = 0
let metricRpcSupported: boolean | null = null
let requestController: AbortController | null = null
let active = true

// 任务选择
const selectedTaskIds = ref<number[]>([])
watch(telemetryEpoch, () => {
  fetchRequestId++
  requestController?.abort()
  requestController = null
  remoteData.value.length = 0
  lossRecordsData.value.length = 0
  tasks.value.length = 0
  selectedTaskIds.value.length = 0
  remoteData.value = []
  lossRecordsData.value = []
  tasks.value = []
  selectedTaskIds.value = []
  metricRpcSupported = null
  loading.value = false
  error.value = null
}, { flush: 'sync' })
const cutPeak = ref(false)
const showDelay = ref(true)
const showLoss = ref(true)
const chartMargin = { top: 30, right: 24, bottom: 52, left: 56 }

const mergeToleranceMs = computed(() => {
  const taskIntervals = tasks.value
    .map(t => t.interval)
    .filter((v): v is number => typeof v === 'number' && v > 0)

  const fallbackIntervalSec = taskIntervals.length ? Math.min(...taskIntervals) : 60
  return Math.min(
    6000,
    Math.max(800, Math.floor(fallbackIntervalSec * 1000 * 0.25)),
  )
})

// ==================== 数据获取 ====================

function isMethodNotFoundError(err: unknown): boolean {
  return err instanceof RpcError && err.code === -32601
}

function getMetricTaskId(series: MetricSeries, point: MetricPoint): number | null {
  const taskId = Number(
    point.tags?.task_id
    ?? series.tags?.task_id
    ?? point.tag?.task_id
    ?? series.tag?.task_id,
  )

  return Number.isInteger(taskId) ? taskId : null
}

// 与官方 komari-web HISTORY_MAX_POINTS 对齐；过小会导致长范围间隔过大、曲线断点过多
const HISTORY_MAX_POINTS = 700

/**
 * 将 metrics 延迟点转为图表记录。
 * 官方在 fill_empty=true 时会把丢包采样（latency=-1）转成 null；
 * 这里统一用 value=-1 表示断点/丢包，供合并与丢包标记复用。
 * 不要把 ping.loss 的聚合平均值（0~1）当成整点丢包写入延迟序列，
 * 否则 7 天等长范围会出现大量伪断点，曲线断断续续。
 */
function pushLatencyMetricPoint(
  records: PingRecord[],
  uuid: string,
  taskId: number,
  point: MetricPoint,
) {
  if (point.value === null || point.value < 0) {
    records.push({
      client: uuid,
      task_id: taskId,
      time: point.time,
      value: -1,
    })
    return
  }

  records.push({
    client: uuid,
    task_id: taskId,
    time: point.time,
    value: point.value,
  })
}

async function fetchMetricRecords(uuid: string, hours: number, signal: AbortSignal): Promise<PingChartData> {
  const [metricResult, statsResult, publicTasks] = await Promise.all([
    rpc.getClient().call<MetricQueryResponse>('public:queryMetrics', {
      metric_keys: ['ping.latency_ms', 'ping.loss'],
      entity_id: uuid,
      hours,
      max_points: HISTORY_MAX_POINTS,
      aggregation: 'avg',
      fill_empty: true,
    }, signal),
    rpc.getClient().call<PingMetricStatsResponse>('public:getPingMetricStats', {
      entity_id: uuid,
      uuid,
      hours,
      max_points: HISTORY_MAX_POINTS,
    }, signal),
    rpc.getClient().call<PublicPingTaskOrderItem[]>('public:getPublicPingTasks', undefined, signal).catch(() => []),
  ])

  const records: PingRecord[] = []
  for (const series of metricResult?.series ?? []) {
    if (series.metric_key !== 'ping.latency_ms')
      continue

    for (const point of series.points ?? []) {
      const taskId = getMetricTaskId(series, point)
      if (taskId === null)
        continue

      pushLatencyMetricPoint(records, uuid, taskId, point)
    }
  }

  const lossRecords: LossRecord[] = []
  for (const series of metricResult?.series ?? []) {
    if (series.metric_key !== 'ping.loss')
      continue

    for (const point of series.points ?? []) {
      const taskId = getMetricTaskId(series, point)
      if (taskId !== null && point.value !== null && point.value > 0) {
        lossRecords.push({
          task_id: taskId,
          time: point.time,
          loss: point.value,
        })
      }
    }
  }

  const publicTaskList = Array.isArray(publicTasks) ? publicTasks : []
  const publicTaskNameMap = new Map(
    publicTaskList.map(task => [task.id, task.name?.trim() || ''] as const),
  )

  const metricTasks = (statsResult?.stats ?? []).map((task) => {
    const id = Number(task.task_id)
    const publicName = publicTaskNameMap.get(id)
    return {
      id,
      name: publicName || task.name || `Ping ${task.task_id}`,
      interval: task.interval ?? 60,
      loss: task.loss,
      p99: task.p99,
      p50: task.p50,
      p99_p50_ratio: task.p99_p50_ratio,
      min: task.min,
      max: task.max,
      avg: task.avg,
      latest: task.latest,
      total: task.total,
      type: task.type,
    }
  }).filter(task => Number.isInteger(task.id))

  return {
    records,
    tasks: sortTasksByPublicOrder(metricTasks, publicTaskList),
    lossRecords,
  }
}

async function fetchLegacyRecords(uuid: string, hours: number, signal: AbortSignal): Promise<PingChartData> {
  const [result, publicTasks] = await Promise.all([
    rpc.getClient().call<PingRecordsResponse>('common:getRecords', {
      type: 'ping',
      uuid,
      hours,
    }, signal),
    rpc.getClient().call<PublicPingTaskOrderItem[]>('public:getPublicPingTasks', undefined, signal).catch(() => []),
  ])

  const publicTaskList = Array.isArray(publicTasks) ? publicTasks : []
  const legacyTasks = result?.tasks ?? []

  return {
    records: result?.records ?? [],
    tasks: sortTasksByPublicOrder(legacyTasks, publicTaskList),
  }
}

async function fetchRecords() {
  if (!props.uuid || !active)
    return

  requestController?.abort()
  requestController = new AbortController()
  const signal = requestController.signal
  const requestId = ++fetchRequestId
  const uuid = props.uuid
  const hours = selectedHours.value

  loading.value = true
  error.value = null

  try {
    let result: PingChartData
    if (metricRpcSupported === false) {
      result = await fetchLegacyRecords(uuid, hours, signal)
    }
    else {
      try {
        result = await fetchMetricRecords(uuid, hours, signal)
        if (!active || signal.aborted || requestId !== fetchRequestId)
          return

        metricRpcSupported = true
      }
      catch (err) {
        if (!active || signal.aborted || requestId !== fetchRequestId)
          return

        if (!isMethodNotFoundError(err))
          throw err

        metricRpcSupported = false
        result = await fetchLegacyRecords(uuid, hours, signal)
      }
    }

    if (!active || signal.aborted || requestId !== fetchRequestId)
      return

    const records = result.records
    records.sort((a, b) => dayjs(a.time).valueOf() - dayjs(b.time).valueOf())

    remoteData.value = records
    lossRecordsData.value = result.lossRecords ?? []
    tasks.value = result.tasks

    if (tasks.value.length > 0 && selectedTaskIds.value.length === 0) {
      selectedTaskIds.value = tasks.value.map(t => t.id)
    }
  }
  catch (err) {
    if (!active || signal.aborted || requestId !== fetchRequestId)
      return

    error.value = err instanceof Error ? err.message : '获取数据失败'
    remoteData.value = []
    lossRecordsData.value = []
    tasks.value = []
  }
  finally {
    if (active && !signal.aborted && requestId === fetchRequestId) {
      loading.value = false
    }
  }
}

// ==================== 数据处理 ====================

const mergedData = computed(() => {
  const data = remoteData.value
  if (!data.length)
    return []

  const toleranceMs = mergeToleranceMs.value

  const grouped: Map<number, Record<string, unknown>> = new Map()
  const anchors: number[] = []

  for (const rec of data) {
    const ts = dayjs(rec.time).valueOf()
    let anchor: number | null = null

    for (const a of anchors) {
      if (Math.abs(a - ts) <= toleranceMs) {
        anchor = a
        break
      }
    }

    const useTs = anchor ?? ts
    if (!grouped.has(useTs)) {
      grouped.set(useTs, { time: dayjs(useTs).toISOString() })
      if (anchor === null) {
        anchors.push(useTs)
      }
    }

    const group = grouped.get(useTs)!
    group[rec.task_id] = rec.value < 0 ? null : rec.value
  }

  const merged = Array.from(grouped.values()).sort(
    (a, b) => dayjs(a.time as string).valueOf() - dayjs(b.time as string).valueOf(),
  )

  const hours = selectedHours.value
  const lastItem = merged.at(-1)
  const lastTs = lastItem ? dayjs(lastItem.time as string).valueOf() : dayjs().valueOf()
  const fromTs = lastTs - hours * 3600_000

  let startIdx = 0
  for (let i = 0; i < merged.length; i++) {
    const item = merged[i]
    if (!item)
      continue
    const ts = dayjs(item.time as string).valueOf()
    if (ts >= fromTs) {
      startIdx = Math.max(0, i - 1)
      break
    }
  }

  return merged.slice(startIdx)
})

const chartData = computed(() => {
  let data = mergedData.value
  const selectedKeys = selectedTaskIds.value.map(String)

  if (selectedKeys.length === 0)
    return []

  if (cutPeak.value) {
    data = cutPeakValues(data, selectedKeys)
  }

  if (selectedKeys.length > 0 && data.length > 0) {
    // 长范围降采样后桶间隔会变大，按查询跨度放宽插值上限，避免 7 天+ 曲线被硬截断
    const bucketMs = Math.ceil((selectedHours.value * 3600_000) / HISTORY_MAX_POINTS)
    data = interpolateNullsLinear(data, selectedKeys, {
      maxGapMultiplier: 6,
      minCapMs: 2 * 60_000,
      maxCapMs: Math.max(30 * 60_000, bucketMs * 6),
    })
  }

  return data
})

// ==================== 工具函数 ====================

function formatTime(time: string, showDate: boolean): string {
  const date = dayjs(time)
  if (showDate) {
    return date.format('M/D HH:mm')
  }
  return date.format('HH:mm')
}

const showDateInAxis = computed(() => selectedHours.value >= 24)

// ==================== 任务选择 ====================

// 获取任务颜色（根据任务在完整列表中的索引）
function getTaskColor(taskId: number): string {
  const taskIndex = tasks.value.findIndex(t => t.id === taskId)
  const safeIndex = Math.max(0, taskIndex % chartColors.length)
  return chartColors[safeIndex]!
}

// 最新值统计（从服务端 tasks 获取，保持颜色顺序）
const latestValues = computed(() => {
  if (!tasks.value.length)
    return []

  const latestMap = new Map<number, number | null>()
  for (const task of tasks.value) {
    for (let i = remoteData.value.length - 1; i >= 0; i--) {
      const rec = remoteData.value[i]
      if (rec && rec.task_id === task.id && rec.value >= 0) {
        latestMap.set(task.id, rec.value)
        break
      }
    }
  }

  return tasks.value.map((task, idx) => {
    const safeIdx = Math.max(0, idx % chartColors.length)
    return {
      ...task,
      latestValue: latestMap.get(task.id) ?? null,
      color: chartColors[safeIdx]!,
    }
  })
})

const selectedTasks = computed(() => {
  return tasks.value.filter(t => selectedTaskIds.value.includes(t.id))
})

const packetLossMarkers = computed(() => {
  const data = mergedData.value
  const markers = new Map<number, number[]>()

  if (!data.length || !selectedTasks.value.length)
    return markers

  // 长范围 fill_empty 可能产生大量空桶，限制标记数量避免 markLine 过密拖垮渲染
  const MAX_LOSS_MARKERS_PER_TASK = 200
  const chartTimes = data.map(item => dayjs(item.time as string).valueOf())
  const toleranceMs = mergeToleranceMs.value

  for (const task of selectedTasks.value) {
    const points = new Set<number>()
    // 来源 1：短周期原始探测点中延迟为 null / < 0
    const taskLatencyLossRecords = remoteData.value.filter(rec => rec.task_id === task.id && rec.value < 0)
    for (const record of taskLatencyLossRecords) {
      if (points.size >= MAX_LOSS_MARKERS_PER_TASK)
        break

      const lossTs = dayjs(record.time).valueOf()
      let matchedIndex = -1

      for (let i = 0; i < chartTimes.length; i++) {
        const chartTs = chartTimes[i]
        if (chartTs === undefined)
          continue

        if (Math.abs(chartTs - lossTs) <= toleranceMs) {
          matchedIndex = i
          break
        }
      }

      if (matchedIndex >= 0) {
        points.add(matchedIndex)
      }
    }

    // 来源 2：长周期聚合分桶的 ping.loss 时序数据
    const taskLossRecords = lossRecordsData.value.filter(rec => rec.task_id === task.id && rec.loss > 0)
    for (const record of taskLossRecords) {
      if (points.size >= MAX_LOSS_MARKERS_PER_TASK)
        break

      const lossTs = dayjs(record.time).valueOf()
      let matchedIndex = -1

      for (let i = 0; i < chartTimes.length; i++) {
        const chartTs = chartTimes[i]
        if (chartTs === undefined)
          continue

        if (Math.abs(chartTs - lossTs) <= toleranceMs) {
          matchedIndex = i
          break
        }
      }

      if (matchedIndex >= 0) {
        points.add(matchedIndex)
      }
    }

    markers.set(task.id, Array.from(points).sort((a, b) => a - b))
  }

  return markers
})

// 切换任务选中状态
function toggleTask(taskId: number) {
  if (selectedTaskIds.value.includes(taskId)) {
    selectedTaskIds.value = selectedTaskIds.value.filter(id => id !== taskId)
  }
  else {
    selectedTaskIds.value = [...selectedTaskIds.value, taskId]
  }
}

function showAllTasks() {
  selectedTaskIds.value = tasks.value.map(t => t.id)
}

function hideAllTasks() {
  selectedTaskIds.value = []
}

// ==================== 图表配置 ====================

// 通用 Tooltip 配置
const baseTooltipConfig = computed(() => ({
  trigger: 'axis' as const,
  confine: false,
  backgroundColor: chartThemeColors.value.tooltipBg,
  borderColor: 'transparent',
  borderWidth: 0,
  borderRadius: 6,
  textStyle: {
    color: chartThemeColors.value.text,
    fontFamily: chartThemeColors.value.fontFamily,
    fontSize: 12,
    lineHeight: 20,
  },
  extraCssText: `backdrop-filter: blur(5px);z-index:9;box-shadow:0 0 0 1px ${chartThemeColors.value.tooltipShadow}, 0 0 16px ${chartThemeColors.value.tooltipShadow}`,
  axisPointer: {
    type: 'cross' as const,
    crossStyle: {
      color: chartThemeColors.value.textTertiary,
    },
    lineStyle: {
      color: chartThemeColors.value.crosshairColor,
      width: 1,
      type: 'dashed' as const,
    },
    shadowStyle: {
      color: chartThemeColors.value.crosshairColor,
    },
  },
}))

const pingChartOption = computed(() => {
  const taskList = selectedTasks.value
  const data = chartData.value
  const hours = selectedHours.value

  // 构建 series，确保颜色与卡片一致
  const series = taskList.map((task) => {
    const color = getTaskColor(task.id)
    const lossMarkerIndexes = packetLossMarkers.value.get(task.id) || []
    return {
      name: task.name,
      type: 'line' as const,
      data: data.map(d => d[task.id] as number | null ?? null),
      smooth: showDelay.value ? (cutPeak.value ? 0.6 : 0.1) : 0,
      showSymbol: false,
      connectNulls: false,
      lineStyle: { width: showDelay.value ? 1.5 : 0, color, cap: 'round' as const },
      itemStyle: { color, opacity: showDelay.value ? 1 : 0 },
      markLine: showLoss.value && lossMarkerIndexes.length
        ? {
            silent: true,
            symbol: ['none', 'none'],
            animation: false,
            label: { show: false },
            lineStyle: {
              color,
              width: 1,
              type: 'dashed' as const,
              opacity: 0.5,
            },
            data: lossMarkerIndexes.map(index => ({
              xAxis: index,
            })),
          }
        : undefined,
    }
  })

  // 颜色映射表（用于 Tooltip）
  const colorMap = new Map<number, string>()
  tasks.value.forEach((task, idx) => {
    const safeIdx = Math.max(0, idx % chartColors.length)
    colorMap.set(task.id, chartColors[safeIdx]!)
  })

  return {
    animation: false,
    // 全局颜色设置（用于图例等）
    color: tasks.value.map((_, idx) => {
      const safeIdx = Math.max(0, idx % chartColors.length)
      return chartColors[safeIdx]!
    }),
    tooltip: {
      ...baseTooltipConfig.value,
      formatter: (params: unknown) => {
        const p = params as Array<{ seriesName: string, value: number | null, dataIndex: number }>
        if (!p.length)
          return ''
        const firstParam = p[0]
        if (!firstParam)
          return ''
        const rowData = data[firstParam.dataIndex]
        if (!rowData)
          return ''

        const time = rowData.time as string
        const timeStr = formatTimeForTooltip(time, hours)
        let html = `<div style="font-weight:600;margin-bottom:6px;color:${chartThemeColors.value.textSecondary}">${timeStr}</div>`
        html += '<div style="display:flex;flex-direction:column;gap:4px">'

        // 按延迟值排序显示
        const sortedParams = [...p].sort((a, b) => (a.value ?? 0) - (b.value ?? 0))

        for (const item of sortedParams) {
          if (item.value !== null && item.value !== undefined) {
            // 通过任务名找到对应的任务ID，再获取颜色
            const task = tasks.value.find(t => t.name === item.seriesName)
            const color = task ? colorMap.get(task.id) || chartColors[0] : chartColors[0]
            const colorDot = `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${color};margin-right:8px;flex-shrink:0"></span>`
            html += `<div style="display:flex;align-items:center">${colorDot}<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${item.seriesName}</span><span style="margin-left:auto;font-weight:600;margin-left:16px;font-variant-numeric:tabular-nums">${Math.round(item.value)} ms</span></div>`
          }
        }
        html += '</div>'
        return html
      },
    },
    legend: {
      type: 'scroll',
      bottom: 0,
      itemWidth: 12,
      itemHeight: 12,
      itemGap: 16,
      icon: 'roundRect',
      textStyle: { fontSize: 11, color: chartThemeColors.value.textSecondary, fontFamily: chartThemeColors.value.fontFamily },
      data: taskList.map(t => t.name),
    },
    textStyle: {
      fontFamily: chartThemeColors.value.fontFamily,
    },
    grid: chartMargin,
    xAxis: {
      type: 'category',
      data: data.map(d => formatTime(d.time as string, showDateInAxis.value)),
      axisLabel: {
        fontSize: 11,
        color: chartThemeColors.value.textSecondary,
        margin: 12,
      },
      axisLine: {
        show: true,
        lineStyle: { color: chartThemeColors.value.borderColor, width: 1 },
      },
      axisTick: { show: false },
      boundaryGap: false,
    },
    yAxis: {
      type: 'value',
      name: '延迟 (ms)',
      scale: true,
      nameTextStyle: { color: chartThemeColors.value.textSecondary },
      axisLabel: { fontSize: 11, color: chartThemeColors.value.textSecondary, formatter: '{value}' },
      axisLine: { show: false },
      axisTick: { show: false },
      axisPointer: {
        lineStyle: { opacity: 0 },
        crossStyle: { opacity: 0 },
        label: { show: false },
      },
      splitLine: {
        lineStyle: {
          color: chartThemeColors.value.splitLineColor,
          type: 'dashed' as const,
        },
      },
    },
    series,
  }
})

// ==================== 生命周期 ====================

function cancelRequests() {
  active = false
  fetchRequestId++
  requestController?.abort()
}
onUnmounted(cancelRequests)
onDeactivated(cancelRequests)
onActivated(() => {
  if (!active) {
    active = true
    void fetchRecords()
  }
})

watch(selectedView, () => {
  selectedTaskIds.value = []
  fetchRecords()
})

watch(() => props.uuid, () => {
  remoteData.value = []
  lossRecordsData.value = []
  tasks.value = []
  selectedTaskIds.value = []
  fetchRecords()
})

onMounted(() => {
  const firstView = availableViews.value[0]
  if (firstView && !selectedView.value) {
    selectedView.value = firstView.label
  }
  fetchRecords()
})
</script>

<template>
  <div class="flex flex-col gap-4">
    <!-- 模块标题与时间选择器 -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2">
        <Icon icon="tabler:network" :width="18" :height="18" class="text-muted-foreground" />
        <span class="text-base font-bold">三网质量与延迟监控</span>
      </div>
      <div class="flex flex-wrap items-center gap-3 min-w-0">
        <Tabs v-model="selectedView" class="flex min-w-0 flex-1 items-center">
          <div class="min-w-0 flex-1 overflow-x-auto pointer-events-auto">
            <TabsList class="w-max h-9 p-0.5 bg-muted/80 dark:bg-muted/60 border border-border/60 rounded-md">
              <TabsTrigger
                v-for="view in availableViews" :key="view.label" :value="view.label"
                class="h-8 px-3 text-xs rounded-[5px] text-muted-foreground transition-all data-[state=active]:text-foreground data-[state=active]:bg-card data-[state=active]:shadow-xs data-[state=active]:font-semibold cursor-pointer"
              >
                {{ view.label }}
              </TabsTrigger>
            </TabsList>
          </div>
        </Tabs>
        <div class="flex gap-1.5 items-center shrink-0">
          <Button
            variant="ghost" size="xs" class="h-8 px-3 rounded-sm border-none bg-background/60 hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
            :class="[selectedTaskIds.length === tasks.length && 'bg-background !text-foreground font-medium']"
            :aria-pressed="selectedTaskIds.length === tasks.length"
            title="显示全部线路"
            @click="showAllTasks"
          >
            全选
          </Button>
          <Button
            variant="ghost" size="xs" class="h-8 px-3 rounded-sm border-none bg-background/60 hover:bg-background focus-visible:ring-2 focus-visible:ring-ring"
            :class="[!selectedTaskIds.length && 'bg-background !text-foreground font-medium']"
            :aria-pressed="!selectedTaskIds.length"
            title="隐藏全部线路"
            @click="hideAllTasks"
          >
            全不选
          </Button>
        </div>
      </div>
    </div>

    <!-- 内容区域 -->
    <Spinner :show="loading" class="min-h-[280px]" content-class="flex flex-col gap-4">
      <div v-if="error" class="text-red-500 py-8 text-center">
        {{ error }}
      </div>
      <div v-else-if="tasks.length === 0 && !loading" class="py-8">
        <Empty :description="`暂无延迟数据（${selectedView}）`">
          <template #extra>
            <button
              type="button"
              class="h-8 rounded-md border border-border/70 bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              @click="fetchRecords()"
            >
              刷新数据
            </button>
          </template>
        </Empty>
      </div>
      <div v-else-if="tasks.length === 0 && loading" class="h-64 w-full" />

      <template v-else>
        <!-- 最新值统计卡片（可点击切换选中状态） -->
        <div
          v-if="latestValues.length > 0" class="gap-3 grid"
          style="grid-template-columns: repeat(auto-fit, minmax(180px, 1fr))"
        >
          <div
            v-for="task in latestValues" :key="task.id"
            role="checkbox" tabindex="0"
            :aria-checked="selectedTaskIds.includes(task.id)"
            :aria-label="`${task.name} 图例显示`"
            class="flex cursor-pointer select-none items-center gap-2.5 rounded-md p-2 transition-all bg-card border border-border/70 hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            :class="[
              !selectedTaskIds.includes(task.id) && 'opacity-60',
            ]"
            :onmouseover="(e: MouseEvent) => ((e.currentTarget as HTMLElement).style.borderColor = task.color)"
            :onmouseout="(e: MouseEvent) => ((e.currentTarget as HTMLElement).style.borderColor = '')"
            @click="toggleTask(task.id)"
            @keydown.enter.prevent="toggleTask(task.id)"
            @keydown.space.prevent="toggleTask(task.id)"
          >
            <span
              class="grid size-4 shrink-0 place-items-center rounded-[4px] border transition-colors"
              :class="selectedTaskIds.includes(task.id)
                ? 'border-foreground/70 bg-foreground text-background'
                : 'border-border/80 bg-background'"
              aria-hidden="true"
            >
              <Icon v-if="selectedTaskIds.includes(task.id)" icon="tabler:check" :width="11" :height="11" />
            </span>
            <div class="flex-1 min-w-0">
              <div class="flex gap-2 items-center">
                <div class="rounded h-4 w-1" :style="{ backgroundColor: task.color }" />
                <span class="text-sm font-semibold truncate">{{ task.name }}</span>
                <div class="flex-1" />
                <DataTooltip placement="left" content-class="!rounded p-3 w-60 backdrop-blur">
                  <Button variant="ghost" size="icon-xs" class="text-slate-500" @click.stop>
                    <Icon icon="carbon:information" :width="14" :height="14" />
                  </Button>
                  <template #content>
                    <div class="text-xs gap-x-4 gap-y-1.5 grid grid-cols-4">
                      <template v-if="task.min !== undefined">
                        <span class="text-muted-foreground">最小</span>
                        <span class="font-medium">{{ Math.round(task.min) }} ms</span>
                      </template>
                      <template v-if="task.max !== undefined">
                        <span class="text-muted-foreground">最大</span>
                        <span class="font-medium">{{ Math.round(task.max) }} ms</span>
                      </template>
                      <template v-if="task.avg !== undefined">
                        <span class="text-muted-foreground">平均</span>
                        <span class="font-medium">{{ Math.round(task.avg) }} ms</span>
                      </template>
                      <template v-if="task.latest !== undefined">
                        <span class="text-muted-foreground">最新</span>
                        <span class="font-medium">{{ Math.round(task.latest) }} ms</span>
                      </template>
                      <template v-if="task.p50 !== undefined">
                        <span class="text-muted-foreground">P50</span>
                        <span class="font-medium">{{ Math.round(task.p50) }} ms</span>
                      </template>
                      <template v-if="task.p99 !== undefined">
                        <span class="text-muted-foreground">P99</span>
                        <span class="font-medium">{{ Math.round(task.p99) }} ms</span>
                      </template>
                      <template v-if="task.p99_p50_ratio !== undefined && task.p99_p50_ratio > 0">
                        <span class="text-muted-foreground">波动率</span>
                        <span class="font-medium">{{ task.p99_p50_ratio.toFixed(2) }}</span>
                      </template>
                      <template v-if="task.interval !== undefined">
                        <span class="text-muted-foreground">间隔</span>
                        <span class="font-medium">{{ task.interval }}s</span>
                      </template>
                      <template v-if="task.type">
                        <span class="text-muted-foreground">类型</span>
                        <span class="font-medium">{{ task.type.toUpperCase() }}</span>
                      </template>
                      <template v-if="task.total !== undefined">
                        <span class="text-muted-foreground">总数</span>
                        <span class="font-medium">{{ task.total }}</span>
                      </template>
                    </div>
                  </template>
                </DataTooltip>
              </div>
              <div class="text-xs mt-1 flex gap-1.5 items-center text-muted-foreground font-mono tabular-nums">
                <span class="font-medium" title="平均延迟">
                  {{ task.avg !== undefined ? `${Math.round(task.avg)}ms` : '-' }}
                </span>
                <span class="opacity-40">·</span>
                <span title="丢包率">丢包 {{ task.loss.toFixed(1) }}%</span>
                <template v-if="task.p99_p50_ratio !== undefined && task.p99_p50_ratio > 0">
                  <span class="opacity-40">·</span>
                  <span title="波动率">波动 {{ task.p99_p50_ratio.toFixed(2) }}</span>
                </template>
              </div>
            </div>
          </div>
        </div>

        <div class="flex flex-wrap gap-2 items-center py-2">
          <!-- 可视化指标开关组合 -->
          <div class="flex items-center p-0.5 bg-muted/80 dark:bg-muted/60 border border-border/60 rounded-md h-9 gap-0.5">
            <button
              type="button"
              class="h-8 px-3 text-xs rounded-[5px] transition-all cursor-pointer select-none"
              :class="showDelay ? 'bg-card text-foreground shadow-xs font-semibold' : 'text-muted-foreground hover:text-foreground'"
              @click="showDelay = !showDelay"
            >
              延迟
            </button>
            <button
              type="button"
              class="h-8 px-3 text-xs rounded-[5px] transition-all cursor-pointer select-none"
              :class="showLoss ? 'bg-card text-foreground shadow-xs font-semibold' : 'text-muted-foreground hover:text-foreground'"
              @click="showLoss = !showLoss"
            >
              丢包
            </button>
            <div class="flex items-center gap-0.5 pl-0.5">
              <button
                type="button"
                class="h-8 px-3 text-xs rounded-[5px] transition-all cursor-pointer select-none"
                :class="cutPeak ? 'bg-card text-foreground shadow-xs font-semibold' : 'text-muted-foreground hover:text-foreground'"
                @click="cutPeak = !cutPeak"
              >
                平滑峰值
              </button>
              <DataTooltip
                content="使用 EWMA 算法平滑数据并过滤突变值"
                placement="top"
                :content-class="pickSurfaceClass('whitespace-nowrap text-[11px]', 'whitespace-nowrap text-[11px] backdrop-blur-xl')"
              >
                <div class="p-1 text-muted-foreground hover:text-foreground cursor-help transition-colors">
                  <Icon icon="carbon:information" :width="14" :height="14" />
                </div>
              </DataTooltip>
            </div>
          </div>
        </div>

        <p v-if="showLoss" class="text-[11px] text-muted-foreground/90">
          竖虚线表示该线路出现丢包的时间点。
        </p>

        <!-- 图表 -->
        <div
          class="h-72 sm:h-80 rounded-md p-4 transition-all"
          :class="pickSurfaceClass('bg-background/60 hover:bg-background', 'bg-background/50 hover:bg-background backdrop-blur-xl')"
        >
          <VChart :option="pingChartOption" autoresize />
        </div>
      </template>
    </Spinner>
  </div>
</template>
