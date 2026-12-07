import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { migrate, openDatabase } from '@eab/storage'
import { EabError, SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { ActiveSpace } from '../src/space.js'
import { executeTool, searchToolCatalog } from '../src/routes/tools.js'
import { summarizeFsBrowseToolResult } from '../src/routes/chat.js'
// 桌面端是原生 ESM，没有类型声明；这里直接跑真实实现。
// @ts-expect-error - 桌面端模块不带 d.ts
import { archiveMachinePath, unpackMachinePath, undoChangeSet } from '../../desktop/local-files.mjs'

/**
 * fs.archive / fs.unpack 的端到端测试。
 *
 * 压缩对错最终由系统 tar 决定，假数据测不出「解出来的中文名对不对」这类问题，
 * 所以这里就真的打包、真的解压——只有网络那一跳是假的。
 */
function fakeBridge(indexDir: string) {
  const calls: Array<{ op: string; args: Record<string, unknown> }> = []
  return {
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
        if (op === 'fsArchive') return archiveMachinePath(args.from, args.to, { ...args, indexDir })
        if (op === 'fsUnpack') return unpackMachinePath(args.from, args.to, { ...args, indexDir })
      } catch (error) {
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
}

function setup(options: { bridge?: boolean } = {}) {
  const dir = mkdtempSync(join(process.cwd(), '.tmp-fs-archive-'))
  const indexDir = join(dir, '.index')
  const machineDir = join(dir, '下载')
  mkdirSync(join(machineDir, '资料', '子目录'), { recursive: true })
  writeFileSync(join(machineDir, '资料', 'a.txt'), '甲\n')
  writeFileSync(join(machineDir, '资料', '子目录', 'b.txt'), '乙\n')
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
    desktopBridge: options.bridge === false ? undefined : fakeBridge(indexDir),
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
  return { dir, indexDir, machineDir, root, deps, actor, space }
}

type Context = ReturnType<typeof setup>

async function callTool(ctx: Context, space: unknown, tool: string, args: Record<string, unknown>) {
  const actor = ctx.actor as unknown as Parameters<typeof executeTool>[1]
  return (await executeTool(ctx.deps, actor, tool, args, space as Parameters<typeof executeTool>[4], {})) as Record<string, unknown>
}

const onlyWindows = process.platform === 'win32' ? describe : describe.skip

onlyWindows('fs.archive 打包', () => {
  it('整个文件夹打成 zip，返回大小与可撤回编号', async () => {
    const ctx = setup()
    try {
      const to = join(ctx.dir, '资料.zip')
      const data = await callTool(ctx, ctx.space, 'fs.archive', { from: join(ctx.machineDir, '资料'), to })
      expect(data.path).toBe(to)
      expect(data.format).toBe('zip')
      expect(data.type).toBe('dir')
      expect(existsSync(to)).toBe(true)
      expect(Number(data.size)).toBe(statSync(to).size)
      expect(String(data.undoId ?? '')).toMatch(/^op_/)
      expect(data.undoable).toBe(true)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('本地项目里的相对路径按项目根解析', async () => {
    const ctx = setup()
    try {
      const to = join(ctx.dir, '台账.zip')
      const data = await callTool(ctx, ctx.space, 'fs.archive', { from: '资料/台账.csv', to })
      expect(data.source).toBe(join(ctx.root, '资料', '台账.csv'))
      expect(data.type).toBe('file')
      expect(existsSync(to)).toBe(true)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('7z 直接拒绝，并给出替代路径', async () => {
    const ctx = setup()
    try {
      await expect(
        callTool(ctx, ctx.space, 'fs.archive', { from: join(ctx.machineDir, '资料'), to: join(ctx.dir, 'a.7z') }),
      ).rejects.toMatchObject({ code: 'EAB_VALIDATION', hint: expect.stringContaining('7-Zip') })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('目标已存在默认不覆盖', async () => {
    const ctx = setup()
    try {
      const to = join(ctx.dir, 'exists.zip')
      writeFileSync(to, 'old')
      await expect(
        callTool(ctx, ctx.space, 'fs.archive', { from: join(ctx.machineDir, '资料'), to }),
      ).rejects.toMatchObject({ code: 'EAB_CONFLICT' })
      expect(readFileSync(to, 'utf8')).toBe('old')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('压缩包不许放进被打包的文件夹', async () => {
    const ctx = setup()
    try {
      await expect(
        callTool(ctx, ctx.space, 'fs.archive', {
          from: join(ctx.machineDir, '资料'),
          to: join(ctx.machineDir, '资料', 'inner.zip'),
        }),
      ).rejects.toMatchObject({ code: 'EAB_VALIDATION' })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })
})

onlyWindows('fs.unpack 解压', () => {
  it('不传 to 时解到同名文件夹，中文条目内容正确，且能撤回', async () => {
    const ctx = setup()
    try {
      const archive = join(ctx.dir, '资料.zip')
      await callTool(ctx, ctx.space, 'fs.archive', { from: join(ctx.machineDir, '资料'), to: archive })
      const data = await callTool(ctx, ctx.space, 'fs.unpack', { from: archive })
      expect(data.path).toBe(join(ctx.dir, '资料'))
      expect(Number(data.files)).toBe(2)
      expect(Number(data.entries)).toBeGreaterThanOrEqual(2)
      expect(readFileSync(join(String(data.path), '资料', 'a.txt'), 'utf8').trim()).toBe('甲')
      expect(readFileSync(join(String(data.path), '资料', '子目录', 'b.txt'), 'utf8').trim()).toBe('乙')
      const undo = undoChangeSet(ctx.indexDir, data.undoId)
      expect(undo.failed).toEqual([])
      expect(existsSync(join(String(data.path), '资料', 'a.txt'))).toBe(false)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('解到已存在的文件夹是合并不是清空', async () => {
    const ctx = setup()
    try {
      const archive = join(ctx.dir, '资料.zip')
      await callTool(ctx, ctx.space, 'fs.archive', { from: join(ctx.machineDir, '资料'), to: archive })
      const dest = join(ctx.dir, '目标')
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, '原有.txt'), '保留\n')
      await callTool(ctx, ctx.space, 'fs.unpack', { from: archive, to: dest })
      expect(readFileSync(join(dest, '原有.txt'), 'utf8')).toBe('保留\n')
      expect(existsSync(join(dest, '资料', 'a.txt'))).toBe(true)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('压缩包里有 ../ 逃逸条目时整包拒绝，不写出任何东西', async () => {
    const ctx = setup()
    try {
      const evil = join(ctx.dir, 'evil.tar')
      writeFileSync(evil, await evilTar())
      const dest = join(ctx.dir, '逃逸')
      await expect(
        callTool(ctx, ctx.space, 'fs.unpack', { from: evil, to: dest }),
      ).rejects.toMatchObject({ code: 'EAB_FORBIDDEN' })
      expect(rejectLeaked(ctx.dir)).toBe(false)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('不是压缩包的文件明确拒绝', async () => {
    const ctx = setup()
    try {
      const fake = join(ctx.dir, 'note.txt')
      writeFileSync(fake, '不是压缩包')
      await expect(
        callTool(ctx, ctx.space, 'fs.unpack', { from: fake }),
      ).rejects.toMatchObject({ code: 'EAB_VALIDATION' })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })
})

describe('fs.archive / fs.unpack 的连接与检索', () => {
  it('桌面端不在线时明确报冲突，而不是静默失败', async () => {
    if (process.platform !== 'win32') return
    const ctx = setup({ bridge: false })
    try {
      await expect(
        callTool(ctx, ctx.space, 'fs.archive', { from: join(ctx.machineDir, '资料'), to: join(ctx.dir, 'x.zip') }),
      ).rejects.toMatchObject({ code: 'EAB_CONFLICT' })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('口语能搜到这两个工具', () => {
    const ctx = setup()
    try {
      const ids = (query: string) =>
        searchToolCatalog(
          ctx.deps.db,
          ctx.actor as unknown as Parameters<typeof searchToolCatalog>[1],
          ctx.space,
          query,
          8,
          { desktopOrigin: true },
        ).tools.map((tool) => tool.toolId)
      expect(ids('把这个文件夹打包成zip')).toContain('fs.archive')
      expect(ids('解压这个压缩包')).toContain('fs.unpack')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('工具行摘要说清打了什么、解出几个文件', () => {
    const archived = summarizeFsBrowseToolResult('fs.archive', {
      path: 'D:\\下载\\资料.zip',
      source: 'D:\\下载\\资料',
      size: 714,
      totalBytes: 1750,
    })
    expect(archived).toContain('打包 D:\\下载\\资料')
    expect(archived).toContain('714 B')
    const unpacked = summarizeFsBrowseToolResult('fs.unpack', {
      path: 'D:\\下载\\资料',
      files: 2,
      entries: 4,
    })
    expect(unpacked).toContain('解压 D:\\下载\\资料')
    expect(unpacked).toContain('2 个文件')
    expect(unpacked).toContain('共 4 个条目')
  })
})

/** 用 tar-stream 造一个带 ../ 的 tar；系统 tar 打包时会规范化掉，只能自己拼。 */
async function evilTar(): Promise<Buffer> {
  const module = (await import('../../desktop/node_modules/tar-stream/index.js')) as unknown as {
    pack: () => { entry: (header: { name: string }, body: string) => void; finalize: () => void } & AsyncIterable<Uint8Array>
  }
  const stream = module.pack()
  stream.entry({ name: '../逃逸.txt' }, 'leak\n')
  stream.finalize()
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

function rejectLeaked(dir: string): boolean {
  return existsSync(join(dir, '逃逸.txt')) || existsSync(join(dir, '逃逸'))
}
