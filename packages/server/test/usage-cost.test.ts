import { describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '@eab/storage'
import { EC } from '@eab/domain'
import { assertChatQuota, dayNow, formatCostMicros, loadQuota, monthNow } from '../src/billing/quota.js'
import {
  costYuanToMicros,
  estimateCostMicros,
  exceedsTurnCostBudget,
  modelPriceOf,
  recordTurnUsage,
} from '../src/billing/usage-cost.js'

function dbWithModel() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.prepare("INSERT INTO companies (id, name, slug, created_at) VALUES ('c1', '甲公司', 'acme', 1)").run()
  db.prepare(
    `INSERT INTO model_providers (id, company_id, kind, name, base_url, created_at, updated_at)
     VALUES ('p1', 'c1', 'openai_compatible', '本地模型', 'http://127.0.0.1/v1', 1, 1)`,
  ).run()
  db.prepare(
    `INSERT INTO models
       (id, company_id, provider_id, name, model_key, tags, capabilities, endpoint_kind, priority,
        enabled, input_price_micros_per_million, output_price_micros_per_million, created_at, updated_at)
     VALUES ('m1', 'c1', 'p1', '测试模型', 'test-model', '["chat"]', '["chat"]', 'chat', 10,
             1, 3000000, 6000000, 1, 12345)`,
  ).run()
  return db
}

function userQuota(db: ReturnType<typeof dbWithModel>, monthlyCostMicros: number | null, dailyCostMicros: number | null) {
  db.prepare(
    `INSERT INTO usage_quotas
       (company_id, scope_type, scope_id, monthly_requests, monthly_tokens,
        monthly_cost_micros, daily_cost_micros, mode, enabled, updated_at)
     VALUES ('c1', 'company', 'c1', NULL, NULL, ?, ?, 'hard', 1, ?)`,
  ).run(monthlyCostMicros, dailyCostMicros, Date.now())
}

describe('成本估算与记账', () => {
  it('按微元/百万 token 估算，成本向上取整', () => {
    const price = { inputMicrosPerMillion: 3_000_000, outputMicrosPerMillion: 6_000_000 }
    expect(estimateCostMicros(1000, 500, price)).toBe(6_000)
    expect(estimateCostMicros(1, 1, { inputMicrosPerMillion: 1, outputMicrosPerMillion: 1 })).toBe(2)
    expect(estimateCostMicros(10, 10, { inputMicrosPerMillion: 0, outputMicrosPerMillion: 0 })).toBe(0)
  })

  it('maxCost 以元配置，转微元后比较', () => {
    expect(costYuanToMicros(0)).toBeNull()
    expect(costYuanToMicros(-1)).toBeNull()
    expect(costYuanToMicros(0.05)).toBe(50_000)
    expect(exceedsTurnCostBudget({ spentCostMicros: 40_000, estimatedCostMicros: 20_000, maxCostMicros: 50_000 })).toBe(true)
    expect(exceedsTurnCostBudget({ spentCostMicros: 30_000, estimatedCostMicros: 20_000, maxCostMicros: 50_000 })).toBe(false)
    expect(exceedsTurnCostBudget({ spentCostMicros: 999_999, estimatedCostMicros: 1, maxCostMicros: null })).toBe(false)
  })

  it('模型单价从 models 行读取，未配置时返回 0', () => {
    const db = dbWithModel()
    expect(modelPriceOf(db, 'c1', 'm1')).toMatchObject({
      inputMicrosPerMillion: 3_000_000,
      outputMicrosPerMillion: 6_000_000,
      priceVersion: 'model:12345',
    })
    expect(modelPriceOf(db, 'c1', 'plugin:missing')).toMatchObject({
      inputMicrosPerMillion: 0,
      outputMicrosPerMillion: 0,
      priceVersion: null,
    })
  })

  it('记账同时写 usage_records、usage_daily 与 run 成本', () => {
    const db = dbWithModel()
    const result = recordTurnUsage(db, {
      companyId: 'c1',
      userId: 'u1',
      sessionId: 's1',
      turnId: 't1',
      modelId: 'm1',
      modelName: '测试模型',
      inputTokens: 1000,
      outputTokens: 500,
      costMicros: 6_000,
      priceVersion: 'model:12345',
      source: 'chat',
    })
    expect(result.costMicros).toBe(6_000)
    const record = db.prepare('SELECT * FROM usage_records WHERE id = ?').get(result.id) as Record<string, unknown>
    expect(record).toMatchObject({
      user_id: 'u1',
      model_id: 'm1',
      input_tokens: 1000,
      output_tokens: 500,
      cost_micros: 6_000,
      price_version: 'model:12345',
    })
    const daily = db
      .prepare('SELECT requests, prompt_tokens, completion_tokens, cost_micros FROM usage_daily')
      .get() as Record<string, number>
    expect(daily).toMatchObject({ requests: 1, prompt_tokens: 1000, completion_tokens: 500, cost_micros: 6_000 })
  })

  it('月度成本与公司日成本都能硬拦截', () => {
    const db = dbWithModel()
    const month = monthNow()
    const day = dayNow()
    db.prepare(
      `INSERT INTO usage_daily (company_id, user_id, day, requests, prompt_tokens, completion_tokens, cost_micros)
       VALUES ('c1', 'u1', ?, 1, 10, 10, 5000000)`,
    ).run(day)
    userQuota(db, 4_000_000, 4_000_000)
    expect(loadQuota(db, 'c1', 'company', 'c1')).toMatchObject({
      costMicros: 4_000_000,
      dailyCostMicros: 4_000_000,
    })
    let caught: unknown
    try {
      assertChatQuota(db, {
        companyId: 'c1',
        userId: 'u1',
        deptId: 'd1',
        deptPath: '/c1/d1/',
        month,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as { code?: string }).code).toBe(EC.QUOTA_EXCEEDED)
    expect((caught as { details?: { metric?: string; used?: number; limit?: number } }).details).toMatchObject({
      metric: 'cost',
      used: 5_000_000,
      limit: 4_000_000,
    })
    expect(formatCostMicros(5_000_000)).toBe('¥5.00')
  })

  it('月度成本未超但公司日成本已满时按日额拦截', () => {
    const db = dbWithModel()
    const day = dayNow()
    db.prepare(
      `INSERT INTO usage_daily (company_id, user_id, day, requests, prompt_tokens, completion_tokens, cost_micros)
       VALUES ('c1', 'u1', ?, 1, 10, 10, 3000000)`,
    ).run(day)
    userQuota(db, 10_000_000, 2_000_000)
    let caught: unknown
    try {
      assertChatQuota(db, {
        companyId: 'c1',
        userId: 'u1',
        deptId: 'd1',
        deptPath: '/c1/d1/',
        month: monthNow(),
      })
    } catch (error) {
      caught = error
    }
    expect((caught as { details?: { metric?: string } }).details).toMatchObject({ metric: 'daily_cost' })
  })
})
