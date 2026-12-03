/**
 * P4g-2 统一异步关系仓储。
 *
 * 现有业务代码大量使用同步 `db.prepare(...).get/all/run`，PostgreSQL 驱动是异步的，
 * 所以不能直接把 `Db` 换成 `pg.Pool`。新仓储把“一条 SQL + 参数”收敛成
 * `query/execute/transaction` 三个异步方法：
 * - sqlite：包住现有 `DatabaseSync`，迁移期的默认实现；
 * - postgres：把 `?` 占位符转换为 `$n`，事务绑定单个连接。
 *
 * 这是一层新地基，不反向改变未迁移模块；每迁一个域，该域才显式改用本仓储。
 */
import type { Db } from '@eab/storage'

export type RelationalProvider = 'sqlite' | 'postgres'

export interface RelationalStore {
  readonly provider: RelationalProvider
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>
  execute(sql: string, params?: readonly unknown[]): Promise<{ changes: number }>
  transaction<T>(fn: (tx: RelationalStore) => Promise<T>): Promise<T>
}

export interface PgQueryable {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly unknown[] }>
}

export interface PgTransactionalPool extends PgQueryable {
  connect(): Promise<{
    query(text: string, values?: readonly unknown[]): Promise<{ rows: readonly unknown[] }>
    release(): void
  }>
  end(): Promise<void>
}

/**
 * PG 迁移回放会先把 `chat_sessions` / `chat_messages` 重命名为运行时物理表
 * `eab_chat_sessions` / `eab_chat_messages`，业务 SQL 仍沿用 SQLite 原表名。
 * 这里在 PG 执行前按标识符改写，保证工作任务与聊天仓储写同一张表。
 */
const PG_RUNTIME_TABLE_NAMES: Readonly<Record<string, string>> = {
  chat_sessions: 'eab_chat_sessions',
  chat_messages: 'eab_chat_messages',
}

export function toPgRuntimeTableNames(sql: string): string {
  let result = ''
  let quote: "'" | '"' | '`' | null = null
  let i = 0
  while (i < sql.length) {
    const char = sql[i] as string
    if (quote) {
      result += char
      if (char === quote) {
        if (sql[i + 1] === quote) {
          result += sql[i + 1] as string
          i += 2
          continue
        }
        quote = null
      } else if (char === '\\' && quote === "'" && i + 1 < sql.length) {
        result += sql[i + 1] as string
        i += 2
        continue
      }
      i += 1
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      result += char
      i += 1
      continue
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = i + 1
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end] as string)) end += 1
      const word = sql.slice(i, end)
      result += PG_RUNTIME_TABLE_NAMES[word] ?? word
      i = end
      continue
    }
    result += char
    i += 1
  }
  return result
}

/** 把 SQLite 的 `?` 占位符转成 PostgreSQL 的 `$1...$n`，跳过字符串/标识符内的问号。 */
export function toPgPlaceholders(sql: string): string {
  let index = 0
  let quote: "'" | '"' | '`' | null = null
  let result = ''
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i] as string
    if (quote) {
      result += char
      if (char === quote) {
        // SQL 的 '' / "" 是转义后的同一个引号，不结束字符串。
        if (sql[i + 1] === quote) {
          result += sql[i + 1]
          i += 1
        } else {
          quote = null
        }
      } else if (char === '\\' && quote === "'" && i + 1 < sql.length) {
        result += sql[i + 1]
        i += 1
      }
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      result += char
      continue
    }
    if (char === '?') {
      index += 1
      result += `$${index}`
      continue
    }
    result += char
  }
  return result
}

/**
 * SQLite 没有并发事务隔离：一个异步事务在 `await` 时会让出事件循环。
 * 用一条互斥队列把所有读写串行化，保证事务体不会被别的请求插进来。
 */
class AsyncMutex {
  private tail: Promise<void> = Promise.resolve()

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail
    let release!: () => void
    this.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

class SqliteTransactionStore implements RelationalStore {
  readonly provider = 'sqlite' as const

  constructor(private readonly db: Db) {}

  async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...(params as never[])) as T[]
  }

  async execute(sql: string, params: readonly unknown[] = []): Promise<{ changes: number }> {
    const result = this.db.prepare(sql).run(...(params as never[]))
    return { changes: Number(result.changes ?? 0) }
  }

  async transaction<T>(): Promise<T> {
    throw new Error('SQLite 事务不支持嵌套 transaction()')
  }
}

export class SqliteRelationalStore implements RelationalStore {
  readonly provider = 'sqlite' as const
  private readonly mutex: AsyncMutex

  constructor(
    private readonly db: Db,
    options: { mutex?: AsyncMutex } = {},
  ) {
    this.mutex = options.mutex ?? new AsyncMutex()
  }

  private async locked<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.mutex.run(async () => fn())
  }

  async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    return this.locked(() => new SqliteTransactionStore(this.db).query<T>(sql, params))
  }

  async execute(sql: string, params: readonly unknown[] = []): Promise<{ changes: number }> {
    return this.locked(() => new SqliteTransactionStore(this.db).execute(sql, params))
  }

  async transaction<T>(fn: (tx: RelationalStore) => Promise<T>): Promise<T> {
    return this.mutex.run(async () => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const result = await fn(new SqliteTransactionStore(this.db))
        this.db.exec('COMMIT')
        return result
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    })
  }
}

export class PostgresRelationalStore implements RelationalStore {
  readonly provider = 'postgres' as const

  constructor(private readonly pool: PgTransactionalPool) {}

  async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    const result = await this.pool.query(toPgPlaceholders(toPgRuntimeTableNames(sql)), params)
    return result.rows as T[]
  }

  async execute(sql: string, params: readonly unknown[] = []): Promise<{ changes: number }> {
    const result = await this.pool.query(toPgPlaceholders(toPgRuntimeTableNames(sql)), params)
    return { changes: Number((result as { rowCount?: number | null }).rowCount ?? 0) }
  }

  async transaction<T>(fn: (tx: RelationalStore) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    const tx: RelationalStore = {
      provider: 'postgres',
      query: async <R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) => {
        const result = await client.query(toPgPlaceholders(toPgRuntimeTableNames(sql)), params)
        return result.rows as R[]
      },
      execute: async (sql: string, params: readonly unknown[] = []) => {
        const result = await client.query(toPgPlaceholders(toPgRuntimeTableNames(sql)), params)
        return { changes: Number((result as { rowCount?: number | null }).rowCount ?? 0) }
      },
      transaction: async () => {
        throw new Error('PostgreSQL 事务不支持嵌套 transaction()')
      },
    }
    try {
      await client.query('BEGIN')
      const result = await fn(tx)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }
}

const sqliteStores = new WeakMap<Db, SqliteRelationalStore>()
let runtimeStore: RelationalStore | undefined

/** 运行时装配阶段设置当前仓储；未设置时所有域继续走 SQLite。 */
export function setRuntimeRelationalStore(store: RelationalStore | undefined): void {
  runtimeStore = store
}

/** 迁移期取仓储：生产已切 PG 时返回 PG，否则复用同一个 SQLite 异步包装。 */
export function relationalStoreFor(db: Db): RelationalStore {
  if (runtimeStore) return runtimeStore
  let store = sqliteStores.get(db)
  if (!store) {
    store = new SqliteRelationalStore(db)
    sqliteStores.set(db, store)
  }
  return store
}
