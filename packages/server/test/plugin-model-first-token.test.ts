import { describe, expect, it } from 'vitest'
import { callPluginModel, registerPluginAdapter } from '../src/plugin/plugin-models.js'

const COMPANY = 'c_plugin_first_token_test'
const MODEL_ID = 'plugin:hang-route:hang%2Fmodel'

// 永远不出字的流：模拟免费插件模型挂死（2026-12-06 真机遇到过一次整轮卡 10 分钟）。
async function* neverStream(): AsyncGenerator<unknown> {
  await new Promise(() => {})
  yield { type: 'finish', reason: { kind: 'stop' } }
}

// 先出首字再卡住的流：首字超时不应误伤已经开始输出的模型。
async function* slowAfterFirstChunk(): AsyncGenerator<unknown> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: '好' }
  await new Promise((resolve) => setTimeout(resolve, 180))
  yield { type: 'finish', reason: { kind: 'stop' } }
}

const adapter = {
  listModels: async (provider: string) => [
    { provider, id: 'hang/model', name: '挂死模型' },
  ],
  resolveModel: async (provider: string, model: string) => ({ provider, id: model, name: '挂死模型' }),
  prepareCall: async () => null,
  stream: () => neverStream(),
}

describe('插件模型首字超时', () => {
  it('首字迟迟不来就中止，不把整轮拖到插件默认的 30 分钟', async () => {
    registerPluginAdapter(COMPANY, 'dsh-hang', ['hang-route'], adapter)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const started = Date.now()
    await expect(
      callPluginModel(COMPANY, MODEL_ID, [{ role: 'user', content: '嗨' }], { firstTokenMs: 120 }, 1024),
    ).rejects.toThrow(/没有输出首字/)
    expect(Date.now() - started).toBeLessThan(3_000)
  })

  it('首字已经到达后不再按首字超时掐断', async () => {
    const company = 'c_plugin_first_token_ok'
    registerPluginAdapter(company, 'dsh-slow', ['slow-route'], {
      ...adapter,
      stream: () => slowAfterFirstChunk(),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const result = await callPluginModel(
      company,
      'plugin:slow-route:hang%2Fmodel',
      [{ role: 'user', content: '嗨' }],
      { firstTokenMs: 120 },
      1024,
    )
    expect(result?.text).toBe('好')
  })

  it('没有配置首字超时就不启用这一刀', async () => {
    const company = 'c_plugin_first_token_off'
    registerPluginAdapter(company, 'dsh-slow2', ['slow2-route'], {
      ...adapter,
      stream: () => slowAfterFirstChunk(),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const result = await callPluginModel(
      company,
      'plugin:slow2-route:hang%2Fmodel',
      [{ role: 'user', content: '嗨' }],
      {},
      1024,
    )
    expect(result?.text).toBe('好')
  })
})
