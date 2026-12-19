import { beforeEach, describe, expect, it } from 'vitest'
import { SC } from '@eab/domain'
import { migrate, openDatabase } from '@eab/storage'
import { isModelHealthy, preferredModelId, sortModelsForChat } from '../src/model/model-health.js'
import { listPluginModels, registerPluginAdapter } from '../src/plugin/plugin-models.js'
import { modelFailoverNotice, runAgentTurn, shouldPersistFailoverModel } from '../src/routes/chat.js'
import { breakerKey, runtimeBreaker } from '../src/runtime/breaker-registry.js'

const COMPANY = 'failover-test-company'

beforeEach(() => {
  // 熔断是进程级单例；单测之间必须隔离，否则前一个用例的失败会污染后一个。
  runtimeBreaker.reset()
})

function pluginId(provider: string, model: string): string {
  return `plugin:${encodeURIComponent(provider)}:${encodeURIComponent(model)}`
}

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
  return {
    db,
    config: { dbPath: ':memory:' },
    companyId: COMPANY,
  } as any
}

async function waitForModels(): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline && listPluginModels(COMPANY).length < 2) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function makeAdapter(mode: 'recover' | 'all-fail') {
  return {
    listModels: async () => [
      { id: 'bad', name: '坏模型', tags: ['chat'] },
      { id: 'good', name: '接替模型', tags: ['chat'] },
    ],
    async *stream(options: Record<string, unknown>) {
      const model = String(options.model ?? '')
      if (model === 'bad') {
        // 先吐一点内容再失败，验证渠道的缓冲模式不会把半截回答留下。
        yield { type: 'text-delta', text: '半截回答' }
        throw new Error('上游 503')
      }
      if (mode === 'all-fail') throw new Error('上游超时')
      yield { type: 'text-delta', text: '接替回答' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

describe('对话模型故障转移', () => {
  it('首选模型失败后切换到仍有权限的备用模型，丢弃半截输出', async () => {
    const d = deps()
    const registration = registerPluginAdapter(COMPANY, 'failover-plugin', ['failover-route'], makeAdapter('recover'))
    const badId = pluginId('failover-route', 'bad')
    const goodId = pluginId('failover-route', 'good')
    await waitForModels()
    const emitted: string[] = []
    const events: Array<{ fromModelId: string; toModelId: string }> = []

    try {
      const result = await runAgentTurn({
        deps: d,
        actor: actor(),
        modelId: badId,
        fallbackModelIds: [goodId],
        bufferModelEvents: true,
        messages: [{ role: 'user', content: '你好' }],
        emit: (event) => {
          if (event.type === 'content') emitted.push(event.text)
        },
        onModelFailover: (change) => events.push(change),
      })

      expect(result?.text).toBe('接替回答')
      expect(result?.usedModelId).toBe(goodId)
      expect(result?.fallbackFromModelId).toBe(badId)
      expect(emitted).toEqual(['接替回答'])
      expect(events).toHaveLength(1)
      expect(events[0]?.toModelId).toBe(goodId)
      expect(isModelHealthy(COMPANY, badId)).toBe(false)
      expect(isModelHealthy(COMPANY, goodId)).toBe(true)
      // 下一轮自动模式应直接走刚刚接替成功的模型，而不是再撞一遍坏模型。
      expect(preferredModelId(COMPANY)).toBe(goodId)
      expect(sortModelsForChat(COMPANY, [{ id: badId }, { id: goodId }]).map((model) => model.id))
        .toEqual([goodId, badId])
    } finally {
      registration.dispose()
      d.db.close()
    }
  })

  it('连续三轮瞬时失败后打开模型熔断，下一轮不再继续撞同一个上游', async () => {
    const d = deps()
    const registration = registerPluginAdapter(COMPANY, 'failover-circuit', ['failover-circuit'], makeAdapter('all-fail'))
    const badId = pluginId('failover-circuit', 'bad')
    const goodId = pluginId('failover-circuit', 'good')
    await waitForModels()

    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await expect(
          runAgentTurn({
            deps: d,
            actor: actor(),
            modelId: badId,
            fallbackModelIds: [goodId],
            bufferModelEvents: true,
            messages: [{ role: 'user', content: '你好' }],
            emit: () => {},
          }),
        ).rejects.toThrow()
      }
      const breakerModelKey = breakerKey.model(badId, undefined, COMPANY)
      expect(runtimeBreaker.snapshot(breakerModelKey)?.state).toBe('open')
      expect(runtimeBreaker.canAttempt(breakerModelKey).allowed).toBe(false)

      await expect(
        runAgentTurn({
          deps: d,
          actor: actor(),
          modelId: badId,
          fallbackModelIds: [goodId],
          bufferModelEvents: true,
          messages: [{ role: 'user', content: '你好' }],
          emit: () => {},
        }),
      ).rejects.toThrow(/暂时无法回复|熔断/)
    } finally {
      registration.dispose()
      d.db.close()
    }
  })

  it('只有插件模型失败才把接替模型写回会话，本地模型保持原选择', () => {
    expect(shouldPersistFailoverModel(null)).toBe(false)
    expect(shouldPersistFailoverModel('model_d7b81423-c626-4c4a-8c65-b4030c54fbd5')).toBe(false)
    expect(shouldPersistFailoverModel(pluginId('failover-route', 'bad'))).toBe(true)
  })

  it('本地模型的故障转移提示说明本轮失败原因，并承诺下一条仍优先用原模型', () => {
    const local = modelFailoverNotice({
      fromModelId: 'model_d7b81423-c626-4c4a-8c65-b4030c54fbd5',
      toModelId: 'model_1c326ac9-137a-4474-b451-7de25744b1dd',
      fromModelName: 'Qwen3.6-35B-A3B-NVFP4',
      toModelName: 'Qwen/Qwen3-8B',
      reason: '模型返回了空内容',
    })
    expect(local).toContain('模型返回了空内容')
    expect(local).toContain('下一条消息会继续优先尝试「Qwen3.6-35B-A3B-NVFP4」')
    expect(local).not.toContain('暂时不可用')

    const plugin = modelFailoverNotice({
      fromModelId: pluginId('failover-route', 'bad'),
      toModelId: pluginId('failover-route', 'good'),
      fromModelName: '坏模型',
      toModelName: '接替模型',
      reason: '上游 503',
    })
    expect(plugin).toContain('已切换到「接替模型」')
    expect(plugin).not.toContain('下一条消息会继续优先尝试')
  })

  it('所有有权限模型都失败时返回聚合错误，而不是单个上游报错', async () => {
    const d = deps()
    const registration = registerPluginAdapter(COMPANY, 'failover-all-fail', ['failover-route'], makeAdapter('all-fail'))
    const badId = pluginId('failover-route', 'bad')
    const goodId = pluginId('failover-route', 'good')
    await waitForModels()

    try {
      await expect(
        runAgentTurn({
          deps: d,
          actor: actor(),
          modelId: badId,
          fallbackModelIds: [goodId],
          bufferModelEvents: true,
          messages: [{ role: 'user', content: '你好' }],
          emit: () => {},
        }),
      ).rejects.toThrow('当前有权限的模型都暂时无法回复')
      expect(isModelHealthy(COMPANY, badId)).toBe(false)
      expect(isModelHealthy(COMPANY, goodId)).toBe(false)
    } finally {
      registration.dispose()
      d.db.close()
    }
  })
})
