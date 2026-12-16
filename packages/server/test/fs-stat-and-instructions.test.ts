import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { ActiveSpace } from '../src/space.js'
import { executeTool } from '../src/routes/tools.js'
import { localProjectInstructions } from '../src/project/project-instructions.js'

function setup(instructions = '') {
  const dir = mkdtempSync(join(tmpdir(), 'eab-fs-stat-'))
  const root = join(dir, '项目')
  mkdirSync(join(root, '资料'), { recursive: true })
  writeFileSync(join(root, '资料', '台账.csv'), 'a,b\n1,2\n')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  const config = { dbPath: join(dir, 'eab.db'), dataDir: dir } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' } as ServerDeps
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
    instructions,
    cloudRefs: [],
  } as ActiveSpace
  return { dir, root, deps, actor, space }
}

type ActorArg = Parameters<typeof executeTool>[1]
type SpaceArg = Parameters<typeof executeTool>[4]

async function stat(
  ctx: { deps: ServerDeps; actor: { __ctx?: never } } | { deps: ServerDeps; actor: unknown },
  space: unknown,
  path: string,
) {
  const { deps, actor } = ctx as { deps: ServerDeps; actor: ActorArg }
  return (await executeTool(deps, actor, 'fs.stat', { path }, space as SpaceArg, {})) as Record<string, unknown>
}

describe('fs.stat 文件体检', () => {
  it('项目内文件返回大小、时间与相对路径，且不改动任何东西', async () => {
    const ctx = setup()
    try {
      const info = await stat(ctx, ctx.space, '资料/台账.csv')
      expect(info.type).toBe('file')
      expect(info.name).toBe('台账.csv')
      expect(info.relPath).toBe('资料/台账.csv')
      expect(info.size).toBeGreaterThan(0)
      expect(info.locked).toBe(false)
      expect(info.wrote).toBe(false)
      expect(typeof info.updatedAt).toBe('string')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('项目内目录返回 type=directory', async () => {
    const ctx = setup()
    try {
      const info = await stat(ctx, ctx.space, '资料')
      expect(info.type).toBe('dir')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('文件不存在时报 NOT_FOUND 而不是编一份假数据', async () => {
    const ctx = setup()
    try {
      await expect(stat(ctx, ctx.space, '资料/不存在.csv')).rejects.toMatchObject({ code: 'EAB_NOT_FOUND' })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('云空间里的相对路径直接拒绝，并指向正确做法', async () => {
    const ctx = setup()
    try {
      const cloud = { kind: 'cloud', id: 'cp1', name: '云项目', prefix: 'p/0001' }
      await expect(stat(ctx, cloud, '资料/台账.csv')).rejects.toMatchObject({ code: 'EAB_VALIDATION' })
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })
})

describe('EAB.md 项目指令注入', () => {
  it('项目根有 EAB.md 时与项目档案合并，文件内容带小标题', async () => {
    const ctx = setup('这个项目只做重庆区域的车站改造。')
    try {
      writeFileSync(join(ctx.root, 'EAB.md'), '# 规矩\n- 报告一律 A4 纸\n- 金额单位用元\n')
      const merged = await localProjectInstructions(ctx.deps, ctx.space as never, { companyId: 'c1', userId: 'u1' })
      expect(merged).toContain('[项目档案]')
      expect(merged).toContain('只做重庆区域')
      expect(merged).toContain('[项目根 EAB.md]')
      expect(merged).toContain('报告一律 A4 纸')
      expect(merged.indexOf('[项目档案]')).toBeLessThan(merged.indexOf('[项目根 EAB.md]'))
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('没有 EAB.md 时原样返回项目档案', async () => {
    const ctx = setup('只有档案这一句。')
    try {
      const merged = await localProjectInstructions(ctx.deps, ctx.space as never, { companyId: 'c1', userId: 'u1' })
      expect(merged).toBe('只有档案这一句。')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('只有 EAB.md 时也能单独生效，并截断到 8000 字', async () => {
    const ctx = setup('')
    try {
      writeFileSync(join(ctx.root, 'EAB.md'), `# 规矩\n${'很长的规则。'.repeat(3000)}`)
      const merged = await localProjectInstructions(ctx.deps, ctx.space as never, { companyId: 'c1', userId: 'u1' })
      expect(merged.startsWith('# 规矩')).toBe(true)
      expect(merged).not.toContain('[项目档案]')
      expect(merged.length).toBeLessThanOrEqual(8000)
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })

  it('EAB.md 不存在但 .eab/instructions.md 在时用兜底文件', async () => {
    const ctx = setup('')
    try {
      mkdirSync(join(ctx.root, '.eab'), { recursive: true })
      writeFileSync(join(ctx.root, '.eab', 'instructions.md'), '兜底规矩：写文件前先说一声。')
      const merged = await localProjectInstructions(ctx.deps, ctx.space as never, { companyId: 'c1', userId: 'u1' })
      expect(merged).toContain('兜底规矩')
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true })
    }
  })
})
