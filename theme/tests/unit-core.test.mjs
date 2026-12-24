import assert from 'node:assert/strict'
import test from 'node:test'
import { loadSource } from './helpers.mjs'

const { formatBytes, formatBytesSplit, formatUptimeWithFormat, getNextThemeMode, stringToBytes } = await loadSource('src/utils/unitCore.ts')

test('byte units sit on the correct side of 1024 power boundaries', () => {
  // 回归：1 GiB 曾被 Math.log 浮点误差降级显示为 1024.0 MB
  assert.equal(formatBytes(1024 ** 3), '1.0 GB')
  assert.equal(formatBytes(1024 ** 4), '1.00 TB') // TB 默认 2 位小数
  assert.equal(formatBytes(1024 ** 2), '1.0 MB')
  assert.deepEqual(formatBytesSplit(1024 ** 3), { value: '1.0', unit: 'GB' })
  assert.deepEqual(formatBytesSplit(1024 ** 4), { value: '1.00', unit: 'TB' })
})

test('values that round up to the next unit are promoted instead of showing 1024.0', () => {
  // 线上真实案例：某节点 swap_total = 1073737728 B（比 1 GiB 差 4096 B），
  // 旧行为显示 1024.0 MB，与同页其他 GB 项不统一；现在升档为 1.0 GB
  assert.equal(formatBytes(1073737728), '1.0 GB')
  assert.equal(formatBytes(1024 ** 3 - 1), '1.0 GB')
  assert.equal(formatBytes(1024 ** 3 - 1, 0), '1 GB')
  assert.deepEqual(formatBytesSplit(1024 ** 3 - 1), { value: '1.0', unit: 'GB' })
  // 未达到升档条件的值保持原单位
  assert.equal(formatBytes(1023.5 * 1024 * 1024), '1023.5 MB')
})

test('byte formatting keeps normal values, zero and negatives stable', () => {
  assert.equal(formatBytes(1536), '2 KB') // KB 默认 0 位小数
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(-5), '0 B')
  assert.equal(formatBytes(1024 ** 3, 2), '1.00 GB')
  assert.equal(formatBytes(2.5 * 1024 ** 3), '2.5 GB')
})

test('stringToBytes preserves aliases, case, separators, and arithmetic input', () => {
  const unitCases = [
    ['b', 1], ['byte', 1], ['bytes', 1],
    ['k', 1024], ['kb', 1024], ['kib', 1024], ['kilobyte', 1024],
    ['m', 1024 ** 2], ['mb', 1024 ** 2], ['mib', 1024 ** 2], ['megabyte', 1024 ** 2],
    ['g', 1024 ** 3], ['gb', 1024 ** 3], ['gib', 1024 ** 3], ['gigabyte', 1024 ** 3],
    ['t', 1024 ** 4], ['tb', 1024 ** 4], ['tib', 1024 ** 4], ['terabyte', 1024 ** 4],
    ['p', 1024 ** 5], ['pb', 1024 ** 5], ['pib', 1024 ** 5], ['petabyte', 1024 ** 5],
  ]

  for (const [unit, multiplier] of unitCases)
    assert.equal(stringToBytes(`2${unit}`), 2 * multiplier, unit)

  assert.equal(stringToBytes(''), 0)
  assert.equal(stringToBytes('1.5MB'), 1_572_864)
  assert.equal(stringToBytes('128*1024gb'), 140_737_488_355_328)
  assert.equal(stringToBytes('1,024 KB'), 1_048_576)
  assert.equal(stringToBytes(' 512 MiB '), 536_870_912)
  assert.equal(stringToBytes('3BYTES'), 3)
})

test('uptime formatting preserves each precision and its sub-unit fallback', () => {
  assert.equal(formatUptimeWithFormat(90_061, 'day'), '1 天')
  assert.equal(formatUptimeWithFormat(90_061, 'hour'), '1 天 1 小时')
  assert.equal(formatUptimeWithFormat(90_061, 'minute'), '1 天 1 小时 1 分钟')
  assert.equal(formatUptimeWithFormat(90_061, 'second'), '1 天 1 小时 1 分钟 1 秒')
  assert.equal(formatUptimeWithFormat(59, 'minute'), '不足 1 分钟')
  assert.equal(formatUptimeWithFormat(0, 'second'), '0 秒')
})

test('byte split preserves defaults and merges partial precision overrides', () => {
  assert.deepEqual(formatBytesSplit(1536), { value: '2', unit: 'KB' })
  assert.deepEqual(formatBytesSplit(1536, { KB: 1 }), { value: '1.5', unit: 'KB' })
  assert.deepEqual(formatBytesSplit(1024 ** 3 - 1, { GB: -1 }), { value: '1024.0', unit: 'MB' })
})

test('theme mode cycling walks auto -> light -> dark -> auto and normalizes unknown input', () => {
  assert.equal(getNextThemeMode('auto'), 'light')
  assert.equal(getNextThemeMode('light'), 'dark')
  assert.equal(getNextThemeMode('dark'), 'auto')
  assert.equal(getNextThemeMode(undefined), 'light')
  assert.equal(getNextThemeMode('bogus'), 'light')
})
