import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { migrate, openDatabase } from '@eab/storage'
import { EabError, SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { ActiveSpace } from '../src/space.js'
import { executeTool } from '../src/routes/tools.js'
import { searchToolCatalog } from '../src/routes/tools.js'
// 桌面端是原生 ESM，没有类型声明；这里直接跑真实实现，避免假数据糊过去。
// @ts-expect-error - 桌面端模块不带 d.ts
import { listMachineDir, readMachineText } from '../../desktop/local-files.mjs'

/**
 * 机器级 fs.list / fs.read 的端到端测试。
 *
 * 服务端只负责转发与整形，真正的读写发生在桌面端；所以桌面文件桥在这份测试里
 * 被替换成「直接调用 local-files.mjs 的真实函数」——路径边界、编码识别、二进制
 * 拒绝全走真代码，只有网络那一跳是假的。
 */
function fakeBridge() {
  const calls: Array<{ op: string; args: Record<string, unknown> }> = []
  const bridge = {
    calls,
    async resolveOnlineDeviceAsync() {
      return 'dev-1'
    },
    async call(
      _company: string,
      _user: string,
      _device: string,
      op: string,
      _project: string,
      args: Record<string, unknown>,
    ) {
      calls.push({ op, args })
      try {
        if (op === 'fsList') return listMachineDir(args.path, args)
        if (op === 'fsReadText') return readMachineText(args.path, args)
      } catch (error) {
        // 真桥接会把桌面端的 {status,message} 转成 EabError，这里保持同样的口径。
        const status = String((error as { status?: string }).status ?? 'internal')
        const code =
          status === 'not_found'
            ? 'EAB_NOT_FOUND'
            : status === 'forbidden'
              ? 'EAB_FORBIDDEN'
              : status === 'conflict'
                ? 'EAB_CONFLICT'
                : status === 'validation'
                  ? 'EAB_VALIDATION'
                  : 'EAB_INTERNAL'
        throw new EabError(code as never, String((error as Error).message ?? '桌面端文件操作失败'))
      }
      throw new Error(`unexpected op ${op}`)
    },
  }
  return bridge
}

function setup(options: { bridge?: boolean } = {}) {
  const dir = mkdtempSync(join(process.cwd(), '.tmp-fs-machine-'))
  const machineDir = join(dir, '下载')
  mkdirSync(join(machineDir, '子目录'), { recursive: true })
  writeFileSync(join(machineDir, 'a.txt'), '你好，EAB\n第二行\n')
  writeFileSync(join(machineDir, '.env'), 'SECRET=1\n')
  writeFileSync(join(machineDir, 'big.log'), 'x'.repeat(4096))
  writeFileSync(join(machineDir, 'gbk.txt'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]))
  writeFileSync(join(machineDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]))
  const root = join(dir, '项目')
  mkdirSync(join(root, '资料'), { recursive: true })
  writeFileSync(join(root, '资料', '台账.csv'), 'a,b\n1,2\n')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  const config = { dbPath: join(dir, 'eab.db'), dataDir: dir } as ServerConfig
  const deps = {
    db,
    config,
    companyId: 'c1',
    migrations: [],
    consoleToken: '',
    desktopBridge: options.bridge === false ? undefined : fakeBridge(),
  } as unknown as ServerDeps
  const actor = {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      status: 'active',
      deptId: 'd1',
      deptPath: '/d1',
      deptChain: [],
      roles: [],
      scopes: new Set([SC.AGENT_TOOL_INVOKE, SC.WORKSPACE_READ, SC.WORKSPACE_WRITE]),
    },
    person: {
      id: 'u1',
      name: '测试员工',
      title: null,
      deptId: 'd1',
      deptPath: '/d1',
      deptName: '测试部门',
      companyId: 'c1',
      companyName: '测试公司',
    },
  }
  const space = {
    kind: 'local',
    id: 'p1',
    name: '项目',
    root,
    mode: 'read_write',
    allowSensitive: false,
    deviceId: null,
    instructions: '',
    cloudRefs: [],
  } as ActiveSpace
  return { dir, machineDir, root, deps, actor, space }
}

type Context = ReturnType<typeof setup>

async function callTool(ctx: Context, space: unknown, tool: string, args: Record<string, unknown>) {
  const actor = ctx.actor as unknown as Parameters<typeof executeTool>[1]
  return (await executeTool(ctx.deps, actor, tool, args, space as Parameters<typeof executeTool>[4], {})) as Record<string, unknown>
}

