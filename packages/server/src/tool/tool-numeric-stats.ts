import { EC, EabError } from '@eab/domain'

/** 只允许数字、括号、四则运算；用递归下降，不用 eval */
export function evaluate(expression: string): number {
  const tokens = expression.replace(/\s+/g, '')
  if (!/^[0-9+\-*/().%]+$/.test(tokens)) throw new EabError(EC.VALIDATION, '表达式只允许数字与 + - * / ( ) %')
  let index = 0
  function number(): number {
    const start = index
    while (index < tokens.length && /[0-9.]/.test(tokens[index])) index++
    if (start === index) throw new EabError(EC.VALIDATION, '表达式格式错误')
    return Number(tokens.slice(start, index))
  }
  function factor(): number {
    if (tokens[index] === '+') {
      index++
      return factor()
    }
    if (tokens[index] === '-') {
      index++
      return -factor()
    }
    if (tokens[index] === '(') {
      index++
      const value = addsub()
      if (tokens[index] !== ')') throw new EabError(EC.VALIDATION, '括号不匹配')
      index++
      return value
    }
    return number()
  }
  function muldiv(): number {
    let value = factor()
    while (tokens[index] === '*' || tokens[index] === '/' || tokens[index] === '%') {
      const op = tokens[index++]
      const right = factor()
      if ((op === '/' || op === '%') && right === 0) throw new EabError(EC.VALIDATION, '不能除以 0')
      value = op === '*' ? value * right : op === '/' ? value / right : value % right
    }
    return value
  }
  function addsub(): number {
    let value = muldiv()
    while (tokens[index] === '+' || tokens[index] === '-') {
      const op = tokens[index++]
      const right = muldiv()
      value = op === '+' ? value + right : value - right
    }
    return value
  }
  const result = addsub()
  if (index !== tokens.length) throw new EabError(EC.VALIDATION, '表达式有未解析的字符')
  if (!Number.isFinite(result)) throw new EabError(EC.VALIDATION, '结果超出范围')
  return result
}

/**
 * 汇总一组数值：模型常把时长/金额口头心算，漏行或算错。
 * 这里统一解析数字与“10.3小时”“10:18”这类时长写法，按小时求和并给出条数。
 */
export function summaryValueAt(item: unknown, index: number, depth = 0): unknown {
  if (item && typeof item === 'object') {
    if (Array.isArray(item) || depth >= 2) {
      throw new EabError(
        EC.VALIDATION,
        `values[${index}] 必须是数字或时长字符串，不能是数组/嵌套对象。请传纯数值，例如 [65.15, 55.2, 57.43]`,
      )
    }
    const record = item as Record<string, unknown>
    // 兼容模型把“周标签 + 数值”包成 {label, value}；只取 value，标签不参与计算。
    if ('value' in record) return summaryValueAt(record.value, index, depth + 1)
    throw new EabError(
      EC.VALIDATION,
      `values[${index}] 不是有效数字：收到对象但不含 value。values 只收纯数字或 {value: 数字}；标签请留在图表数据里`,
    )
  }
  return item
}

export function summarizeValues(raw: unknown[]): { count: number; sum: number; avg: number; min: number; max: number; unit: 'hours' | 'number' } {
  if (!raw.length) throw new EabError(EC.VALIDATION, 'values 不能为空')
  if (raw.length > 500) throw new EabError(EC.VALIDATION, 'values 最多 500 项')
  let unit: 'hours' | 'number' = 'number'
  const nums = raw.map((item, index) => {
    const valueItem = summaryValueAt(item, index)
    if (typeof valueItem === 'number') {
      if (!Number.isFinite(valueItem)) throw new EabError(EC.VALIDATION, `values[${index}] 不是有效数字`)
      return valueItem
    }
    const text = String(valueItem ?? '').trim()
    if (!text) throw new EabError(EC.VALIDATION, `values[${index}] 为空`)
    const clock = text.match(/^(\d{1,3}):(\d{2})(?::(\d{2}))?$/)
    if (clock) {
      const minutes = Number(clock[2]) + (clock[3] ? Number(clock[3]) / 60 : 0)
      if (minutes >= 60) throw new EabError(EC.VALIDATION, `values[${index}] 的分钟数不能超过 59`)
      unit = 'hours'
      return Number(clock[1]) + minutes / 60
    }
    const hoursSuffix = /(小时|个小时|hours?|hrs?|h)$/i.test(text)
    const numeric = text.replace(/(小时|个小时|hours?|hrs?|h)$/i, '').trim()
    const value = Number(numeric)
    if (!Number.isFinite(value)) throw new EabError(EC.VALIDATION, `values[${index}] 不是有效数字：${text}`)
    if (hoursSuffix) unit = 'hours'
    return value
  })
  const sum = nums.reduce((total, value) => total + value, 0)
  const round = (value: number) => Math.round(value * 100) / 100
  return {
    count: nums.length,
    sum: round(sum),
    avg: round(sum / nums.length),
    min: round(Math.min(...nums)),
    max: round(Math.max(...nums)),
    unit,
  }
}
