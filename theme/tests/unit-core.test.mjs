import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { loadSource } from './helpers.mjs'

const unitSource = await readFile(new URL('../src/utils/unitCore.ts', import.meta.url), 'utf8')
const { formatBytes, formatBytesPerSecond, formatBytesPerSecondWithConfig, formatBytesSplit, formatBytesWithConfig, formatUptimeWithFormat, stringToBytes } = await loadSource('src/utils/unitCore.ts')

test('default byte wrappers preserve standard formatted outputs', () => {
  for (const bytes of [0, 1536, 1024 ** 3, 1024 ** 4]) {
    assert.equal(formatBytes(bytes), formatBytesWithConfig(bytes))
    assert.equal(formatBytesPerSecond(bytes), formatBytesPerSecondWithConfig(bytes))
  }
})

test('default byte wrappers leave the shared precision configuration implicit', () => {
  assert.ok(/if \(decimals === undefined\)\s*return formatBytesWithConfig\(bytes\)/.test(unitSource), 'default byte formatter must use the implicit shared precision')
  assert.ok(/export function formatBytesPerSecond\(bytesPerSec: number\): string \{\s*return formatBytesPerSecondWithConfig\(bytesPerSec\)/.test(unitSource), 'default rate formatter must use the implicit shared precision')
})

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

test('explicit precision matches the shared config formatter at unit boundaries', () => {
  const values = [
    1,
    1023.5,
    1024,
    1024 ** 2 - 1,
    1024 ** 2,
    1024 ** 3 - 1,
    1024 ** 3,
    1024 ** 4 - 1,
    1024 ** 4,
    1024 ** 5 - 1,
    1024 ** 5,
  ]

  for (const decimals of [0, 1, 2, 3]) {
    const config = { B: decimals, KB: decimals, MB: decimals, GB: decimals, TB: decimals }
    for (const bytes of values) {
      assert.equal(
        formatBytes(bytes, decimals),
        formatBytesWithConfig(bytes, config),
        `${bytes} bytes with ${decimals} decimals`,
      )
    }
  }
})

test('explicit precision keeps toFixed errors and short-circuits non-positive values', () => {
  assert.equal(formatBytes(0, -1), '0 B')
  assert.equal(formatBytes(-1, -1), '0 B')
  assert.equal(formatBytes(Number.NaN, -1), '0 B')
  assert.throws(() => formatBytes(1024, -1), RangeError)
})

test('stringToBytes preserves supported units and expression normalization', () => {
  assert.equal(stringToBytes(''), 0)
  assert.equal(stringToBytes('1.5MB'), 1_572_864)
  assert.equal(stringToBytes('128*1024gb'), 140_737_488_355_328)
  assert.equal(stringToBytes('1,024 KB'), 1_048_576)
  assert.equal(stringToBytes('3bytes'), 3)
  assert.equal(stringToBytes('1.25 KiB'), 1_280)
  assert.equal(stringToBytes(' 512 mb '), 536_870_912)
})

test('stringToBytes removes commas and whitespace from mixed input', () => {
  assert.equal(stringToBytes('1,\t024\nKB'), 1_048_576)
})

test('uptime formatting preserves every requested precision and fallback', () => {
  assert.equal(formatUptimeWithFormat(90061, 'day'), '1 天')
  assert.equal(formatUptimeWithFormat(90061, 'hour'), '1 天 1 小时')
  assert.equal(formatUptimeWithFormat(90061, 'minute'), '1 天 1 小时 1 分钟')
  assert.equal(formatUptimeWithFormat(90061, 'second'), '1 天 1 小时 1 分钟 1 秒')
  assert.equal(formatUptimeWithFormat(59, 'minute'), '不足 1 分钟')
  assert.equal(formatUptimeWithFormat(0, 'second'), '0 秒')
})

test('byte split preserves defaults and merges partial precision overrides', () => {
  assert.deepEqual(formatBytesSplit(1536), { value: '2', unit: 'KB' })
  assert.deepEqual(formatBytesSplit(1536, { KB: 1 }), { value: '1.5', unit: 'KB' })
  assert.deepEqual(formatBytesSplit(1024 ** 3 - 1, { GB: -1 }), { value: '1024.0', unit: 'MB' })
})
