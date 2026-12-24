/** 字节单位常量 */
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const
const LAST_BYTE_UNIT = BYTE_UNITS[BYTE_UNITS.length - 1]

/** 时间单位配置（秒为单位） */
const TIME_UNITS = [
  { value: 86400, label: '天' },
  { value: 3600, label: '小时' },
  { value: 60, label: '分钟' },
  { value: 1, label: '秒' },
] as const

/** 运行时间格式化精度类型 */
export type UptimeFormat = 'day' | 'hour' | 'minute' | 'second'

const FORMAT_MAX_UNIT_INDEX_MAP: Record<UptimeFormat, number> = {
  day: 0,
  hour: 1,
  minute: 2,
  second: 3,
}

/** 字节格式化精度配置 */
export interface ByteDecimalsConfig {
  /** B 精确位数，-1 为不显示此单位 */
  B?: number
  /** KB 精确位数，-1 为不显示此单位 */
  KB?: number
  /** MB 精确位数，-1 为不显示此单位 */
  MB?: number
  /** GB 精确位数，-1 为不显示此单位 */
  GB?: number
  /** TB 及以上精确位数，-1 为不显示此单位 */
  TB?: number
}

/** 前后台统一默认字节精度配置 */
export const DEFAULT_BYTE_DECIMALS: ByteDecimalsConfig = {
  B: 0,
  KB: 0,
  MB: 1,
  GB: 1,
  TB: 2,
}

const BYTE_UNIT_MULTIPLIERS: Record<string, number> = {
  b: 1,
  byte: 1,
  bytes: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  kilobyte: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  megabyte: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  gigabyte: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
  terabyte: 1024 ** 4,
  p: 1024 ** 5,
  pb: 1024 ** 5,
  pib: 1024 ** 5,
  petabyte: 1024 ** 5,
}
const BYTE_UNIT_KEYS = Object.keys(BYTE_UNIT_MULTIPLIERS).sort((a, b) => b.length - a.length)
const BYTE_UNIT_REGEX = new RegExp(`(${BYTE_UNIT_KEYS.join('|')})$`)

export interface TrafficTelemetryLike {
  online?: boolean | null
  net_in?: number | string | null
  net_out?: number | string | null
  net_total_up?: number | string | null
  net_total_down?: number | string | null
}

export interface TrafficAndSpeedStats {
  totalUp: number
  totalDown: number
  totalBytes: number
  speedUp: number
  speedDown: number
}

/**
 * 统一汇总节点列表的累计上下行流量与实时在线上下行速率
 */
export function calculateTrafficAndSpeedStats(
  items: readonly (TrafficTelemetryLike | null | undefined)[],
): TrafficAndSpeedStats {
  let totalUp = 0
  let totalDown = 0
  let speedUp = 0
  let speedDown = 0

  for (const item of items) {
    if (!item)
      continue

    const up = Number(item.net_total_up || 0)
    const down = Number(item.net_total_down || 0)
    if (Number.isFinite(up) && up > 0)
      totalUp += up
    if (Number.isFinite(down) && down > 0)
      totalDown += down

    if (item.online) {
      const sUp = Number(item.net_out || 0)
      const sDown = Number(item.net_in || 0)
      if (Number.isFinite(sUp) && sUp > 0)
        speedUp += sUp
      if (Number.isFinite(sDown) && sDown > 0)
        speedDown += sDown
    }
  }

  return {
    totalUp,
    totalDown,
    totalBytes: totalUp + totalDown,
    speedUp,
    speedDown,
  }
}

/**
 * 从 RPC common:getNodesLatestStatus 返回的字典汇总流量与速率
 * 若传入 allowedUuids，则仅统计有效节点列表内的节点，与前台 Pinia 节点池行为严格一致
 */
export function calculateTrafficAndSpeedFromStatusMap(
  statusMap: Record<string, TrafficTelemetryLike | null | undefined> | null | undefined,
  allowedUuids?: Iterable<string>,
): TrafficAndSpeedStats {
  if (!statusMap || typeof statusMap !== 'object') {
    return {
      totalUp: 0,
      totalDown: 0,
      totalBytes: 0,
      speedUp: 0,
      speedDown: 0,
    }
  }

  if (allowedUuids) {
    const uuidSet = new Set(allowedUuids)
    if (uuidSet.size > 0) {
      const items: (TrafficTelemetryLike | null | undefined)[] = []
      uuidSet.forEach((uuid) => {
        if (uuid in statusMap)
          items.push(statusMap[uuid])
      })
      return calculateTrafficAndSpeedStats(items)
    }
  }

  return calculateTrafficAndSpeedStats(Object.values(statusMap))
}

