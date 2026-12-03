/**
 * `chat_write_intents` 的 PostgreSQL 追平 worker（P4c-2a）。
 *
 * 单实例先使用简单轮询；intent 必须是幂等的，多实例重复消费也不会写重复数据。
 */
import type { Db } from '@eab/storage'
import type { ChatStore } from './chat-store.js'
import type { ChatWriteIntent } from './chat-tx-outbox.js'

interface IntentRow {
  readonly seq: number
  readonly kind: string
  readonly payload_json: string
  readonly attempts: number
}

export interface ChatIntentFlusherOptions {
  readonly batchSize?: number
  readonly intervalMs?: number
  readonly maxBackoffMs?: number
  readonly onError?: (error: Error, intent: ChatWriteIntent) => void
  /** 单条 intent 应用成功；用于刷新主写健康度。 */
  readonly onApplied?: (intent: ChatWriteIntent) => void
}

export interface ChatIntentMetrics {
  readonly pending: number
  readonly failed: number
  readonly oldestAgeMs: number
}

export class ChatIntentFlusher {
  private timer?: NodeJS.Timeout
  private current?: Promise<number>
  private stopped = false

  constructor(
    private readonly db: Db,
    private readonly store: ChatStore,
    private readonly options: ChatIntentFlusherOptions = {},
  ) {}

  start(): void {
    if (this.timer) return
    this.stopped = false
    const intervalMs = this.options.intervalMs ?? 250
    this.timer = setInterval(() => {
      void this.flush()
    }, intervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    await this.current?.catch(() => undefined)
  }

  /** 串行执行，避免同一进程内两个批次重复处理相同 intent。 */
  async flush(): Promise<number> {
    if (this.stopped) return 0
    if (this.current) return this.current
    this.current = this.flushOnce().finally(() => {
      this.current = undefined
    })
    return this.current
  }

  async flushOnce(now = Date.now()): Promise<number> {
    const batchSize = this.options.batchSize ?? 50
    const rows = this.db
      .prepare(
        `SELECT seq, kind, payload_json, attempts
           FROM chat_write_intents
          WHERE next_attempt_at <= ?
          ORDER BY seq ASC
          LIMIT ?`,
      )
      .all(now, batchSize) as unknown as IntentRow[]
    let applied = 0
    for (const row of rows) {
      let intent: ChatWriteIntent
      try {
        intent = JSON.parse(row.payload_json) as ChatWriteIntent
      } catch (error) {
        this.fail(row, new Error(`intent JSON 解析失败：${(error as Error).message}`), now)
        continue
      }
      try {
        await this.apply(intent)
        this.db.prepare('DELETE FROM chat_write_intents WHERE seq = ?').run(row.seq)
        applied += 1
        this.options.onApplied?.(intent)
      } catch (error) {
        this.fail(row, error as Error, now, intent)
      }
    }
    return applied
  }

  private async apply(intent: ChatWriteIntent): Promise<void> {
    switch (intent.kind) {
      case 'upsertSession':
        await this.store.upsertSession(intent.record)
        return
      case 'upsertMessage':
        await this.store.upsertMessage(intent.record)
        return
      case 'deleteMessage':
        await this.store.deleteMessage(intent.id, intent.sessionId ?? undefined)
        return
      case 'deleteMessagesBySession':
        await this.store.deleteMessagesBySession(intent.sessionId)
        return
      case 'deleteSessions':
        for (const id of intent.ids) await this.store.hardDeleteSession(id)
        return
      default: {
        const never: never = intent
        throw new Error(`未知 chat intent：${String(never)}`)
      }
    }
  }

  private fail(row: IntentRow, error: Error, now: number, intent?: ChatWriteIntent): void {
    const attempts = Number(row.attempts) + 1
    const maxBackoffMs = this.options.maxBackoffMs ?? 5_000
    const delay = Math.min(250 * 2 ** Math.min(attempts, 5), maxBackoffMs)
    this.db
      .prepare(
        `UPDATE chat_write_intents
            SET attempts = ?, next_attempt_at = ?, last_error = ?
          WHERE seq = ?`,
      )
      .run(attempts, now + delay, String(error.message).slice(0, 500), row.seq)
    if (intent) {
      this.options.onError?.(error, intent)
      return
    }
    try {
      this.options.onError?.(error, JSON.parse(row.payload_json) as ChatWriteIntent)
    } catch {
      // 坏 JSON 只记录 last_error，不因为回调再抛一次。
    }
  }

  metrics(now = Date.now()): ChatIntentMetrics {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS pending,
                COALESCE(SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END), 0) AS failed,
                MIN(created_at) AS oldest
           FROM chat_write_intents`,
      )
      .get() as { pending?: unknown; failed?: unknown; oldest?: unknown } | undefined
    return {
      pending: Number(row?.pending ?? 0),
      failed: Number(row?.failed ?? 0),
      oldestAgeMs: row?.oldest == null ? 0 : Math.max(0, now - Number(row.oldest)),
    }
  }
}
