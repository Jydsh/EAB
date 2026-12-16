/**
 * 父进程侧的插件数据库代理。
 *
 * worker 只发 `eabSandboxDb` 请求行。父连接上先安装按公司裁剪的 TEMP VIEW，
 * 只把宿主需要的表/列暴露给 SQL；broker 再拒绝 CTE、schema 限定名、多语句、
 * FROM 逗号连接和白名单外的关系名，并用 EXPLAIN 拒绝写 opcode。写只允许
 * `companies.settings_json` 这一条，且写入的 company id 必须与 worker 自己的
 * 公司一致。真实表仍在同一连接里，SQL 层检查是视图名之外的第二道防线。
 */
import { mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from '@eab/storage'
import type { PluginDatabaseReadTable, PluginDatabaseWriteTarget } from './plugin-capabilities.js'

interface DbRpcRequest {
  eabSandboxDb?: unknown
  id?: unknown
  method?: unknown
  sql?: unknown
  params?: unknown
}

export interface PluginDbBrokerScope {
  readonly companyId: string
  readonly userId?: string | null
  /** 个人插件按调用者裁剪，公司插件保留公司范围。 */
  readonly scope: 'company' | 'user'
  /** 清单声明的读表；null 表示未声明 database，沿用旧的宿主读面。 */
  readonly databaseRead?: readonly PluginDatabaseReadTable[] | null
  /** 清单声明的写目标；null 表示未声明 database，沿用旧的设置写权限。 */
  readonly databaseWrite?: readonly PluginDatabaseWriteTarget[] | null
}

export interface PluginDbBroker {
  /** 处理一行 worker stdout；不是 DB 请求时返回 false。 */
  handle(line: string): boolean
  /** worker 退出后清理响应目录和只读连接。 */
  close(): void
}

type ViewFilter = 'id' | 'company_id' | 'user' | 'own_sessions'

interface SafeView {
  readonly name: string
  readonly filter: ViewFilter
  readonly columns?: readonly string[]
}

/**
 * 插件 host 真正需要的读面。这里按最小集列白名单，不把 secrets、密码哈希、
 * 审批、审计、计费、运行轨迹等宿主内部表暴露给插件。
 */
const SAFE_VIEWS: readonly SafeView[] = [
  { name: 'companies', filter: 'id' },
  {
    name: 'users',
    filter: 'company_id',
    // 渠道身份 JOIN 需要 id/name/部门；联系方式、登录账号、证件和密码不在读面。
    columns: ['id', 'company_id', 'dept_id', 'dept_path', 'name', 'title', 'status', 'avatar', 'created_at', 'updated_at', 'deleted_at'],
  },
  { name: 'chat_sessions', filter: 'user' },
  { name: 'chat_messages', filter: 'own_sessions' },
  { name: 'chat_session_summaries', filter: 'own_sessions' },
  { name: 'channel_configs', filter: 'company_id' },
  { name: 'channel_identities', filter: 'company_id' },
  { name: 'model_providers', filter: 'company_id' },
  { name: 'models', filter: 'company_id' },
  { name: 'plugin_user_installs', filter: 'user' },
  { name: 'plugin_company_installs', filter: 'company_id' },
  { name: 'plugin_states', filter: 'company_id' },
  { name: 'plugin_events', filter: 'company_id' },
]

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function encode(value: unknown): unknown {
  if (typeof value === 'bigint') return { __eabType: 'BigInt', value: value.toString() }
  if (Buffer.isBuffer(value)) return { __eabType: 'Buffer', base64: value.toString('base64') }
  if (Array.isArray(value)) return value.map(encode)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = encode(item)
    return out
  }
  return value
}

function relationNames(sql: string): string[] {
  const names: string[] = []
  const re = /\b(?:from|join)\s+(?:"([^"]+)"|'([^']+)'|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][\w$]*))/gi
  for (const match of sql.matchAll(re)) {
    const name = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]
    if (name) names.push(name)
  }
  return names
}