/**
 * 格式化字节数为分离的数值和单位（支持自定义精度配置）
 */
export function formatBytesSplit(bytes: number, config?: ByteDecimalsConfig): { value: string, unit: string } {
  const mergedConfig = config === undefined ? DEFAULT_BYTE_DECIMALS : { ...DEFAULT_BYTE_DECIMALS, ...config }

  if (!Number.isFinite(bytes) || bytes <= 0) {
    if (mergedConfig.B === -1)
      return { value: '0', unit: 'KB' }
    return { value: '0', unit: 'B' }
  }

  // 除法递推确定单位，避免 Math.log 在 1023 整数幂附近的浮点边界争议
  let i = 0
  let scaled = bytes
  while (scaled >= 1024 && i < BYTE_UNITS.length - 1) {
    scaled /= 1024
    i++
  }

  const unitKey = BYTE_UNITS[i]
  const decimals = (unitKey === 'TB' || unitKey === 'PB') ? mergedConfig.TB : mergedConfig[unitKey as keyof ByteDecimalsConfig]

  if (decimals === -1) {
    for (let j = i + 1; j < BYTE_UNITS.length; j++) {
      const nextUnitKey = BYTE_UNITS[j]
      const nextDecimals = (nextUnitKey === 'TB' || nextUnitKey === 'PB') ? mergedConfig.TB : mergedConfig[nextUnitKey as keyof ByteDecimalsConfig]
      if (nextDecimals !== -1) {
        const unit = BYTE_UNITS[j]
        return { value: (bytes / 1024 ** j).toFixed(nextDecimals), unit: `${unit}` }
      }
    }
    const unit = BYTE_UNITS[i] ?? LAST_BYTE_UNIT
    return { value: (bytes / 1024 ** i).toFixed(1), unit: `${unit}` }
  }

  const unit = BYTE_UNITS[i] ?? LAST_BYTE_UNIT
  let value = (bytes / 1024 ** i).toFixed(decimals)
  let resolvedUnit = unit

  // 四舍五入后正好达到下一单位量级时自动升档，
  // 避免出现 1023.996 MiB 显示为 1024.0 MB 而不是 1.0 GB 的边界观感
  if (Number(value) >= 1024 && i < BYTE_UNITS.length - 1) {
    const nextUnitKey = BYTE_UNITS[i + 1]
    const nextDecimals = (nextUnitKey === 'TB' || nextUnitKey === 'PB') ? mergedConfig.TB : mergedConfig[nextUnitKey as keyof ByteDecimalsConfig]
    if (nextDecimals !== -1) {
      resolvedUnit = nextUnitKey
      value = (bytes / 1024 ** (i + 1)).toFixed(nextDecimals)
    }
  }

  return { value, unit: `${resolvedUnit}` }
}

/**
 * 格式化字节数为可读单位（支持自定义精度配置）
 */
export function formatBytesWithConfig(bytes: number, config?: ByteDecimalsConfig): string {
  const { value, unit } = formatBytesSplit(bytes, config)
  return `${value} ${unit}`
}

/**
 * 格式化字节数为可读单位
 * 未传 decimals 时默认使用前后台统一的 DEFAULT_BYTE_DECIMALS 精度规则
 */
export function formatBytes(bytes: number, decimals?: number): string {
  if (decimals === undefined)
    return formatBytesWithConfig(bytes, DEFAULT_BYTE_DECIMALS)

  if (!Number.isFinite(bytes) || bytes <= 0)
    return '0 B'

  // 与 formatBytesSplit 保持一致：除法递推确定单位，避免 1023 整数幂被 Math.log 浮点误差降级
  let i = 0
  let scaled = bytes
  while (scaled >= 1024 && i < BYTE_UNITS.length - 1) {
    scaled /= 1024
    i++
  }
  let value = (bytes / 1024 ** i).toFixed(decimals)
  let unit = BYTE_UNITS[i] ?? LAST_BYTE_UNIT

  // 四舍五入后达到下一单位量级时升档，保持与 formatBytesSplit 一致的边界观感
  if (Number(value) >= 1024 && i < BYTE_UNITS.length - 1) {
    i += 1
    unit = BYTE_UNITS[i] ?? LAST_BYTE_UNIT
    value = (bytes / 1024 ** i).toFixed(decimals)
  }

  return `${value} ${unit}`
}

/**
 * 格式化字节速率为分离的数值和单位（支持自定义精度配置）
 */
export function formatBytesPerSecondSplit(bytes: number, config?: ByteDecimalsConfig): { value: string, unit: string } {
  const result = formatBytesSplit(bytes, config)
  return { value: result.value, unit: `${result.unit}/s` }
}

