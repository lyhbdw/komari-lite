import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
// eslint-disable-next-line test/no-import-node-test -- Use the existing Node runner.
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { effectScope } from 'vue'
import { loadSource, settle } from './helpers.mjs'

const sourcePath = fileURLToPath(new URL('../src/composables/useNodePingStats.ts', import.meta.url))

// Frozen original scoped algorithm, captured before product edits. The numerical
// helpers remain the real, unchanged source helpers; fixed outputs below provide
// independent checks. This oracle is test-only, never an application export.
const originalAlgorithm = `interface BaselineTaskRecordSummary {
  total: number
  success: number
}

function baselineSummarizeTaskRecords(records: PingRecord[]): Map<number, BaselineTaskRecordSummary> {
  const summaries = new Map<number, BaselineTaskRecordSummary>()

  for (const record of records) {
    const summary = summaries.get(record.task_id) ?? { total: 0, success: 0 }
    summary.total += 1
    if (record.value >= 0) {
      summary.success += 1
    }
    summaries.set(record.task_id, summary)
  }

  return summaries
}

function baselineGetIncludedTaskIds(records: PingRecord[]): Set<number> {
  const recordSummaries = baselineSummarizeTaskRecords(records)

  return new Set(
    [...recordSummaries.entries()]
      .filter(([, summary]) => summary.total > 0)
      .map(([taskId]) => taskId),
  )
}

function baselineBuildStats(records: PingRecord[], tasks: PingTaskInfo[]): NodePingStatsState {
  const includedTaskIds = baselineGetIncludedTaskIds(records)

  if (!includedTaskIds.size)
    return createEmptyStats()

  const filteredRecords = records.filter(record => includedTaskIds.has(record.task_id))
  const history = buildPingHistory(filteredRecords)
  const taskRecords = new Map<number, PingRecord[]>()

  for (const record of filteredRecords) {
    const currentRecords = taskRecords.get(record.task_id) ?? []
    currentRecords.push(record)
    taskRecords.set(record.task_id, currentRecords)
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
    const name = taskNameMap.get(taskId) ?? \`Ping \${taskId}\`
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
}`

async function loadPingStats(rpc = 'export const getSharedRpc = () => { throw new Error("unexpected RPC") }') {
  const source = await readFile(sourcePath, 'utf8')
  return loadSource(sourcePath, {
    stubs: {
      [sourcePath]: `${source}\n${originalAlgorithm}\nexport { buildStats, baselineBuildStats };`,
      '@/utils/rpc': rpc,
    },
  })
}

const { buildStats, baselineBuildStats } = await loadPingStats()
const emptyStats = { avgLatency: 0, avgLoss: 0, avgVolatility: 0, history: [], hasData: false, perTaskStats: [] }
const time = '1970-01-01T00:00:00.000Z'
function record(taskId, value, at = time) {
  return Object.freeze({ client: 'node-a', task_id: taskId, time: at, value })
}
const mixedRecords = Object.freeze([
  record(7, -1),
  record(3, 10),
  record(7, -2),
  record(3, 30),
  record(3, -1),
  record(8, 100),
])
const mixedTasks = Object.freeze([
  Object.freeze({ id: 3, name: 'early name' }),
  Object.freeze({ id: 7, name: 'all loss' }),
  Object.freeze({ id: 3, name: 'last name wins' }),
])
const mixedExpected = {
  avgLatency: 60,
  avgLoss: 16.666666666666664,
  avgVolatility: 1.49,
  history: [
    { time, latency: 46.666666666666664, loss: 50 },
    ...[1, 2, 3, 4, 5].map(ms => ({ time: `1970-01-01T00:00:00.00${ms}Z`, latency: null, loss: null })),
  ],
  hasData: true,
  perTaskStats: [
    { taskId: 8, name: 'Ping 8', avgLatency: 100, loss: 0, history: [{ time, latency: 100, loss: 0 }] },
    {
      taskId: 7,
      name: 'all loss',
      avgLatency: -1,
      loss: 100,
      history: [
        { time, latency: null, loss: 100 },
        { time: '1970-01-01T00:00:00.001Z', latency: null, loss: null },
      ],
    },
    {
      taskId: 3,
      name: 'last name wins',
      avgLatency: 20,
      loss: 33.33333333333333,
      history: [
        { time, latency: 20, loss: 33.33333333333333 },
        { time: '1970-01-01T00:00:00.001Z', latency: null, loss: null },
        { time: '1970-01-01T00:00:00.002Z', latency: null, loss: null },
      ],
    },
  ],
}

test('public composable returns mixed loss stats in public task order', async (t) => {
  const intervals = new Set()
  t.mock.method(globalThis, 'setInterval', () => {
    const handle = {}
    intervals.add(handle)
    return handle
  })
  t.mock.method(globalThis, 'clearInterval', handle => intervals.delete(handle))
  const response = JSON.stringify({ records: mixedRecords, tasks: mixedTasks })
  const publicTasks = JSON.stringify([{ id: 3 }, { id: 7 }, { id: 8 }])
  const module = await loadPingStats(`
    export const getSharedRpc = () => ({ getClient: () => ({
      async call(method) {
        if (method === 'common:getRecords') return ${response};
        if (method === 'public:getPublicPingTasks') return ${publicTasks};
        throw new Error('unexpected RPC method: ' + method);
      },
    }) });
  `)
  const scope = effectScope()
  t.after(() => scope.stop())
  const consumer = scope.run(() => module.useNodePingStats('node-a'))
  await settle()
  assert.deepEqual(consumer.stats.value, {
    ...mixedExpected,
    perTaskStats: [mixedExpected.perTaskStats[0], mixedExpected.perTaskStats[2], mixedExpected.perTaskStats[1]],
  })
  assert.equal(consumer.loading.value, false)
  assert.equal(consumer.error.value, null)
  assert.equal(consumer.avgLatency.value, 60)
  assert.equal(consumer.avgLoss.value, mixedExpected.avgLoss)
  assert.equal(consumer.avgVolatility.value, 1.49)
  assert.equal(consumer.hasData.value, true)
  assert.deepEqual(consumer.history.value, mixedExpected.history)
  assert.deepEqual(consumer.perTaskStats.value, consumer.stats.value.perTaskStats)
  scope.stop()
  assert.equal(intervals.size, 0)
})

