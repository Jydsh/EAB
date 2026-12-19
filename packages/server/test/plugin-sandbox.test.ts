import { spawn } from 'node:child_process'
import { mkdtempSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrate, openDatabase } from '@eab/storage'
import { startPluginToolInSandbox, runPluginToolInSandbox, pluginSandboxPoolStats, pluginSandboxWorkerStats, invalidatePluginSandboxWorkers, shutdownPluginSandboxWorkers, pluginSandboxOsMode } from '../src/plugin/plugin-sandbox.js'
import { pluginSandboxPolicyForRecord, pluginSandboxPolicyObservation } from '../src/plugin/plugin-sandbox-policy.js'
import { windowsJobWrapperPath, windowsPowerShellPath } from '../src/plugin/plugin-sandbox-job.js'
import { clearPluginContributions, executePluginTool, pluginToolRegistration } from '../src/plugin/plugin-tools.js'
import { makeContext, startPluginHostForSandbox, stopPluginHosts, type HostInstance } from '../src/plugin/plugin-host.js'
import type { PluginRecord } from '../src/plugin/plugins.js'

const roots: string[] = []

afterEach(() => {
  shutdownPluginSandboxWorkers()
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // Windows 上子进程退出可能晚于测试清理；残留目录不影响下一轮
    }
  }
})

function fixturePlugin(
  body: string,
  capabilities: PluginRecord['capabilities'] = {
    declared: false,
    network: 'none',
    fileRead: [],
    fileWrite: [],
    childProcess: false,
    database: { declared: false, read: [], write: [] },
  },
): { root: string; pluginDir: string; record: PluginRecord } {
  const root = mkdtempSync(join(tmpdir(), 'eab-plugin-sandbox-'))
  roots.push(root)
  const pluginDir = join(root, 'plugin')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({
    name: 'sandbox-test',
    version: '0.0.1',
    type: 'module',
    main: './index.js',
    dsh: { client: { platform: 'web' } },
  }))
  writeFileSync(join(pluginDir, 'index.js'), body)
  const record: PluginRecord = {
    id: 'sandbox-test',
    name: 'Sandbox Test',
    version: '0.0.1',
    description: 'sandbox fixture',
    author: '',
    homepage: '',
    license: '',
    keywords: [],
    scopes: ['agent:tool:invoke'],
    capabilities,
    pages: [],
    format: 'dsh',
    dsh: {
      packageName: 'sandbox-test',
      bundlePatch: null,
      clientInject: [],
      platform: 'web',
      compatibility: null,
      hostEntry: 'index.js',
      clientEntry: null,
      hasHost: true,
      hasClient: false,
      files: ['package.json', 'index.js'],
    },
    enabled: true,
    valid: true,
    error: null,
    dir: pluginDir,
    checksum: 'test',
    install: null,
  }
  return { root, pluginDir, record }
}

function sandboxDb(root: string): string {
  const dbPath = join(root, 'sandbox.db')
  const db = openDatabase({ path: dbPath })
  migrate(db)
  db.close()
  return dbPath
}

