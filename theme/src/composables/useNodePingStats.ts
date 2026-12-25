import type { MaybeRefOrGetter } from 'vue'
import type { PublicPingTaskOrderItem } from '@/utils/pingTaskOrder'
import { computed, getCurrentInstance, onActivated, onDeactivated, onScopeDispose, ref, shallowRef, toValue, watch } from 'vue'
import { useViewActivity } from '@/composables/useViewActivity'
import {

  sortTasksByPublicOrder,
} from '@/utils/pingTaskOrder'
import { getSharedRpc } from '@/utils/rpc'
import { telemetryEpoch } from '@/utils/telemetryScope'

export interface NodePingHistoryPoint {
  time: string
  latency: number | null
  loss: number | null
}

interface NodePingStatsState {
  avgLatency: number
  avgLoss: number
  avgVolatility: number
  history: NodePingHistoryPoint[]
  hasData: boolean
  perTaskStats: NodePingPerTaskStat[]
}

interface PingRecord {
  client: string
  task_id: number
  time: string
  value: number
}

interface SharedPingRecordsResponse {
  records?: PingRecord[]
  tasks?: PingTaskInfo[]
}

interface PingTaskInfo {
  id: number
  name: string
}

interface SharedPingRecordsState {
  recordsByClient: Map<string, PingRecord[]>
  tasks: PingTaskInfo[]
}

interface SharedPingRecordsEntry {
  data: ReturnType<typeof shallowRef<SharedPingRecordsState | null>>
  loading: ReturnType<typeof ref<boolean>>
  error: ReturnType<typeof ref<string | null>>
  promise: Promise<void> | null
  controller: AbortController | null
  refreshTimer: ReturnType<typeof setInterval> | null
  subscribers: number
  lastFetchedAt: number
}

export interface NodePingPerTaskStat {
  taskId: number
  name: string
  avgLatency: number
  loss: number
  history?: NodePingHistoryPoint[]
}

export const NODE_PING_BAR_COUNT = 10
const FULL_LOSS_EPSILON = 1e-6
const PING_RECORD_REFRESH_INTERVAL_MS = 60_000
const sharedPingRecordsCache = new Map<number, SharedPingRecordsEntry>()

watch(telemetryEpoch, () => {
  for (const entry of sharedPingRecordsCache.values()) {
    entry.data.value = null
    entry.lastFetchedAt = 0
  }
  for (const [hours, entry] of sharedPingRecordsCache) {
    const previous = entry.controller
    entry.controller = null
    entry.promise = null
    entry.loading.value = false
    entry.error.value = null
    previous?.abort()
    stopSharedPingRecordsRefresh(entry)
    if (entry.subscribers > 0)
      startSharedPingRecordsRefresh(entry, hours)
  }
}, { flush: 'sync' })

function createEmptyStats(): NodePingStatsState {
  return {
    avgLatency: 0,
    avgLoss: 0,
    avgVolatility: 0,
    history: [],
    hasData: false,
    perTaskStats: [],
  }
}

