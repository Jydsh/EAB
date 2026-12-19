/**
 * 回合成本账本（R3-1）。
 *
 * 口径：
 * 1. 模型单价存「微元 / 百万 token」；估算和记账都用整数微元，避免浮点累积误差；
 * 2. 单价为 0 表示未配置，不参与预算拦截，但仍写入 usage_records；
 * 3. usage_records 每次回合一行，金额由调用方按真实 usage 累计；
 * 4. usage_daily 继续是月度/日度聚合的唯一来源，记账时同步累加 cost_micros；
 * 5. agent_runs.spent_cost_micros 与账本同一口径，便于控制台按 run 对账。
 */
import { randomUUID } from 'node:crypto'
import type { Db } from '@eab/storage'

export interface ModelPrice {
  /** 输入单价（微元 / 百万 token）；0 表示未配置 */
  readonly inputMicrosPerMillion: number
  /** 输出单价（微元 / 百万 token）；0 表示未配置 */
  readonly outputMicrosPerMillion: number
  /** 价格版本：取模型行 updated_at，便于账本追溯当时单价 */
  readonly priceVersion: string | null
}

export interface UsageRecordInput {
  readonly companyId: string
  readonly userId?: string | null
  readonly deptId?: string | null
  readonly sessionId?: string | null
  readonly turnId?: string | null
  readonly runId?: string | null
  readonly parentRunId?: string | null
  readonly agentId?: string | null
  readonly modelId?: string | null
  readonly modelName?: string | null
  readonly provider?: string | null
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedTokens?: number
  readonly costMicros?: number
  readonly priceVersion?: string | null
  readonly source?: string
  readonly createdAt?: number
}

const EMPTY_PRICE: ModelPrice = {
  inputMicrosPerMillion: 0,
  outputMicrosPerMillion: 0,
  priceVersion: null,
}

/** 读取内置模型单价；插件模型没有 models 行时返回 0，表示未配置。 */
export function modelPriceOf(db: Db, companyId: string, modelId: string): ModelPrice {
  const row = db
    .prepare(
      `SELECT input_price_micros_per_million, output_price_micros_per_million, updated_at
         FROM models
        WHERE id = ? AND company_id = ? AND deleted_at IS NULL`,
    )
    .get(modelId, companyId) as
    | {
        input_price_micros_per_million: number | null
        output_price_micros_per_million: number | null
        updated_at: number | null
      }
    | undefined
  if (!row) return EMPTY_PRICE
  return {
    inputMicrosPerMillion: Math.max(0, Number(row.input_price_micros_per_million ?? 0) || 0),
    outputMicrosPerMillion: Math.max(0, Number(row.output_price_micros_per_million ?? 0) || 0),
    priceVersion: row.updated_at === null ? null : `model:${row.updated_at}`,
  }
}

/** 按 token 与单价估算成本；向上取整到微元，避免大量小额调用被抹成 0。 */
export function estimateCostMicros(
  inputTokens: number,
  outputTokens: number,
  price: Pick<ModelPrice, 'inputMicrosPerMillion' | 'outputMicrosPerMillion'>,
): number {
  const input = Math.max(0, Number(inputTokens) || 0)
  const output = Math.max(0, Number(outputTokens) || 0)
  const inputCost = Math.ceil((input * Math.max(0, price.inputMicrosPerMillion)) / 1_000_000)
  const outputCost = Math.ceil((output * Math.max(0, price.outputMicrosPerMillion)) / 1_000_000)
  return Math.max(0, inputCost + outputCost)
}

/** maxCost 以「元」配置；转成微元后与账本比较。 */
export function costYuanToMicros(yuan: number | null | undefined): number | null {
  if (yuan === null || yuan === undefined || !Number.isFinite(yuan) || yuan <= 0) return null
  return Math.ceil(yuan * 1_000_000)
}

/** 预估算力是否已经超过父回合成本上限；未配置 maxCost 或未配置单价时返回 false。 */
export function exceedsTurnCostBudget(input: {
  readonly spentCostMicros: number
  readonly estimatedCostMicros: number
  readonly maxCostMicros: number | null
}): boolean {
  if (input.maxCostMicros === null) return false
  return input.spentCostMicros + input.estimatedCostMicros > input.maxCostMicros
}

/** 写入一次 usage_records，并同步累加 usage_daily 的请求/token/成本。 */
export function recordTurnUsage(db: Db, input: UsageRecordInput): {
  readonly id: string
  readonly costMicros: number
} {
  const now = input.createdAt ?? Date.now()
  const day = new Date(now).toISOString().slice(0, 10)
  const inputTokens = Math.max(0, Math.trunc(Number(input.inputTokens) || 0))
  const outputTokens = Math.max(0, Math.trunc(Number(input.outputTokens) || 0))
  const cachedTokens = Math.max(0, Math.trunc(Number(input.cachedTokens) || 0))
  const costMicros = Math.max(0, Math.trunc(Number(input.costMicros) || 0))
  const id = `usage_${randomUUID()}`
  const source = String(input.source || 'chat').slice(0, 40)

  db.exec('BEGIN')
  try {
    db.prepare(
      `INSERT INTO usage_records
         (id, company_id, user_id, dept_id, session_id, turn_id, run_id, parent_run_id,
          agent_id, model_id, model_name, provider, input_tokens, output_tokens,
          cached_tokens, cost_micros, price_version, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.companyId,
      input.userId ?? null,
      input.deptId ?? null,
      input.sessionId ?? null,
      input.turnId ?? null,
      input.runId ?? null,
      input.parentRunId ?? null,
      input.agentId ?? null,
      input.modelId ?? null,
      input.modelName ?? null,
      input.provider ?? null,
      inputTokens,
      outputTokens,
      cachedTokens,
      costMicros,
      input.priceVersion ?? null,
      source,
      now,
    )

    if (input.userId) {
      db.prepare(
        `INSERT INTO usage_daily
           (company_id, user_id, day, requests, prompt_tokens, completion_tokens, cost_micros)
         VALUES (?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(company_id, user_id, day) DO UPDATE SET
           requests = requests + 1,
           prompt_tokens = prompt_tokens + excluded.prompt_tokens,
           completion_tokens = completion_tokens + excluded.completion_tokens,
           cost_micros = cost_micros + excluded.cost_micros`,
      ).run(input.companyId, input.userId, day, inputTokens, outputTokens, costMicros)
    }

    // 子 Agent 的 run 可能存在；根回合 run 结束时也允许补账，不依赖 run 状态。
    if (input.runId) {
      db.prepare('UPDATE agent_runs SET spent_cost_micros = spent_cost_micros + ? WHERE id = ?').run(
        costMicros,
        input.runId,
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return { id, costMicros }
}