describe('fs.list 看本机文件夹', () => {
  it('目录在前、文件在后，时间换成 ISO，且明说没写盘', async () => {
    const ctx = setup()
    try {
      const data = await callTool(ctx, ctx.space, 'fs.list', { path: ctx.machineDir })
      const entries = data.entries as Array<Record<string, unknown>>
      expect(entries[0].type).toBe('dir')
      expect(entries[0].name).toBe('子目录')
      expect(entries.map((entry) => entry.name)).toContain('a.txt')
      const file = entries.find((entry) => entry.name === 'a.txt')
      expect(file?.path).toBe(join(ctx.machineDir, 'a.txt'))
      expect(typeof file?.updatedAt).toBe('string')
      expect(data.wrote).toBe(false)
      expect(data.parent).toBe(ctx.dir)
      expect(data.truncated).toBe(false)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('.env 这类敏感文件不列出来，但给出计数', async () => {
    const ctx = setup()
    try {
      const data = await callTool(ctx, ctx.space, 'fs.list', { path: ctx.machineDir })
      const names = (data.entries as Array<Record<string, unknown>>).map((entry) => entry.name)
      expect(names).not.toContain('.env')
      expect(data.hiddenSensitive).toBe(1)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('超过 limit 时 truncated=true，不假装已经列全', async () => {
    const ctx = setup()
    try {
      const data = await callTool(ctx, ctx.space, 'fs.list', { path: ctx.machineDir, limit: 2 })
      expect((data.entries as unknown[]).length).toBe(2)
      expect(data.truncated).toBe(true)
      expect(Number(data.total)).toBeGreaterThan(2)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('传文件而不是文件夹时明确拒绝，并指向 fs.stat', async () => {
    const ctx = setup()
    try {
      await expect(
        callTool(ctx, ctx.space, 'fs.list', { path: join(ctx.machineDir, 'a.txt') }),
      ).rejects.toMatchObject({ code: 'EAB_VALIDATION' })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('本地项目内的相对路径仍然走项目目录', async () => {
    const ctx = setup()
    try {
      const data = await callTool(ctx, ctx.space, 'fs.list', { path: '资料' })
      const names = (data.entries as Array<Record<string, unknown>>).map((entry) => entry.name)
      expect(names).toContain('台账.csv')
      expect(data.wrote).toBe(false)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('云空间里的相对路径直接拒绝', async () => {
    const ctx = setup()
    try {
      const cloud = { kind: 'cloud', id: 'cp1', name: '云项目', prefix: 'p/0001' }
      await expect(callTool(ctx, cloud, 'fs.list', { path: '资料' })).rejects.toMatchObject({
        code: 'EAB_VALIDATION',
      })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('桌面端没连上时报 CONFLICT，并给出去开客户端的提示', async () => {
    const ctx = setup({ bridge: false })
    try {
      await expect(callTool(ctx, ctx.space, 'fs.list', { path: ctx.machineDir })).rejects.toMatchObject({
        code: 'EAB_CONFLICT',
      })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })
})

describe('工具发现：口语能搜到新工具', () => {
  const top = (ctx: Context, query: string) => {
    const result = searchToolCatalog(
      ctx.deps.db,
      ctx.actor as unknown as Parameters<typeof searchToolCatalog>[1],
      ctx.space,
      query,
      8,
      { desktopOrigin: true },
    )
    return result.tools.map((tool) => tool.toolId)
  }

  it('「看看这个文件夹里有什么」能搜到 fs.list', () => {
    const ctx = setup()
    try {
      expect(top(ctx, '看看这个文件夹里有什么')).toContain('fs.list')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('「读一下这个日志」能搜到 fs.read', () => {
    const ctx = setup()
    try {
      expect(top(ctx, '读一下这个日志')).toContain('fs.read')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })
})

describe('fs.read 读本机文本', () => {
  it('UTF-8 文本原样返回，带编码与是否截断', async () => {
    const ctx = setup()
    try {
      const data = await callTool(ctx, ctx.space, 'fs.read', { path: join(ctx.machineDir, 'a.txt') })
      expect(data.text).toBe('你好，EAB\n第二行\n')
      expect(data.encoding).toBe('utf-8')
      expect(data.truncated).toBe(false)
      expect(data.wrote).toBe(false)
      expect(data.name).toBe('a.txt')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('GBK 文件按 GBK 解出来，不是一串问号', async () => {
    const ctx = setup()
    try {
      const data = await callTool(ctx, ctx.space, 'fs.read', { path: join(ctx.machineDir, 'gbk.txt') })
      expect(data.text).toBe('你好\n')
      expect(data.encoding).toBe('gbk')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('大文件只读窗口并给出 nextOffsetBytes，可以接着读', async () => {
    const ctx = setup()
    try {
      const first = await callTool(ctx, ctx.space, 'fs.read', {
        path: join(ctx.machineDir, 'big.log'),
        maxBytes: 1024,
      })
      expect(first.truncated).toBe(true)
      expect(first.readBytes).toBe(1024)
      expect(first.nextOffsetBytes).toBe(1024)
      const second = await callTool(ctx, ctx.space, 'fs.read', {
        path: join(ctx.machineDir, 'big.log'),
        offsetBytes: first.nextOffsetBytes as number,
        maxBytes: 1024,
      })
      expect(second.offsetBytes).toBe(1024)
      expect(second.text).toBe('x'.repeat(1024))
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('二进制文件被拒绝，而不是吐乱码', async () => {
    const ctx = setup()
    try {
      await expect(
        callTool(ctx, ctx.space, 'fs.read', { path: join(ctx.machineDir, 'bin.dat') }),
      ).rejects.toMatchObject({ code: 'EAB_VALIDATION' })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('本地项目内的相对路径走项目读取', async () => {
    const ctx = setup()
    try {
      const data = await callTool(ctx, ctx.space, 'fs.read', { path: '资料/台账.csv' })
      expect(String(data.text)).toContain('a,b')
      expect(data.wrote).toBe(false)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('云空间里的相对路径直接拒绝', async () => {
    const ctx = setup()
    try {
      const cloud = { kind: 'cloud', id: 'cp1', name: '云项目', prefix: 'p/0001' }
      await expect(callTool(ctx, cloud, 'fs.read', { path: '资料/台账.csv' })).rejects.toMatchObject({
        code: 'EAB_VALIDATION',
      })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })
})