function average(values: number[]): number {
  if (!values.length)
    return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function createSharedPingRecordsEntry(): SharedPingRecordsEntry {
  return {
    data: shallowRef<SharedPingRecordsState | null>(null),
    loading: ref(false),
    error: ref<string | null>(null),
    promise: null,
    controller: null,
    refreshTimer: null,
    subscribers: 0,
    lastFetchedAt: 0,
  }
}

function getSharedPingRecordsEntry(hours: number): SharedPingRecordsEntry {
  const cachedEntry = sharedPingRecordsCache.get(hours)
  if (cachedEntry)
    return cachedEntry

  const nextEntry = createSharedPingRecordsEntry()
  sharedPingRecordsCache.set(hours, nextEntry)
  return nextEntry
}

function buildRecordsByClient(records: PingRecord[]): Map<string, PingRecord[]> {
  const grouped = new Map<string, PingRecord[]>()

  for (const record of records) {
    if (!record.client)
      continue

    const clientRecords = grouped.get(record.client) ?? []
    clientRecords.push(record)
    grouped.set(record.client, clientRecords)
  }

  for (const clientRecords of grouped.values()) {
    clientRecords.sort(
      (left, right) => new Date(left.time).getTime() - new Date(right.time).getTime(),
    )
  }

  return grouped
}

async function loadSharedPingRecords(entry: SharedPingRecordsEntry, hours: number): Promise<void> {
  if (entry.promise)
    return entry.promise

  const rpc = getSharedRpc()
  const epoch = telemetryEpoch.value
  const request = new AbortController()
  entry.controller = request
  const current = () => epoch === telemetryEpoch.value && entry.controller === request
  entry.loading.value = true
  entry.error.value = null

  entry.promise = (async () => {
    try {
      const [result, publicTasks] = await Promise.all([
        rpc.getClient().call<SharedPingRecordsResponse>('common:getRecords', {
          type: 'ping',
          // 新版 getRecords 可能只返回近期可用样本，hours 仅作为服务端查询窗口。
          hours,
        }, request.signal),
        // getRecords 的 tasks 不一定带 weight；用 getPublicPingTasks 对齐后台拖拽顺序
        rpc.getClient().call<PublicPingTaskOrderItem[]>('public:getPublicPingTasks', undefined, request.signal).catch(() => []),
      ])

      if (!current())
        return
      const publicTaskList = Array.isArray(publicTasks) ? publicTasks : []
      const recordTasks = result?.tasks ?? []
      const orderedTasks = publicTaskList.length
        ? sortTasksByPublicOrder(
            recordTasks.length
              ? recordTasks
              : publicTaskList.map(task => ({ id: task.id, name: task.name || `Ping ${task.id}` })),
            publicTaskList,
          )
        : recordTasks

      entry.data.value = {
        recordsByClient: buildRecordsByClient(result?.records ?? []),
        tasks: orderedTasks,
      }
      entry.lastFetchedAt = Date.now()
    }
    catch (err) {
      if (!current())
        return
      entry.error.value = err instanceof Error ? err.message : '获取 Ping 历史失败'
      throw err
    }
    finally {
      if (current()) {
        entry.loading.value = false
        entry.promise = null
        entry.controller = null
      }
    }
  })()

  return entry.promise
}

function startSharedPingRecordsRefresh(entry: SharedPingRecordsEntry, hours: number): void {
  if (entry.refreshTimer)
    return

  entry.refreshTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden)
      return
    void loadSharedPingRecords(entry, hours).catch(() => {})
  }, PING_RECORD_REFRESH_INTERVAL_MS)
}

function stopSharedPingRecordsRefresh(entry: SharedPingRecordsEntry): void {
  if (!entry.refreshTimer)
    return

  clearInterval(entry.refreshTimer)
  entry.refreshTimer = null
}

function retainSharedPingRecordsEntry(hours: number): () => void {
  const entry = getSharedPingRecordsEntry(hours)
  entry.subscribers += 1
  startSharedPingRecordsRefresh(entry, hours)

  let released = false
  return () => {
    if (released)
      return

    released = true
    entry.subscribers = Math.max(0, entry.subscribers - 1)
    if (entry.subscribers === 0)
      stopSharedPingRecordsRefresh(entry)
  }
}

function buildPingHistory(records: PingRecord[]): NodePingHistoryPoint[] {
  const sortedRecords = records
    .map((record) => {
      const timestamp = new Date(record.time).getTime()
      return { ...record, timestamp }
    })
    .filter(record => Number.isFinite(record.timestamp))
    .sort((left, right) => left.timestamp - right.timestamp)

  if (!sortedRecords.length)
    return []

  const firstTime = sortedRecords[0]?.timestamp ?? 0
  const lastTime = sortedRecords.at(-1)?.timestamp ?? firstTime
  const bucketCount = Math.min(NODE_PING_BAR_COUNT, sortedRecords.length)
  const bucketSize = Math.max(1, (lastTime - firstTime) / bucketCount)

  return Array.from({ length: bucketCount }, (_, index) => {
    const startTime = firstTime + bucketSize * index
    const endTime = index === bucketCount - 1 ? lastTime + 1 : startTime + bucketSize
    const bucketRecords = sortedRecords.filter(
      record => record.timestamp >= startTime && record.timestamp < endTime,
    )
    const validLatencyRecords = bucketRecords.filter(record => record.value >= 0)
    const lostCount = bucketRecords.length - validLatencyRecords.length
    const latency = validLatencyRecords.length
      ? average(validLatencyRecords.map(record => record.value))
      : null
    const loss = bucketRecords.length
      ? lostCount / bucketRecords.length * 100
      : null

    return {
      time: new Date(startTime).toISOString(),
      latency,
      loss,
    }
  })
}