function skipSpace(sql: string, index: number): number {
  let i = index
  while (i < sql.length && /\s/.test(sql[i]!)) i += 1
  return i
}

function readIdentifier(sql: string, index: number): { name: string; end: number } | null {
  const first = sql[index]
  if (!first) return null
  if (first === '"' || first === '`' || first === '[') {
    const close = first === '[' ? ']' : first
    const parts: string[] = []
    let i = index + 1
    while (i < sql.length) {
      const ch = sql[i]!
      if (ch === close) {
        if (close !== ']' && sql[i + 1] === close) {
          parts.push(close)
          i += 2
          continue
        }
        return { name: parts.join(''), end: i + 1 }
      }
      parts.push(ch)
      i += 1
    }
    return null
  }
  const match = /^[A-Za-z_][\w$]*/.exec(sql.slice(index))
  return match ? { name: match[0], end: index + match[0].length } : null
}

function skipBalancedParens(sql: string, index: number): number {
  if (sql[index] !== '(') return index
  let depth = 0
  let i = index
  while (i < sql.length) {
    const ch = sql[i]!
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch
      i += 1
      while (i < sql.length) {
        if (sql[i] === close) {
          if (close !== ']' && sql[i + 1] === close) {
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i + 1
    }
    i += 1
  }
  return i
}

/** 读取 `WITH [RECURSIVE] name [(cols)] AS [MATERIALIZED] (...)` 里的 CTE 名和查询体范围。 */
function cteParts(sql: string): {
  names: string[]
  bodies: Array<{ start: number; end: number }>
  tailStart: number
  parsed: boolean
} {
  let i = skipSpace(sql, 0)
  if (!/^WITH\b/i.test(sql.slice(i))) return { names: [], bodies: [], tailStart: 0, parsed: false }
  i += 4
  i = skipSpace(sql, i)
  if (/^RECURSIVE\b/i.test(sql.slice(i))) i += 9
  const names: string[] = []
  const bodies: Array<{ start: number; end: number }> = []
  let parsed = false
  while (i < sql.length) {
    i = skipSpace(sql, i)
    const ident = readIdentifier(sql, i)
    if (!ident) break
    names.push(ident.name)
    i = skipSpace(sql, ident.end)
    if (sql[i] === '(') i = skipSpace(sql, skipBalancedParens(sql, i))
    if (/^AS\b/i.test(sql.slice(i))) i += 2
    i = skipSpace(sql, i)
    const materialized = /^(?:NOT\s+)?MATERIALIZED\b/i.exec(sql.slice(i))
    if (materialized) i += materialized[0].length
    i = skipSpace(sql, i)
    if (sql[i] !== '(') break
    const close = skipBalancedParens(sql, i)
    bodies.push({ start: i + 1, end: Math.max(i + 1, close - 1) })
    parsed = true
    i = skipSpace(sql, close)
    if (sql[i] !== ',') break
    i += 1
  }
  return { names, bodies, tailStart: i, parsed }
}

function readOnlyPlan(db: Db, sql: string): boolean {
  const rows = db.prepare(`EXPLAIN ${sql}`).all() as Array<{ opcode?: unknown }>
  return !rows.some((row) => {
    const opcode = String(row?.opcode || '')
    return /^(OpenWrite|Insert|Delete|Update|VUpdate|CreateBtree|Destroy|Clear)$/i.test(opcode)
  })
}

function installScopedViews(db: Db, scope: PluginDbBrokerScope, allowed: Set<string>): void {
  const columnsByTable = new Map<string, readonly string[]>()
  const columnsOf = (name: string): readonly string[] => {
    if (columnsByTable.has(name)) return columnsByTable.get(name) || []
    const rows = db
      .prepare(`PRAGMA main.table_info(${quoteIdent(name)})`)
      .all() as Array<{ name?: unknown }>
    const columns = rows.map((row) => String(row.name || '')).filter(Boolean)
    columnsByTable.set(name, columns)
    return columns
  }
  const companyWhere = `"company_id" = ${sqlString(scope.companyId)}`
  const userWhere = `"user_id" = ${sqlString(scope.userId || '')}`
  const ownSessionsWhere =
    `${companyWhere} AND "session_id" IN (SELECT "id" FROM main."chat_sessions" WHERE ${companyWhere} AND ${userWhere})`

  for (const view of SAFE_VIEWS) {
    if (scope.databaseRead && !scope.databaseRead.includes(view.name as PluginDatabaseReadTable)) continue
    const actualColumns = columnsOf(view.name)
    if (!actualColumns.length) continue
    const columns = view.columns
      ? view.columns.filter((name) => actualColumns.includes(name))
      : actualColumns
    if (!columns.length) continue
    let where: string
    if (view.filter === 'id') {
      where = `"id" = ${sqlString(scope.companyId)}`
    } else if (view.filter === 'user' && scope.scope === 'user') {
      if (!actualColumns.includes('user_id')) continue
      where = `${companyWhere} AND ${userWhere}`
    } else if (view.filter === 'own_sessions' && scope.scope === 'user') {
      if (!actualColumns.includes('session_id') || !columnsOf('chat_sessions').includes('user_id')) continue
      where = ownSessionsWhere
    } else {
      where = companyWhere
    }
    const select = columns.map((name) => quoteIdent(name)).join(', ')
    db.exec(
      `CREATE TEMP VIEW ${quoteIdent(view.name)} AS SELECT ${select} FROM main.${quoteIdent(view.name)} WHERE ${where}`,
    )
    allowed.add(view.name)
  }
}

function fromClauseHasComma(sql: string): boolean {
  const from = /\bFROM\b/gi
  for (const match of sql.matchAll(from)) {
    let depth = 0
    let quote = ''
    for (let i = (match.index || 0) + match[0].length; i < sql.length; i += 1) {
      const ch = sql[i]!
      if (quote) {
        if (ch === quote) quote = ''
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
      if (ch === '(') depth += 1
      else if (ch === ')') depth = Math.max(0, depth - 1)
      else if (depth === 0 && ch === ',') return true
      else if (depth === 0) {
        const rest = sql.slice(i)
        if (/^(WHERE|GROUP|ORDER|LIMIT|UNION|EXCEPT|INTERSECT|HAVING|WINDOW|RETURNING)\b/i.test(rest)) break
      }
    }
  }
  return false
}

function allowedRead(sql: string, allowed: Set<string>): boolean {
  const flat = sql.replace(/\s+/g, ' ').trim().replace(/;$/, '')
  if (!/^(SELECT|WITH)\b/i.test(flat)) return false
  if (/--|\/\*|\*\/|;/.test(flat)) return false
  // 不允许限定 schema：真实库只能通过按公司裁剪的 TEMP VIEW 访问。
  if (/\b(?:main|temp|sqlite_schema|sqlite_master|sqlite_temp_master)\b/i.test(flat)) return false
  const isCte = /^WITH\b/i.test(flat)
  const cte = isCte ? cteParts(flat) : null
  if (cte) {
    // CTE 解析失败就拒绝；每个 CTE 查询体单独检查 FROM 顶层逗号，避免把
    // `WITH a AS (...), b AS (...)` 的 CTE 分隔逗号误判成 FROM 逗号。
    if (!cte.parsed) return false
    for (const body of cte.bodies) {
      if (fromClauseHasComma(flat.slice(body.start, body.end))) return false
    }
    if (fromClauseHasComma(flat.slice(cte.tailStart))) return false
  } else if (fromClauseHasComma(flat)) {
    return false
  }
  // CTE 别名只是查询内名字；底层 FROM/JOIN 关系仍必须命中白名单。
  const names = new Set([...allowed, ...(cte?.names || [])])
  for (const name of relationNames(flat)) {
    if (!names.has(name)) return false
  }
  return true
}

function allowedWrite(sql: string, method: string, params: unknown[], scope: PluginDbBrokerScope): boolean {
  if (scope.databaseWrite && !scope.databaseWrite.includes('companies.settings_json')) return false
  const flat = sql.replace(/\s+/g, ' ').trim().replace(/;$/, '')
  if (!/^UPDATE companies SET settings_json = \? WHERE id = \?$/i.test(flat)) return false
  if (method !== 'run') return false
  return params.length === 2 && typeof params[1] === 'string' && params[1] === scope.companyId
}

export function createPluginDbBroker(
  db: Db,
  rpcDir: string,
  scope: PluginDbBrokerScope,
): PluginDbBroker {
  if (scope.scope === 'user' && !scope.userId) {
    throw new Error('个人插件数据库代理缺少 userId')
  }
  mkdirSync(rpcDir, { recursive: true })
  const allowed = new Set<string>()
  installScopedViews(db, scope, allowed)
  let closed = false
  return {
    handle(line: string): boolean {
      if (!line.startsWith('{"eabSandboxDb"')) return false
      let request: DbRpcRequest
      try {
        request = JSON.parse(line) as DbRpcRequest
      } catch {
        return false
      }
      if (request.eabSandboxDb !== true || typeof request.id !== 'string') return false
      if (!/^[a-zA-Z0-9._-]{1,120}$/.test(request.id)) return false
      const path = join(rpcDir, `${request.id}.json`)
      const params = Array.isArray(request.params) ? request.params : []
      const method = String(request.method || '')
      const sql = String(request.sql || '')
      let payload: Record<string, unknown>
      try {
        const flat = sql.replace(/\s+/g, ' ').trim().replace(/;$/, '')
        if (/^(SELECT|WITH)\b/i.test(flat)) {
          if ((method !== 'all' && method !== 'get') || !allowedRead(flat, allowed)) {
            payload = { ok: false, error: { code: 'EAB_PLUGIN_DB_DENIED', message: '插件数据库代理拒绝该读查询' } }
          } else if (!readOnlyPlan(db, flat)) {
            payload = { ok: false, error: { code: 'EAB_PLUGIN_DB_DENIED', message: '插件数据库代理只允许只读查询' } }
          } else {
            const statement = db.prepare(flat)
            const result = (statement as unknown as Record<string, (...values: unknown[]) => unknown>)[method](...params)
            payload = { ok: true, result: encode(result) }
          }
        } else if (allowedWrite(flat, method, params, scope)) {
          const statement = db.prepare('UPDATE main."companies" SET settings_json = ? WHERE id = ?')
          const result = (statement as unknown as Record<string, (...values: unknown[]) => unknown>)[method](...params)
          payload = { ok: true, result: encode(result) }
        } else {
          payload = { ok: false, error: { code: 'EAB_PLUGIN_DB_DENIED', message: '插件数据库代理只允许读查询和宿主设置更新' } }
        }
      } catch (error) {
        const value = error as { message?: unknown; code?: unknown }
        payload = {
          ok: false,
          error: { code: String(value?.code || 'EAB_PLUGIN_DB_RPC'), message: String(value?.message || error) },
        }
      }
      if (closed) return true
      try {
        const temp = `${path}.tmp`
        writeFileSync(temp, JSON.stringify(payload), 'utf8')
        renameSync(temp, path)
      } catch {
        // 目录被清理或 worker 已退出；不能让父进程因此崩掉。
      }
      // 响应只给当前 worker 读一次；保留 10 秒足够跨过进程调度。
      setTimeout(() => {
        try { unlinkSync(path) } catch { /* 已删除 */ }
      }, 10_000).unref()
      return true
    },
    close(): void {
      if (closed) return
      closed = true
      try { rmSync(rpcDir, { recursive: true, force: true }) } catch { /* 可能已被系统清理 */ }
    },
  }
}
