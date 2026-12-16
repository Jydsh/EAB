import { describe, expect, it } from 'vitest'
import { computePluginSandboxCapacity } from '../src/plugin/plugin-sandbox-capacity.js'

function capacity(vcpu: number, totalMemoryMb: number, env: NodeJS.ProcessEnv = {}) {
  return computePluginSandboxCapacity({ vcpu, totalMemoryMb, env })
}

describe('插件 worker 自适应容量', () => {
  it('本机 16 vCPU / 24GB 算出 8 个全局、2 个单实例', () => {
    expect(capacity(16, 24 * 1024)).toMatchObject({
      mode: 'auto',
      maxWorkers: 8,
      maxInstanceWorkers: 2,
      workerMemoryMb: 768,
      cpuSeconds: 960,
      processLimit: 16,
    })
  })

  it('服务器 64 vCPU / 256GB 放大到 32 个全局、4 个单实例', () => {
    expect(capacity(64, 256 * 1024)).toMatchObject({
      maxWorkers: 32,
      maxInstanceWorkers: 4,
      workerMemoryMb: 1536,
      cpuSeconds: 3600,
      processLimit: 64,
    })
  })

  it('小机器 4 vCPU / 4GB 不超配内存', () => {
    expect(capacity(4, 4 * 1024)).toMatchObject({
      maxWorkers: 2,
      maxInstanceWorkers: 1,
      workerMemoryMb: 512,
      cpuSeconds: 300,
      processLimit: 8,
    })
  })

  it('极小机器 2 vCPU / 2GB 至少保留 1 个 worker', () => {
    expect(capacity(2, 2 * 1024)).toMatchObject({
      maxWorkers: 1,
      maxInstanceWorkers: 1,
      workerMemoryMb: 512,
    })
  })

  it('显式环境变量逐项覆盖自动值，单实例不会超过全局', () => {
    expect(capacity(16, 24 * 1024, {
      EAB_PLUGIN_TOOL_WORKER_MAX: '4',
      EAB_PLUGIN_TOOL_WORKER_INSTANCE_MAX: '9',
      EAB_PLUGIN_TOOL_WORKER_MEMORY_MB: '1024',
      EAB_PLUGIN_TOOL_WORKER_CPU_SECONDS: '1200',
      EAB_PLUGIN_TOOL_WORKER_PROCESS_LIMIT: '24',
    })).toMatchObject({
      mode: 'auto',
      maxWorkers: 4,
      maxInstanceWorkers: 4,
      workerMemoryMb: 1024,
      cpuSeconds: 1200,
      processLimit: 24,
    })
  })

  it('fixed 模式退回当前固定值，仍允许逐项覆盖', () => {
    expect(capacity(64, 256 * 1024, {
      EAB_PLUGIN_TOOL_CAPACITY: 'fixed',
    })).toMatchObject({
      mode: 'fixed',
      maxWorkers: 8,
      maxInstanceWorkers: 2,
      workerMemoryMb: 768,
      cpuSeconds: 300,
      processLimit: 16,
    })
  })
})