function getPercentile(values: number[], percentile: number): number | null {
  if (!values.length)
    return null

  const sorted = [...values].sort((left, right) => left - right)
  const position = Math.min(sorted.length - 1, Math.max(0, (sorted.length - 1) * percentile))
  const lowerIndex = Math.floor(position)
  const upperIndex = Math.ceil(position)
  const lowerValue = sorted[lowerIndex]
  const upperValue = sorted[upperIndex]

  if (lowerValue === undefined || upperValue === undefined)
    return null
  if (lowerIndex === upperIndex)
    return lowerValue

  return lowerValue + (upperValue - lowerValue) * (position - lowerIndex)
}

function buildStats(records: PingRecord[], tasks: PingTaskInfo[]): NodePingStatsState {
  if (!records.length)
    return createEmptyStats()

  const history = buildPingHistory(records)
  const taskRecords = new Map<number, PingRecord[]>()

  for (const record of records) {
    const taskId = record.task_id
    const currentRecords = taskRecords.get(taskId) ?? []
    currentRecords.push(record)
    taskRecords.set(taskId, currentRecords)
  }

  const latencyValues: number[] = []
  const taskLossValues: number[] = []
  const volatilityValues: number[] = []

  for (const recordsByTask of taskRecords.values()) {
    const validValues = recordsByTask
      .map(record => record.value)
      .filter(value => value >= 0)

    if (!validValues.length)
      continue

    latencyValues.push(average(validValues))
    taskLossValues.push((recordsByTask.length - validValues.length) / recordsByTask.length * 100)

    if (validValues.length > 1) {
      const p50 = getPercentile(validValues, 0.5)
      const p99 = getPercentile(validValues, 0.99)
      if (isFiniteNumber(p50) && isFiniteNumber(p99) && p50 > FULL_LOSS_EPSILON) {
        volatilityValues.push(p99 / p50)
      }
    }
  }

  const historyLatencyValues = history
    .map(point => point.latency)
    .filter(isFiniteNumber)
  const historyLossValues = history
    .map(point => point.loss)
    .filter(isFiniteNumber)

  const avgLatency = latencyValues.length ? average(latencyValues) : average(historyLatencyValues)
  const avgLoss = taskLossValues.length ? average(taskLossValues) : average(historyLossValues)
  const avgVolatility = average(volatilityValues)
  const hasData = history.length > 0 || latencyValues.length > 0 || taskLossValues.length > 0

  const taskOrderMap = new Map(tasks.map((t, index) => [t.id, index]))
  const taskNameMap = new Map(tasks.map(t => [t.id, t.name]))
  const perTaskStats: NodePingPerTaskStat[] = Array.from(taskRecords.entries(), ([taskId, taskRecs]) => {
    const validValues = taskRecs.map(r => r.value).filter(v => v >= 0)
    const avgLatency = validValues.length ? average(validValues) : -1
    const loss = taskRecs.length
      ? (taskRecs.length - validValues.length) / taskRecs.length * 100
      : 100
    const name = taskNameMap.get(taskId) ?? `Ping ${taskId}`
    return { taskId, name, avgLatency, loss, history: buildPingHistory(taskRecs) }
  })
    .sort((a, b) => (taskOrderMap.get(a.taskId) ?? 0) - (taskOrderMap.get(b.taskId) ?? 0))

  return {
    avgLatency,
    avgLoss,
    avgVolatility,
    history,
    hasData,
    perTaskStats,
  }
}