test('fixed mixed output retains all-loss tasks, missing tasks and last duplicate metadata', () => {
  assert.deepEqual(buildStats(mixedRecords, mixedTasks), mixedExpected)
})

test('empty and all-loss output retains history fallback and invalid timestamp behavior', () => {
  assert.deepEqual(buildStats(Object.freeze([]), mixedTasks), emptyStats)
  const loss = {
    taskId: 7,
    name: 'Ping 7',
    avgLatency: -1,
    loss: 100,
    history: [
      { time, latency: null, loss: 100 },
      { time: '1970-01-01T00:00:02.000Z', latency: null, loss: 100 },
    ],
  }
  assert.deepEqual(buildStats(Object.freeze([
    record(7, -1, '1970-01-01T00:00:04.000Z'),
    record(7, -2),
    record(7, Number.NaN, 'invalid'),
  ]), []), {
    ...emptyStats,
    avgLoss: 100,
    hasData: true,
    history: [
      { time, latency: null, loss: 100 },
      { time: '1970-01-01T00:00:02.000Z', latency: null, loss: 100 },
    ],
    perTaskStats: [loss],
  })
  assert.deepEqual(buildStats(Object.freeze([record(7, -1, 'invalid')]), []), {
    ...emptyStats,
    perTaskStats: [{ ...loss, history: [] }],
  })
})

test('NaN and infinite IDs use SameValueZero while nonfinite values and signed zero stay unchanged', () => {
  const records = Object.freeze([
    record(Number.NaN, Number.POSITIVE_INFINITY, 'invalid'),
    record(Number.NaN, Number.NaN, ''),
    record(-0, -0, 'invalid'),
    record(0, 0, ''),
    record(Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 'invalid'),
    record(Number.NEGATIVE_INFINITY, Number.NaN, ''),
  ])
  const tasks = Object.freeze([
    Object.freeze({ id: Number.NaN, name: 'early' }),
    Object.freeze({ id: 0, name: 'zero' }),
    Object.freeze({ id: Number.NaN, name: 'last NaN' }),
  ])
  assert.deepEqual(buildStats(records, tasks), {
    ...emptyStats,
    avgLatency: Number.POSITIVE_INFINITY,
    avgLoss: 25,
    hasData: true,
    perTaskStats: [
      { taskId: Number.POSITIVE_INFINITY, name: 'Ping Infinity', avgLatency: -1, loss: 100, history: [] },
      { taskId: Number.NEGATIVE_INFINITY, name: 'Ping -Infinity', avgLatency: -1, loss: 100, history: [] },
      { taskId: 0, name: 'zero', avgLatency: 0, loss: 0, history: [] },
      { taskId: Number.NaN, name: 'last NaN', avgLatency: Number.POSITIVE_INFINITY, loss: 50, history: [] },
    ],
  })
})

test('seeded differential oracle preserves complete outputs and input immutability', () => {
  const seed = 0x4C45414E
  let state = seed
  function next() {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return state >>> 0
  }
  const ids = [Number.NaN, -0, 0, 1, 2, 3, 99, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
  const values = [Number.NEGATIVE_INFINITY, -2, -1, -0, 0, 1e-7, 1e-6, 10, 30, 1e9, Number.POSITIVE_INFINITY, Number.NaN]
  const times = ['invalid', '', time, '1969-12-31T23:59:59.000Z', '1970-01-01T00:00:04.000Z', '2026-12-04T13:00:00.000Z']
  for (let index = 0; index < 96; index++) {
    // eslint-disable-next-line e18e/prefer-array-fill -- Each record advances the seeded PRNG independently.
    const records = Object.freeze(Array.from({ length: next() % 25 }, () => record(ids[next() % ids.length], values[next() % values.length], times[next() % times.length])))
    const tasks = Object.freeze(Array.from({ length: next() % 8 }, (_, order) => Object.freeze({ id: ids[next() % ids.length], name: `task ${order}` })))
    const before = { records: records.map(row => ({ ...row })), tasks: tasks.map(row => ({ ...row })) }
    const context = `seed=${seed}, case=${index}`
    assert.deepEqual(buildStats(records, tasks), baselineBuildStats(records, tasks), context)
    assert.deepEqual({ records, tasks }, before, `unchanged input: ${context}`)
  }
})

// This is a work-reduction constraint, not a pre-existing wrong-output bug.
// Stable getters count real execution: history copies once and task grouping
// reads twice. Summarizing and filtering the complete ID set adds three reads.
test('dedup work budget keeps task_id reads to three per record', (t) => {
  let reads = 0
  const records = Object.freeze([10, -1, 30].map((value, index) => Object.freeze({
    client: 'node-a',
    get task_id() {
      reads++
      return index === 1 ? 7 : 3
    },
    time,
    value,
  })))
  const result = buildStats(records, [])
  assert.equal(result.avgLatency, 20)
  assert.equal(result.perTaskStats.length, 2)
  const budget = records.length * 3
  t.diagnostic(`task_id reads=${reads}; budget=${budget}; records=${records.length}`)
  assert.equal(reads, budget, 'no redundant summary and full-ID filtering pass')
})