/**
 * 格式化字节速率为可读单位（支持自定义精度配置）
 */
export function formatBytesPerSecondWithConfig(bytes: number, config?: ByteDecimalsConfig): string {
  return `${formatBytesWithConfig(bytes, config)}/s`
}

/**
 * 格式化字节速率为可读单位（使用前后台统一精度配置）
 */
export function formatBytesPerSecond(bytesPerSec: number): string {
  return formatBytesPerSecondWithConfig(bytesPerSec, DEFAULT_BYTE_DECIMALS)
}

/**
 * 将表示数据大小的字符串（如 '1.5MB', '128*1024gb'）转换为字节数
 */
export function stringToBytes(str: string): number {
  if (typeof str !== 'string' || str.length === 0) {
    return 0
  }
  const cleanStr = str.toLowerCase().replace(/,/g, '').replace(/\s/g, '')

  let unit = 'b'
  let numericPart = cleanStr

  const match = cleanStr.match(BYTE_UNIT_REGEX)
  if (match && match[1]) {
    unit = match[1]
    numericPart = cleanStr.slice(0, cleanStr.length - unit.length)
  }

  if (numericPart === '') {
    numericPart = '1'
  }

  try {
    // eslint-disable-next-line no-new-func
    const value = new Function(`return ${numericPart}`)()
    if (Number.isNaN(value)) {
      return 0
    }
    const multiplier = BYTE_UNIT_MULTIPLIERS[unit] || 1
    return Math.round(value * multiplier)
  }
  catch (error) {
    console.error(`Error parsing string "${str}":`, error)
    return 0
  }
}

/**
 * 格式化运行时间（支持自定义精度）
 */
export function formatUptimeWithFormat(seconds: number, format: UptimeFormat = 'day'): string {
  if (!seconds || seconds <= 0)
    return '0 秒'

  const maxUnitIndex = FORMAT_MAX_UNIT_INDEX_MAP[format]
  const parts: string[] = []
  let remaining = seconds

  for (let i = 0; i < TIME_UNITS.length; i++) {
    const unit = TIME_UNITS[i]
    if (!unit)
      continue
    const { value, label } = unit
    const amount = Math.floor(remaining / value)
    if (amount > 0) {
      parts.push(`${amount} ${label}`)
      remaining %= value
    }
    if (i >= maxUnitIndex) {
      break
    }
  }

  if (parts.length === 0) {
    const fallbackUnit = TIME_UNITS[maxUnitIndex]
    const fallbackLabel = fallbackUnit?.label ?? '秒'
    return `不足 1 ${fallbackLabel}`
  }

  return parts.join(' ')
}

const STATUS_THRESHOLDS = {
  success: 60,
  warning: 80,
} as const

export function getStatus(percentage: number): 'success' | 'warning' | 'error' {
  if (percentage < STATUS_THRESHOLDS.success)
    return 'success'
  if (percentage < STATUS_THRESHOLDS.warning)
    return 'warning'
  return 'error'
}

export function getStatusTextClass(percentage: number): string {
  if (percentage >= STATUS_THRESHOLDS.warning)
    return 'text-rose-600 dark:text-rose-400 font-bold'
  if (percentage >= STATUS_THRESHOLDS.success)
    return 'text-amber-600 dark:text-amber-400 font-semibold'
  return 'text-foreground/90 font-medium'
}

/**
 * 跨浏览器剪贴板复制（支持 Clipboard API 与 textarea execCommand 降级）
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text)
    return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    }
    else if (typeof document !== 'undefined') {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
    }
    else {
      return false
    }
    return true
  }
  catch {
    return false
  }
}

export type ThemeMode = 'auto' | 'light' | 'dark'

export function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === 'auto' || value === 'light' || value === 'dark'
}

export function getStoredThemeMode(): ThemeMode {
  if (typeof window === 'undefined')
    return 'auto'
  try {
    const stored = localStorage.getItem('themeMode')
    if (isValidThemeMode(stored))
      return stored
  }
  catch {}
  return 'auto'
}

export function getResolvedTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'light')
    return 'light'
  if (mode === 'dark')
    return 'dark'
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

const NEXT_THEME_MODE_MAP: Record<ThemeMode, ThemeMode> = {
  auto: 'light',
  light: 'dark',
  dark: 'auto',
}

export function getNextThemeMode(current: unknown): ThemeMode {
  const normalized = isValidThemeMode(current) ? current : 'auto'
  return NEXT_THEME_MODE_MAP[normalized]
}
