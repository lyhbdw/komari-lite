export * from './billingCore'

/** 所有支持的标签颜色列表 */
const TAG_COLORS = [
  'ruby',
  'gray',
  'gold',
  'bronze',
  'brown',
  'yellow',
  'amber',
  'orange',
  'tomato',
  'red',
  'crimson',
  'pink',
  'plum',
  'purple',
  'violet',
  'iris',
  'indigo',
  'blue',
  'cyan',
  'teal',
  'jade',
  'green',
  'grass',
  'lime',
  'mint',
  'sky',
] as const

const TAG_COLOR_SUFFIX_REGEX = /<(\w+)>$/
const TAG_COLOR_SUFFIX_REMOVE_REGEX = /<\w+>$/

/**
 * 解析标签字符串为标签列表
 */
export function parseTags(tags: string | undefined): string[] {
  if (!tags || tags.trim() === '')
    return []

  return tags.split(';').filter(tag => tag.trim() !== '').map((tag) => {
    const colorMatch = tag.match(TAG_COLOR_SUFFIX_REGEX)
    return colorMatch && colorMatch[1] && (TAG_COLORS as readonly string[]).includes(colorMatch[1].toLowerCase())
      ? tag.replace(TAG_COLOR_SUFFIX_REMOVE_REGEX, '')
      : tag
  })
}