export function useNodePingStats(
  uuid: MaybeRefOrGetter<string>,
  options?: {
    hours?: MaybeRefOrGetter<number>
    enabled?: MaybeRefOrGetter<boolean>
  },
) {
  const loading = ref(false)
  const error = ref<string | null>(null)
  watch(telemetryEpoch, () => {
    loading.value = false
    error.value = null
  }, { flush: 'sync' })
  const viewActive = useViewActivity()
  const active = ref(true)
  if (getCurrentInstance()) {
    onActivated(() => {
      active.value = true
    })
    onDeactivated(() => {
      active.value = false
    })
  }

  const resolved = computed(() => ({
    uuid: toValue(uuid),
    hours: Math.max(1, Math.floor(toValue(options?.hours) ?? 24)),
    enabled: toValue(options?.enabled) ?? true,
    active: active.value && viewActive.value,
  }))

  let activeHours: number | null = null
  let releaseSharedRecords: (() => void) | null = null

  function syncSharedRecordsSubscription(hours: number | null): void {
    if (activeHours === hours)
      return

    releaseSharedRecords?.()
    releaseSharedRecords = null
    activeHours = null

    if (hours === null)
      return

    releaseSharedRecords = retainSharedPingRecordsEntry(hours)
    activeHours = hours
  }

  onScopeDispose(() => {
    syncSharedRecordsSubscription(null)
  })

  // stats 由共享 getRecords 的近期样本派生，不将结果视为完整的 hours 时段数据。
  const stats = computed<NodePingStatsState>(() => {
    const { uuid: nodeUuid, hours, enabled } = resolved.value
    if (!enabled || !nodeUuid.trim())
      return createEmptyStats()

    // 通过 getSharedPingRecordsEntry 读取（不存在则创建），确保 computed 始终对
    // entry.data 这个 shallowRef 建立响应式依赖——即便首次加载尚未返回。
    const entry = getSharedPingRecordsEntry(hours)
    const state = entry.data.value
    if (!state)
      return createEmptyStats()

    const records = state.recordsByClient.get(nodeUuid) ?? []
    return records.length ? buildStats(records, state.tasks) : createEmptyStats()
  })

  // 副作用：按需触发首次共享加载并维护 loading/error，不再命令式写入 stats。
  watch(
    resolved,
    async (next, _previous, onCleanup) => {
      const epoch = telemetryEpoch.value
      let cancelled = false
      onCleanup(() => {
        cancelled = true
      })

      const { uuid: nodeUuid, hours, enabled, active: isActive } = next
      if (!isActive || !enabled || !nodeUuid.trim()) {
        syncSharedRecordsSubscription(null)
        loading.value = false
        error.value = null
        return
      }

      syncSharedRecordsSubscription(hours)
      const entry = getSharedPingRecordsEntry(hours)
      const shouldLoadRecords = !entry.data.value
        || Date.now() - entry.lastFetchedAt >= PING_RECORD_REFRESH_INTERVAL_MS

      if (!shouldLoadRecords) {
        loading.value = false
        error.value = null
        return
      }

      const shouldShowLoading = !entry.data.value
      loading.value = shouldShowLoading
      error.value = null

      try {
        await loadSharedPingRecords(entry, hours)
      }
      catch (err) {
        if (!cancelled && epoch === telemetryEpoch.value && shouldShowLoading)
          error.value = err instanceof Error ? err.message : '获取 Ping 历史失败'
      }
      finally {
        if (!cancelled && epoch === telemetryEpoch.value)
          loading.value = false
      }
    },
    { immediate: true },
  )

  const perTaskStats = computed<NodePingPerTaskStat[]>(() => stats.value.perTaskStats)
  const perTaskHistory = computed(() => {
    const { uuid: nodeUuid, hours, enabled } = resolved.value
    if (!enabled || !nodeUuid.trim())
      return new Map<number, NodePingHistoryPoint[]>()

    const state = getSharedPingRecordsEntry(hours).data.value
    if (!state)
      return new Map<number, NodePingHistoryPoint[]>()

    const taskRecords = new Map<number, PingRecord[]>()
    for (const record of state.recordsByClient.get(nodeUuid) ?? []) {
      const taskId = record.task_id
      const records = taskRecords.get(taskId) ?? []
      records.push(record)
      taskRecords.set(taskId, records)
    }

    return new Map(
      Array.from(taskRecords, ([taskId, records]) => [taskId, buildPingHistory(records)]),
    )
  })

  return {
    stats,
    loading,
    error,
    history: computed(() => stats.value.history),
    avgLatency: computed(() => stats.value.avgLatency),
    avgLoss: computed(() => stats.value.avgLoss),
    avgVolatility: computed(() => stats.value.avgVolatility),
    hasData: computed(() => stats.value.hasData),
    perTaskStats,
    perTaskHistory,
  }
}
