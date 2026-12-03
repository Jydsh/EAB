/**
 * P4e 全表对账的纯计算部分。
 *
 * SQLite 与 PG 的驱动返回类型不同：PG 的 BIGINT 默认是字符串、SQLite 是 number；
 * BOOLEAN、BYTEA、浮点也可能不同。这里按列类型归一化后再做行级 SHA-256，
 * 避免“数据一致但对账报漂移”。
 */
import { createHash } from 'node:crypto'

export type ColumnKind = 'number' | 'text' | 'bytes' | 'boolean' | 'time' | 'json' | 'unknown'

/** 根据 SQLite 声明类型或 PG data_type 推断归一化方式。 */
export function columnKindOf(declaredType: string): ColumnKind {
  const type = declaredType.trim().toLowerCase()
  if (!type) return 'unknown'
  if (type.includes('bool')) return 'boolean'
  if (type.includes('blob') || type.includes('bytea') || type.includes('binary')) return 'bytes'
  if (type.includes('timestamp') || type.includes('datetime') || type === 'date' || type === 'time') return 'time'
  if (
    type.includes('int') ||
    type.includes('real') ||
    type.includes('float') ||
    type.includes('double') ||
    type.includes('numeric') ||
    type.includes('decimal')
  ) {
    return 'number'
  }
  return 'text'
}

function canonicalNumber(value: number | bigint | string): string {
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value)
    if (Object.is(value, -0)) return '0'
    if (Number.isInteger(value)) return BigInt(value).toString()
    return value.toString()
  }
  const text = value.trim()
  if (/^-?\d+$/.test(text)) return BigInt(text).toString()
  const parsed = Number(text)
  if (!Number.isFinite(parsed)) return text
  return Object.is(parsed, -0) ? '0' : parsed.toString()
}

function toBytes(value: unknown): Buffer | undefined {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string' && value.startsWith('\\x')) return Buffer.from(value.slice(2), 'hex')
  return undefined
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`
  }
  if (typeof value === 'number' || typeof value === 'bigint') return canonicalNumber(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return JSON.stringify(String(value))
}

/** 把 JSON 文本或 PG 已解析对象统一成稳定字符串（键排序、数字归一化）。 */
export function canonicalJsonValue(value: unknown): string {
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return 'json:'
    try {
      return `json:${stableJson(JSON.parse(text))}`
    } catch {
      return `json:raw:${text}`
    }
  }
  return `json:${stableJson(value)}`
}

function canonicalTime(value: unknown): string {
  if (value instanceof Date) return `time:${value.getTime()}`
  if (typeof value === 'number' || typeof value === 'bigint') return `time:${canonicalNumber(value)}`
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return 'time:'
    if (/^-?\d+$/.test(text)) return `time:${BigInt(text).toString()}`
    // SQLite 的 datetime 文本通常是 UTC 但没有时区后缀；显式按 UTC 解析，
    // 避免服务器本地时区与 PG timestamptz 产生 8 小时假漂移。
    const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)
      ? `${text.replace(' ', 'T')}Z`
      : text
    const parsed = Date.parse(normalized)
    if (!Number.isNaN(parsed)) return `time:${parsed}`
    return `time:raw:${text}`
  }
  return `time:${String(value)}`
}

/** 把单列值归一化成可跨引擎比较的字符串。 */
export function canonicalCell(value: unknown, kind: ColumnKind): string {
  if (value === null || value === undefined) return 'null'
  if (kind === 'json') return canonicalJsonValue(value)
  if (kind === 'bytes') {
    const bytes = toBytes(value)
    if (bytes) return `bin:${bytes.toString('hex')}`
  }
  if (kind === 'number') {
    if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string') {
      return `num:${canonicalNumber(value)}`
    }
  }
  if (kind === 'boolean') {
    if (typeof value === 'boolean') return value ? 'bool:1' : 'bool:0'
    if (typeof value === 'number' || typeof value === 'bigint') return value === 0 || value === 0n ? 'bool:0' : 'bool:1'
    if (typeof value === 'string') {
      const text = value.toLowerCase()
      if (text === 't' || text === 'true' || text === '1') return 'bool:1'
      if (text === 'f' || text === 'false' || text === '0') return 'bool:0'
    }
  }
  if (kind === 'time') {
    return canonicalTime(value)
  }
  if (typeof value === 'object') return `json:${JSON.stringify(value)}`
  return `str:${String(value)}`
}

/** 单行归一化；列顺序固定，避免对象键顺序影响。 */
export function canonicalRow(row: readonly unknown[], columns: readonly string[], kinds: readonly ColumnKind[]): string {
  return JSON.stringify(
    columns.map((column, index) => [column, canonicalCell(row[index], kinds[index] ?? 'unknown')]),
  )
}

/**
 * 对结果集做顺序无关的校验和：先逐行哈希，再按哈希排序后聚合。
 * 这样 SQLite 与 PG 的物理返回顺序、分页顺序都不影响结果。
 */
export function checksumRows(
  rows: readonly (readonly unknown[])[],
  columns: readonly string[],
  kinds: readonly ColumnKind[],
): string {
  const rowHashes: string[] = []
  for (const row of rows) {
    rowHashes.push(createHash('sha256').update(canonicalRow(row, columns, kinds)).digest('hex'))
  }
  rowHashes.sort()
  const hash = createHash('sha256')
  for (const rowHash of rowHashes) hash.update(rowHash)
  return hash.digest('hex')
}

/** 返回列差异；SQLite 与 PG 列名大小写都按小写比较。 */
export function diffColumns(
  sqliteColumns: readonly string[],
  pgColumns: readonly string[],
): { missingInPg: string[]; missingInSqlite: string[] } {
  const sqlite = new Set(sqliteColumns.map((column) => column.toLowerCase()))
  const pg = new Set(pgColumns.map((column) => column.toLowerCase()))
  return {
    missingInPg: sqliteColumns.filter((column) => !pg.has(column.toLowerCase())),
    missingInSqlite: pgColumns.filter((column) => !sqlite.has(column.toLowerCase())),
  }
}