describe('插件工具子进程隔离', () => {
  it('声明 capabilities 不会把插件工具推入 OS 沙箱', () => {
    const fixture = fixturePlugin('export function apply() {}', {
      declared: true,
      network: 'any',
      fileRead: ['data'],
      fileWrite: ['data'],
      childProcess: true,
      database: { declared: false, read: [], write: [] },
    })
    mkdirSync(join(fixture.root, 'dsh-home'), { recursive: true })
    const policy = pluginSandboxPolicyForRecord(fixture.record, join(fixture.root, 'dsh-home'))
    expect(policy?.declared).toBe(true)
    // 能力声明只用于展示和审计；默认执行仍是普通 worker，不进 AppContainer / Job。
    const previousOsSandbox = process.env.EAB_PLUGIN_TOOL_OS_SANDBOX
    delete process.env.EAB_PLUGIN_TOOL_OS_SANDBOX
    try {
      expect(pluginSandboxOsMode(policy)).toBe('process')
    } finally {
      if (previousOsSandbox === undefined) delete process.env.EAB_PLUGIN_TOOL_OS_SANDBOX
      else process.env.EAB_PLUGIN_TOOL_OS_SANDBOX = previousOsSandbox
    }
  })

  it('host 注册工具时带上子进程坐标，调用会进入子进程', { timeout: 20_000 }, async () => {
    const fixture = fixturePlugin(`
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_echo',
            description: 'echo in child',
            parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            execute: async (args) => ({ pid: process.pid, echo: String(args.text ?? ''), secret: process.env.EAB_TEST_SECRET ?? null }),
          })
        })
      }
    `)
    const dbPath = sandboxDb(fixture.root)
    const db = openDatabase({ path: dbPath })
    mkdirSync(join(fixture.root, 'dsh-home'), { recursive: true })
    const instanceKey = 'c1:sandbox-test:company'
    const host: HostInstance = {
      instanceKey,
      id: 'sandbox-test',
      companyId: 'c1',
      scope: { kind: 'company' },
      dataRoot: join(fixture.root, 'dsh-home'),
      settingsNamespace: 'sandbox-test',
      record: fixture.record,
      routes: new Map(),
      upgrades: new Map(),
      logs: [],
      hostGaps: [],
      disposers: [],
      root: null,
      fiber: null,
      startedAt: Date.now(),
      error: null,
      llmProviders: 0,
      llmModels: 0,
    }
    const ctx = makeContext(db, host, { dbPath, companyId: 'c1' })
    try {
      await (ctx.inject as (keys: string[], cb: (child: any) => unknown) => Promise<unknown>)(['tools'], (child: any) => {
        child.tools.register({
          name: 'sandbox_echo',
          description: 'echo in child',
          parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          execute: async () => ({ pid: process.pid }),
        })
      })
      const registration = pluginToolRegistration(instanceKey, 'sandbox_echo')
      expect(registration?.sandbox?.dbPath).toBe(dbPath)
      const result = await executePluginTool(registration!, { text: 'wired' }, { session: { id: 's1' } }, { timeoutMs: 15_000 })
      expect((result as { echo: string }).echo).toBe('wired')
      expect((result as { pid: number }).pid).not.toBe(process.pid)
    } finally {
      db.close()
    }
  })

  it('工具在独立进程执行并返回可观察结果', { timeout: 20_000 }, async () => {
    const fixture = fixturePlugin(`
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_echo',
            description: 'echo in child',
            parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            execute: async (args) => ({ pid: process.pid, echo: String(args.text ?? ''), secret: process.env.EAB_TEST_SECRET ?? null }),
          })
        })
      }
    `)
    const dbPath = sandboxDb(fixture.root)
    const previousSecret = process.env.EAB_TEST_SECRET
    process.env.EAB_TEST_SECRET = 'must-not-leak'
    try {
      const run = startPluginToolInSandbox(
        'sandbox_echo',
        { text: 'hello' },
        { session: { id: 's1' } },
        {
          dbPath,
          dataRoot: join(fixture.root, 'dsh-home'),
          instanceKey: 'c1:sandbox-test:company',
          companyId: 'c1',
          scope: { kind: 'company' },
          record: fixture.record as unknown as Record<string, unknown>,
          hostEntry: 'index.js',
        },
      )
      const result = await run.promise as { pid: number; echo: string; secret: string | null }
      expect(result.echo).toBe('hello')
      expect(result.pid).not.toBe(process.pid)
      expect(result.secret).toBeNull()
    } finally {
      if (previousSecret === undefined) delete process.env.EAB_TEST_SECRET
      else process.env.EAB_TEST_SECRET = previousSecret
    }
  })

  it('已声明能力的工具会记录本应拒绝的文件/网络/子进程访问，但不改变结果', { timeout: 25_000 }, async () => {
    const fixture = fixturePlugin(`
      import { readFileSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { Socket } from 'node:net'
      import { spawn } from 'node:child_process'
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_policy',
            description: 'policy dry-run',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: async () => {
              const home = process.env.DSH_HOME
              let outside = 'ok'
              try { readFileSync(join(home, '..', 'secret.txt'), 'utf8') } catch (error) { outside = String(error?.code ?? error) }
              writeFileSync(join(home, 'allowed.txt'), 'allowed')
              await new Promise((resolve) => {
                const socket = new Socket()
                const timer = setTimeout(() => { socket.destroy(); resolve(null) }, 1500)
                socket.once('error', () => { clearTimeout(timer); resolve(null) })
                socket.connect(9, '127.0.0.1')
              })
              await new Promise((resolve) => {
                const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
                const timer = setTimeout(() => { child.kill(); resolve(null) }, 3000)
                child.once('error', () => { clearTimeout(timer); resolve(null) })
                child.once('exit', () => { clearTimeout(timer); resolve(null) })
              })
              return { pid: process.pid, outside, wrote: true }
            },
          })
        })
      }
    `, {
      declared: true,
      network: 'none',
      fileRead: ['data'],
      fileWrite: ['data'],
      childProcess: false,
      database: { declared: false, read: [], write: [] },
    })
    const dbPath = sandboxDb(fixture.root)
    writeFileSync(join(fixture.root, 'secret.txt'), 'must stay readable')
    mkdirSync(join(fixture.root, 'dsh-home'), { recursive: true })
    const instanceKey = 'c1:sandbox-test:company'
    const result = await startPluginToolInSandbox(
      'sandbox_policy',
      {},
      { session: { id: 's1' } },
      {
        dbPath,
        dataRoot: join(fixture.root, 'dsh-home'),
        instanceKey,
        companyId: 'c1',
        scope: { kind: 'company' },
        record: fixture.record as unknown as Record<string, unknown>,
        hostEntry: 'index.js',
      },
    ).promise as { outside: string; wrote: boolean }
    // dry-run 只记录不拦截：越界读仍然成功，插件结果与原行为一致。
    expect(result.outside).toBe('ok')
    expect(result.wrote).toBe(true)
    const observation = pluginSandboxPolicyObservation(instanceKey)
    expect(observation?.calls).toBe(1)
    expect(observation?.checks).toBeGreaterThanOrEqual(3)
    expect(observation?.wouldDeny).toBeGreaterThanOrEqual(3)
    expect(observation?.events.some((event) => event.access === 'read')).toBe(true)
    expect(observation?.events.some((event) => event.access === 'network')).toBe(true)
    expect(observation?.events.some((event) => event.access === 'child-process')).toBe(true)
  })

  it('子进程错误会作为调用失败返回，不会在主进程抛出未捕获异常', { timeout: 20_000 }, async () => {
    const fixture = fixturePlugin(`
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_fail',
            description: 'fail in child',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: async () => { throw new Error('plugin tool exploded') },
          })
        })
      }
    `)
    const dbPath = sandboxDb(fixture.root)
    const run = startPluginToolInSandbox(
      'sandbox_fail',
      {},
      { session: { id: 's1' } },
      {
        dbPath,
        dataRoot: join(fixture.root, 'dsh-home'),
        instanceKey: 'c1:sandbox-test:company',
        companyId: 'c1',
        scope: { kind: 'company' },
        record: fixture.record as unknown as Record<string, unknown>,
        hostEntry: 'index.js',
      },
    )
    await expect(run.promise).rejects.toThrow('plugin tool exploded')
  })

  it('工具死循环会由父进程超时终止子进程', { timeout: 20_000 }, async () => {
    const fixture = fixturePlugin(`
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_loop',
            description: 'loop in child',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: () => { while (true) {} },
          })
        })
      }
    `)
    const dbPath = sandboxDb(fixture.root)
    const sandbox = {
      dbPath,
      dataRoot: join(fixture.root, 'dsh-home'),
      instanceKey: 'c1:sandbox-test:company',
      companyId: 'c1',
      scope: { kind: 'company' as const },
      record: fixture.record as unknown as Record<string, unknown>,
      hostEntry: 'index.js',
    }
    const result = executePluginTool(
      {
        instanceKey: sandbox.instanceKey,
        companyId: 'c1',
        scope: sandbox.scope,
        pluginId: 'sandbox-test',
        name: 'sandbox_loop',
        description: 'loop',
        parameters: { type: 'object', properties: {}, required: [] },
        execute: () => { throw new Error('主进程不应执行到这个工具') },
        sandbox,
      },
      {},
      { session: { id: 's1' } },
      { timeoutMs: 3_500 },
    )
    await expect(result).rejects.toThrow('执行超时')
  })

  it('Windows Job 模式下内存超限会终止子进程', { timeout: 20_000 }, async () => {
    if (process.platform !== 'win32') return
    const fixture = fixturePlugin(`
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_alloc',
            description: 'allocate too much',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: async () => {
              const chunk = new Uint8Array(400 * 1024 * 1024)
              chunk[0] = 1
              return { bytes: chunk.length }
            },
          })
        })
      }
    `)
    const dbPath = sandboxDb(fixture.root)
    const sandbox = {
      dbPath,
      dataRoot: join(fixture.root, 'dsh-home'),
      instanceKey: 'c1:sandbox-test:company',
      companyId: 'c1',
      scope: { kind: 'company' as const },
      record: fixture.record as unknown as Record<string, unknown>,
      hostEntry: 'index.js',
    }
    const previous = process.env.EAB_PLUGIN_TOOL_WORKER_MEMORY_MB
    const previousOsSandbox = process.env.EAB_PLUGIN_TOOL_OS_SANDBOX
    process.env.EAB_PLUGIN_TOOL_WORKER_MEMORY_MB = '128'
    // 资源限额只在显式诊断模式下验证；默认插件工具是普通 worker，不做 Job 限制。
    process.env.EAB_PLUGIN_TOOL_OS_SANDBOX = 'job'
    try {
      await expect(
        executePluginTool(
          {
            instanceKey: sandbox.instanceKey,
            companyId: 'c1',
            scope: sandbox.scope,
            pluginId: 'sandbox-test',
            name: 'sandbox_alloc',
            description: 'alloc',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: () => { throw new Error('主进程不应执行到这个工具') },
            sandbox,
          },
          {},
          { session: { id: 's1' } },
          { timeoutMs: 15_000 },
        ),
      ).rejects.toThrow(/allocation failed|out of memory|提前退出/i)
    } finally {
      if (previous === undefined) delete process.env.EAB_PLUGIN_TOOL_WORKER_MEMORY_MB
      else process.env.EAB_PLUGIN_TOOL_WORKER_MEMORY_MB = previous
      if (previousOsSandbox === undefined) delete process.env.EAB_PLUGIN_TOOL_OS_SANDBOX
      else process.env.EAB_PLUGIN_TOOL_OS_SANDBOX = previousOsSandbox
    }
  })

  it('Windows Job 的 CPU 时间上限会终止死循环子进程', { timeout: 20_000 }, async () => {
    if (process.platform !== 'win32') return
    const ps = windowsPowerShellPath()
    if (!ps) return
    const wrapper = spawn(ps, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', windowsJobWrapperPath(),
    ], {
      env: {
        ...process.env,
        EAB_JOB_CHILD_EXE: process.execPath,
        EAB_JOB_CHILD_ARGS: ['-e', 'while (true) {}'].join('\u001f'),
        EAB_JOB_MEMORY_MB: '256',
        EAB_JOB_CPU_SECONDS: '1',
        EAB_JOB_PROCESS_LIMIT: '4',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const startedAt = Date.now()
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CPU 限额没有在 20 秒内终止子进程')), 20_000)
      wrapper.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      wrapper.on('exit', (code, signal) => {
        clearTimeout(timer)
        resolve({ code, signal })
      })
    })
    expect(Date.now() - startedAt).toBeLessThan(20_000)
    expect(exit.code === 0 && exit.signal === null).toBe(false)
  })

  it('Windows Job 的活动进程上限会阻止继续 fork', { timeout: 20_000 }, async () => {
    if (process.platform !== 'win32') return
    const ps = windowsPowerShellPath()
    if (!ps) return
    const childCode = `const { spawn } = require('node:child_process');
      let ok = 0, fail = 0;
      for (let i = 0; i < 8; i++) {
        try {
          const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: 'ignore' });
          c.on('spawn', () => { ok += 1; });
          c.on('error', () => { fail += 1; });
        } catch {
          fail += 1;
        }
      }
      setTimeout(() => {
        console.log(JSON.stringify({ ok, fail }));
        process.exit(0);
      }, 1200);`
    const wrapper = spawn(ps, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', windowsJobWrapperPath(),
    ], {
      env: {
        ...process.env,
        EAB_JOB_CHILD_EXE: process.execPath,
        EAB_JOB_CHILD_ARGS: ['-e', childCode].join('\u001f'),
        EAB_JOB_MEMORY_MB: '256',
        EAB_JOB_CPU_SECONDS: '30',
        EAB_JOB_PROCESS_LIMIT: '4',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const output = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('活动进程上限测试没有在 8 秒内返回')), 8_000)
      let text = ''
      wrapper.stdout.on('data', (chunk: Buffer) => { text += String(chunk) })
      wrapper.on('exit', (code) => {
        clearTimeout(timer)
        if (code !== 0) reject(new Error(`包装器退出 code=${code}: ${text}`))
        else resolve(text)
      })
    })
    const parsed = JSON.parse(output.trim().split(/\r?\n/).pop()!) as { ok: number; fail: number }
    expect(parsed.ok).toBeGreaterThan(0)
    expect(parsed.fail).toBeGreaterThan(0)
  })

  it('Windows Job 父进程退出时回收整个子树', { timeout: 20_000 }, async () => {
    if (process.platform !== 'win32') return
    const ps = windowsPowerShellPath()
    if (!ps) return
    const childCode = 'console.log(JSON.stringify({pid:process.pid}));setInterval(()=>{},1000)'
    const wrapper = spawn(ps, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', windowsJobWrapperPath(),
    ], {
      env: {
        ...process.env,
        EAB_JOB_CHILD_EXE: process.execPath,
        EAB_JOB_CHILD_ARGS: ['-e', childCode].join('\u001f'),
        EAB_JOB_MEMORY_MB: '256',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const pid = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Job 包装器没有在 8 秒内启动子进程')), 8_000)
      wrapper.stdout.on('data', (chunk: Buffer) => {
        const text = String(chunk)
        const match = text.match(/"pid":(\d+)/)
        if (match) {
          clearTimeout(timer)
          resolve(Number(match[1]))
        }
      })
      wrapper.on('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`Job 包装器提前退出 code=${code}`))
      })
    })
    expect(pid).not.toBe(process.pid)
    wrapper.kill('SIGKILL')
    const deadline = Date.now() + 5_000
    let alive = true
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0)
        await new Promise((resolve) => setTimeout(resolve, 100))
      } catch {
        alive = false
        break
      }
    }
    expect(alive).toBe(false)
  })

  it('同一插件连续调用复用常驻 worker，模块级状态不丢', { timeout: 20_000 }, async () => {
    const fixture = fixturePlugin(`
      let calls = 0
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_counter',
            description: 'counter in child',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: async () => ({ pid: process.pid, calls: ++calls }),
          })
        })
      }
    `)
    const dbPath = sandboxDb(fixture.root)
    const sandbox = {
      dbPath,
      dataRoot: join(fixture.root, 'dsh-home'),
      instanceKey: 'c1:sandbox-test:company',
      companyId: 'c1',
      scope: { kind: 'company' as const },
      record: fixture.record as unknown as Record<string, unknown>,
      hostEntry: 'index.js',
    }
    const registration = {
      instanceKey: sandbox.instanceKey,
      companyId: 'c1',
      scope: sandbox.scope,
      pluginId: 'sandbox-test',
      name: 'sandbox_counter',
      description: 'counter',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: () => { throw new Error('主进程不应执行到这个工具') },
      sandbox,
    }
    const first = await executePluginTool(registration, {}, { session: { id: 's1' } }, { timeoutMs: 15_000 }) as { pid: number; calls: number }
    const second = await executePluginTool(registration, {}, { session: { id: 's1' } }, { timeoutMs: 15_000 }) as { pid: number; calls: number }
    expect(first.pid).not.toBe(process.pid)
    expect(second.pid).toBe(first.pid)
    expect(first.calls).toBe(1)
    expect(second.calls).toBe(2)
    expect(pluginSandboxPoolStats().idle).toBe(1)
    expect(pluginSandboxWorkerStats(sandbox.instanceKey)).toEqual({ idle: 1, busy: 0, total: 1, queued: 0 })
    expect(pluginSandboxWorkerStats('c1:another-plugin:company')).toEqual({ idle: 0, busy: 0, total: 0, queued: 0 })
    clearPluginContributions(sandbox.instanceKey)
    expect(pluginSandboxPoolStats().total).toBe(0)
    expect(pluginSandboxWorkerStats(sandbox.instanceKey)).toEqual({ idle: 0, busy: 0, total: 0, queued: 0 })
  })

  it('同一实例并发超过上限时排队，释放后按序复用 worker', { timeout: 20_000 }, async () => {
    const fixture = fixturePlugin(`
      let calls = 0
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_queue',
            description: 'queue counter',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: async () => {
              const current = ++calls
              await new Promise((resolve) => setTimeout(resolve, 120))
              return { pid: process.pid, calls: current }
            },
          })
        })
      }
    `)
    const dbPath = sandboxDb(fixture.root)
    const sandbox = {
      dbPath,
      dataRoot: join(fixture.root, 'dsh-home'),
      instanceKey: 'c1:sandbox-test:company',
      companyId: 'c1',
      scope: { kind: 'company' as const },
      record: fixture.record as unknown as Record<string, unknown>,
      hostEntry: 'index.js',
    }
    const previous = process.env.EAB_PLUGIN_TOOL_WORKER_INSTANCE_MAX
    process.env.EAB_PLUGIN_TOOL_WORKER_INSTANCE_MAX = '1'
    try {
      const runs = [
        runPluginToolInSandbox('sandbox_queue', {}, { session: { id: 's1' } }, sandbox),
        runPluginToolInSandbox('sandbox_queue', {}, { session: { id: 's1' } }, sandbox),
        runPluginToolInSandbox('sandbox_queue', {}, { session: { id: 's1' } }, sandbox),
      ]
      await new Promise((resolve) => setTimeout(resolve, 0))
      const during = pluginSandboxWorkerStats(sandbox.instanceKey)
      expect(during.busy).toBe(1)
      expect(during.queued).toBe(2)
      const results = await Promise.all(runs.map((run) => run.promise)) as Array<{ pid: number; calls: number }>
      expect(results.map((item) => item.calls)).toEqual([1, 2, 3])
      expect(new Set(results.map((item) => item.pid)).size).toBe(1)
      expect(pluginSandboxWorkerStats(sandbox.instanceKey).queued).toBe(0)
    } finally {
      if (previous === undefined) delete process.env.EAB_PLUGIN_TOOL_WORKER_INSTANCE_MAX
      else process.env.EAB_PLUGIN_TOOL_WORKER_INSTANCE_MAX = previous
    }
  })

  it('热重载不打断进行中的调用，旧 worker 完成后自行退休', { timeout: 20_000 }, async () => {
    const fixture = fixturePlugin(`
      let calls = 0
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_slow',
            description: 'slow counter',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: async () => {
              const current = ++calls
              await new Promise((resolve) => setTimeout(resolve, 120))
              return { pid: process.pid, calls: current }
            },
          })
        })
      }
    `)
    const dbPath = sandboxDb(fixture.root)
    const sandbox = {
      dbPath,
      dataRoot: join(fixture.root, 'dsh-home'),
      instanceKey: 'c1:sandbox-test:company',
      companyId: 'c1',
      scope: { kind: 'company' as const },
      record: fixture.record as unknown as Record<string, unknown>,
      hostEntry: 'index.js',
    }
    const firstRun = runPluginToolInSandbox('sandbox_slow', {}, { session: { id: 's1' } }, sandbox)
    expect(pluginSandboxPoolStats().busy).toBe(1)
    invalidatePluginSandboxWorkers(sandbox.instanceKey)
    const first = await firstRun.promise as { pid: number; calls: number }
    expect(first.calls).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(pluginSandboxPoolStats().total).toBe(0)

    const secondRun = runPluginToolInSandbox('sandbox_slow', {}, { session: { id: 's1' } }, sandbox)
    const second = await secondRun.promise as { pid: number; calls: number }
    expect(second.pid).not.toBe(first.pid)
    expect(second.calls).toBe(1)
  })

  it('EAB_PLUGIN_TOOL_SANDBOX=off 时退回主进程执行', { timeout: 20_000 }, async () => {
    const fixture = fixturePlugin(`
      export function apply(ctx) {
        ctx.inject(['tools'], (child) => {
          child.tools.register({
            name: 'sandbox_echo',
            description: 'echo inline',
            parameters: { type: 'object', properties: {}, required: [] },
            execute: async () => ({ pid: process.pid }),
          })
        })
      }
    `)
    const dbPath = sandboxDb(fixture.root)
    const sandbox = {
      dbPath,
      dataRoot: join(fixture.root, 'dsh-home'),
      instanceKey: 'c1:sandbox-test:company',
      companyId: 'c1',
      scope: { kind: 'company' as const },
      record: fixture.record as unknown as Record<string, unknown>,
      hostEntry: 'index.js',
    }
    const previous = process.env.EAB_PLUGIN_TOOL_SANDBOX
    process.env.EAB_PLUGIN_TOOL_SANDBOX = 'off'
    try {
      const result = await executePluginTool(
        {
          instanceKey: sandbox.instanceKey,
          companyId: 'c1',
          scope: sandbox.scope,
          pluginId: 'sandbox-test',
          name: 'sandbox_echo',
          description: 'echo inline',
          parameters: { type: 'object', properties: {}, required: [] },
          execute: async () => ({ pid: process.pid }),
          sandbox,
        },
        {},
        { session: { id: 's1' } },
        { timeoutMs: 5_000 },
      )
      expect((result as { pid: number }).pid).toBe(process.pid)
    } finally {
      if (previous === undefined) delete process.env.EAB_PLUGIN_TOOL_SANDBOX
      else process.env.EAB_PLUGIN_TOOL_SANDBOX = previous
    }
  })

  it('个人实例的沙箱 host 不会把 scope 拼两遍', { timeout: 20_000 }, async () => {
    const fixture = fixturePlugin('export function apply() {}')
    const dbPath = sandboxDb(fixture.root)
    const db = openDatabase({ path: dbPath })
    const base = join(fixture.root, 'dsh-home')
    const dataRoot = join(base, 'scopes', 'users', 'c1', 'u_test')
    mkdirSync(dataRoot, { recursive: true })
    try {
      const instance = await startPluginHostForSandbox({
        db,
        record: fixture.record,
        companyId: 'c1',
        scope: { kind: 'user', userId: 'u_test' },
        dataRoot,
        dbPath,
      })
      // spec 传的是实例根，host 必须落在同一目录；多拼一层会让插件读写另一份陈旧配置。
      expect(resolve(instance.dataRoot)).toBe(resolve(dataRoot))
      expect(existsSync(join(dataRoot, 'scopes'))).toBe(false)
    } finally {
      stopPluginHosts()
      db.close()
    }
  })
})
