import { describe, expect, it } from 'vitest'
import { SC } from '@eab/domain'
import { migrate, openDatabase } from '@eab/storage'
import { listPluginModels, registerPluginAdapter } from '../src/plugin/plugin-models.js'
import { runAgentTurn } from '../src/routes/chat.js'
import { breakerKey, runtimeBreaker } from '../src/runtime/breaker-registry.js'

const COMPANY = 'runtime-budget-test-company'

function actor() {
  return {
    subject: {
      companyId: COMPANY,
      userId: 'u1',
      status: 'active',
      deptId: 'd1',
      deptPath: '/d1',
      deptChain: [],
      roles: [],
      scopes: new Set(Object.values(SC)),
    },
    person: {
      id: 'u1',
      name: '测试员工',
      title: null,
      deptId: 'd1',
      deptPath: '/d1',
      deptName: '测试部门',
      companyId: COMPANY,
      companyName: '测试公司',
    },
  } as any
}

function deps() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  return { db, config: { dbPath: ':memory:' }, companyId: COMPANY } as any
}

async function waitForModel(modelId: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline && !listPluginModels(COMPANY).some((model) => model.id === modelId)) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function usageAdapter() {
  return {
    listModels: async () => [{ id: 'budget-model', name: '预算模型', tags: ['chat'] }],
    async *stream() {
      yield { type: 'text-delta', text: '这是一段已经生成的正文。' }
      yield { type: 'usage', usage: { inputTokens: 5_000, outputTokens: 1_000 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function slowAdapter() {
  return {
    listModels: async () => [{ id: 'slow-model', name: '慢模型', tags: ['chat'] }],
    async *stream() {
      await new Promise((resolve) => setTimeout(resolve, 1_300))
      yield { type: 'text-delta', text: '终于返回。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function slowToolCallAdapter() {
  return {
    listModels: async () => [{ id: 'slow-tool-model', name: '慢工具模型', tags: ['chat'] }],
    async *stream() {
      await new Promise((resolve) => setTimeout(resolve, 2_600))
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: 'call_math_1',
        name: 'math.eval',
        argumentsDelta: JSON.stringify({ expression: '1+1' }),
      }
      yield { type: 'finish', reason: { kind: 'tool_calls' } }
    },
  }
}

describe('父回合 Token 预算', () => {
  it('超过显式 maxTotalTokens 时给出明确预算停止，而不是继续下一轮', async () => {
    const d = deps()
    const modelId = 'plugin:runtime-budget-route:budget-model'
    const registration = registerPluginAdapter(COMPANY, 'runtime-budget-plugin', ['runtime-budget-route'], usageAdapter())
    await waitForModel(modelId)

    try {
      runtimeBreaker.reset(breakerKey.model(modelId))
      const result = await runAgentTurn({
        deps: d,
        actor: actor(),
        modelId,
        messages: [{ role: 'user', content: '你好' }],
        maxTotalTokens: 1_000,
        emit: () => {},
      })

      expect(result?.budgetStop?.reason).toBe('tokens')
      expect(result?.partial).toBe(true)
      expect(result?.runtimePolicy?.maxTokens).toBe(1_000)
      expect(result?.text).toContain('达到本任务 token 上限')
    } finally {
      runtimeBreaker.reset(breakerKey.model(modelId))
      registration.dispose()
      d.db.close()
    }
  })

  it('模型首 Token 超过首字阈值时由插件通道中止，并报明确原因而不是一直空白', async () => {
    const d = deps()
    // 首字阈值 800ms、模拟延迟 1300ms：这条验的是「首字超时会硬中止」。
    // 以前这里靠 waiting_model 状态断言，但状态提示走 1 秒一次的进度钟，
    // 首字阈值必须小于进度钟才会先提示——CI 机器一抖动就变成竞态，改成验中止结果。
    d.config = { dbPath: ':memory:', chatFirstTokenMs: 800, chatNoProgressMs: 60_000 }
    const modelId = 'plugin:runtime-slow-route:slow-model'
    const registration = registerPluginAdapter(COMPANY, 'runtime-slow-plugin', ['runtime-slow-route'], slowAdapter())
    await waitForModel(modelId)

    try {
      runtimeBreaker.reset(breakerKey.model(modelId))
      await expect(
        runAgentTurn({
          deps: d,
          actor: actor(),
          modelId,
          messages: [{ role: 'user', content: '慢慢回答' }],
          maxRounds: 1,
          emit: () => {},
        }),
      ).rejects.toMatchObject({ code: 'EAB_UPSTREAM', message: expect.stringContaining('首字') })
    } finally {
      runtimeBreaker.reset(breakerKey.model(modelId))
      registration.dispose()
      d.db.close()
    }
  }, 20_000)

  it('调用前粗估已超过显式 token 上限时，不发起模型调用', async () => {
    const d = deps()
    const modelId = 'plugin:runtime-pre-call-guard:counting-model'
    const counter = { calls: 0 }
    const registration = registerPluginAdapter(COMPANY, 'runtime-pre-call-plugin', ['runtime-pre-call-guard'], {
      listModels: async () => [{ id: 'counting-model', name: '计数模型', tags: ['chat'] }],
      async *stream() {
        counter.calls += 1
        yield { type: 'text-delta', text: '不应该被调用。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    await waitForModel(modelId)

    try {
      runtimeBreaker.reset(breakerKey.model(modelId))
      const result = await runAgentTurn({
        deps: d,
        actor: actor(),
        modelId,
        messages: [{ role: 'user', content: '这段文字连同系统提示应该已经超过十个 token 的粗估。' }],
        maxRounds: 2,
        maxTotalTokens: 10,
        emit: () => {},
      })

      expect(counter.calls).toBe(0)
      expect(result?.budgetStop?.reason).toBe('tokens')
    } finally {
      runtimeBreaker.reset(breakerKey.model(modelId))
      registration.dispose()
      d.db.close()
    }
  })

  it('无进展达到 2 倍阈值时停止并标明 no_progress，而不是继续等下一轮', async () => {
    const d = deps()
    d.config = { dbPath: ':memory:', chatFirstTokenMs: 5_000, chatNoProgressMs: 500 }
    const modelId = 'plugin:runtime-no-progress-route:slow-tool-model'
    const registration = registerPluginAdapter(
      COMPANY,
      'runtime-no-progress-plugin',
      ['runtime-no-progress-route'],
      slowToolCallAdapter(),
    )
    await waitForModel(modelId)

    try {
      runtimeBreaker.reset(breakerKey.model(modelId))
      const statuses: string[] = []
      const result = await runAgentTurn({
        deps: d,
        actor: actor(),
        modelId,
        messages: [{ role: 'user', content: '慢慢回答' }],
        maxRounds: 3,
        emit: (event) => {
          if (event.type === 'status') statuses.push(`${event.state}:${event.text}`)
        },
      })

      expect(statuses.some((item) => item.startsWith('waiting_model:'))).toBe(true)
      expect(result?.stopReason).toBe('no_progress')
      expect(result?.partial).toBe(true)
      expect(result?.text).toContain('长时间没有新的进展')
    } finally {
      runtimeBreaker.reset(breakerKey.model(modelId))
      registration.dispose()
      d.db.close()
    }
  })
})
