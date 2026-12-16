import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { ActiveSpace } from '../src/space.js'
import { executeTool } from '../src/routes/tools.js'
import { readDocxOutline, readXlsxOutline } from '../src/office/office-content.js'

function setup(options: { space?: Partial<ActiveSpace> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eab-office-create-'))
  const root = join(dir, '项目')
  mkdirSync(join(root, '文档'), { recursive: true })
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
    instructions: '',
    cloudRefs: [],
    ...options.space,
  } as ActiveSpace
  return { dir, root, deps, actor, space }
}

type ActorArg = Parameters<typeof executeTool>[1]
type SpaceArg = Parameters<typeof executeTool>[4]

const MARKDOWN = [
  '# 十月周报',
  '',
  '本周完成 **三项** 巡检。',
  '',
  '- 现场调研',
  '- 需求评审',
  '',
  '| 事项 | 负责人 |',
  '| --- | --- |',
  '| 调研 | 何工 |',
].join('\n')

describe('office.create 新建 docx / xlsx', () => {
  it('按 Markdown 新建 docx，标题、列表、表格都能被内核读回', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      const result = (await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.create',
        { path: '文档/十月周报.docx', content: MARKDOWN, title: '十月周报' },
        space as unknown as SpaceArg,
        {},
      )) as { path: string; kind: string; created: boolean; wrote: boolean; operationId: string }
      expect(result.wrote).toBe(true)
      expect(result.kind).toBe('docx')
      expect(result.created).toBe(true)
      expect(result.operationId.startsWith('op_')).toBe(true)

      const target = join(dir, '项目', '文档', '十月周报.docx')
      expect(existsSync(target)).toBe(true)
      const outline = readDocxOutline(readFileSync(target), 100, { includeTableRows: true })
      const text = JSON.stringify(outline)
      expect(text).toContain('十月周报')
      expect(text).toContain('现场调研')
      expect(text).toContain('何工')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('按 sheets 新建 xlsx，表头与数据行都在', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      const result = (await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.create',
        {
          path: '文档/台账.xlsx',
          sheets: [{
            name: '台账',
            rows: [['姓名', '日期'], ['何工', '2026-10-01'], ['李工', 42]],
          }],
        },
        space as unknown as SpaceArg,
        {},
      )) as { kind: string; sheets: string[]; created: boolean }
      expect(result.kind).toBe('xlsx')
      expect(result.sheets).toEqual(['台账'])
      expect(result.created).toBe(true)

      const outline = JSON.stringify(readXlsxOutline(readFileSync(join(dir, '项目', '文档', '台账.xlsx'))))
      expect(outline).toContain('台账')
      expect(outline).toContain('何工')
      expect(outline).toContain('2026-10-01')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('xlsx 也能直接从 content 里的 Markdown 表格生成', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.create',
        { path: '文档/巡检表.xlsx', content: MARKDOWN },
        space as unknown as SpaceArg,
        {},
      )
      const outline = JSON.stringify(readXlsxOutline(readFileSync(join(dir, '项目', '文档', '巡检表.xlsx'))))
      expect(outline).toContain('负责人')
      expect(outline).toContain('调研')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('目标已存在时默认拒绝，原文件一个字节都不动', async () => {
    const { dir, deps, actor, space } = setup()
    const target = join(dir, '项目', '文档', '已存在.docx')
    writeFileSync(target, 'old')
    const before = readFileSync(target)
    try {
      await expect(
        executeTool(
          deps,
          actor as unknown as ActorArg,
          'office.create',
          { path: '文档/已存在.docx', content: '# 新内容' },
          space as unknown as SpaceArg,
          {},
        ),
      ).rejects.toThrow(/已有同名文件/)
      expect(readFileSync(target).equals(before)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('传 overwrite=true 才覆盖，并明确标记 overwritten', async () => {
    const { dir, deps, actor, space } = setup()
    const target = join(dir, '项目', '文档', '覆盖.docx')
    writeFileSync(target, 'old')
    try {
      const result = (await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.create',
        { path: '文档/覆盖.docx', content: '# 新内容', overwrite: true },
        space as unknown as SpaceArg,
        {},
      )) as { created: boolean; overwritten: boolean }
      expect(result.overwritten).toBe(true)
      expect(result.created).toBe(false)
      expect(JSON.stringify(readDocxOutline(readFileSync(target)))).toContain('新内容')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('pptx 明确说暂不支持，不生成半成品', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      await expect(
        executeTool(
          deps,
          actor as unknown as ActorArg,
          'office.create',
          { path: '文档/汇报.pptx', content: '# 标题' },
          space as unknown as SpaceArg,
          {},
        ),
      ).rejects.toThrow(/只能新建 docx 和 xlsx/)
      expect(existsSync(join(dir, '项目', '文档', '汇报.pptx'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('绝对路径但没有绑定电脑、云空间里新建，都明确报错', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      await expect(
        executeTool(
          deps,
          actor as unknown as ActorArg,
          'office.create',
          { path: 'D:\\资料\\十月周报.docx', content: '# 标题' },
          space as unknown as SpaceArg,
          {},
        ),
      ).rejects.toThrow(/本机文件服务未连接|没有绑定/)

      const cloudSpace = { kind: 'cloud' } as ActiveSpace
      await expect(
        executeTool(
          deps,
          actor as unknown as ActorArg,
          'office.create',
          { path: '十月周报.docx', content: '# 标题' },
          cloudSpace as unknown as SpaceArg,
          {},
        ),
      ).rejects.toThrow(/云空间暂不支持/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
