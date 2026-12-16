import { describe, expect, it, afterEach, beforeEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase } from '@eab/storage'
import { SC } from '@eab/domain'
import { unzipSync } from 'fflate'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { ActiveSpace } from '../src/space.js'
import { executeTool } from '../src/routes/tools.js'
import { describeOfficeTemplates, findOfficeTemplate, listOfficeTemplates, officeTemplatesDir, renderOfficeTemplate } from '../src/office/office-template.js'
import { checkOfficeDocument } from '../src/office/office-check.js'
import { readDocxOutline } from '../src/office/office-content.js'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-office-template-'))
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
  } as ActiveSpace
  return { dir, root, deps, actor, space }
}

type ActorArg = Parameters<typeof executeTool>[1]
type SpaceArg = Parameters<typeof executeTool>[4]

function readZipPart(file: string, part: string): string {
  const files = unzipSync(new Uint8Array(readFileSync(file)))
  return new TextDecoder().decode(files[part])
}

describe('office 模板库目录', () => {
  // 开发机上 EAB_HOME 往往指到 .eab-dev，目录里可能真有用户的模板文件；
  // 这一组只验内置五个，必须先指到一个空目录，否则断言会随机器环境飘。
  const originalDir = process.env.EAB_TEMPLATE_DIR
  let emptyDir = ''

  beforeEach(() => {
    emptyDir = mkdtempSync(join(tmpdir(), 'eab-empty-templates-'))
    process.env.EAB_TEMPLATE_DIR = emptyDir
  })

  afterEach(() => {
    if (originalDir === undefined) delete process.env.EAB_TEMPLATE_DIR
    else process.env.EAB_TEMPLATE_DIR = originalDir
    if (emptyDir) rmSync(emptyDir, { recursive: true, force: true })
  })

  it('五个模板都能按 id 与中文名找到', () => {
    const ids = listOfficeTemplates().map((item) => item.id)
    expect(ids).toEqual(['weekly', 'minutes', 'report', 'ledger', 'checklist'])
    expect(findOfficeTemplate('周报')?.id).toBe('weekly')
    expect(findOfficeTemplate('会议纪要')?.id).toBe('minutes')
    expect(findOfficeTemplate('隐患台账')?.id).toBe('ledger')
    expect(findOfficeTemplate('帮我写个周报')?.id).toBe('weekly')
    expect(findOfficeTemplate('模板')).toBeNull()
    expect(describeOfficeTemplates()).toContain('周报(weekly, docx)')
  })

  it('变量填进去，没填的不留 {{ }}', () => {
    const output = renderOfficeTemplate('weekly', { title: '第二周周报', author: '何工' })
    expect(output?.kind).toBe('docx')
    const markdown = output?.kind === 'docx' ? output.markdown : ''
    expect(markdown).toContain('# 第二周周报')
    expect(markdown).toContain('何工')
    expect(markdown).not.toContain('{{')
  })

  it('未知模板返回 null', () => {
    expect(renderOfficeTemplate('nope')).toBeNull()
  })
})

describe('office.create 走模板', () => {
  it('周报产出带页码与目录，且 office.check 判 ok', async () => {
    const { dir, root, deps, actor, space } = setup()
    try {
      const result = (await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.create',
        { path: '文档/周报.docx', template: 'weekly', variables: { title: '十月第二周周报', author: '何工' } },
        space as unknown as SpaceArg,
      )) as Record<string, unknown>
      expect(result.ok).not.toBe(false)
      expect(result.template).toBe('weekly')
      expect(result.pageNumbers).toBe(true)
      expect(result.toc).toBe(true)
      const file = join(root, '文档', '周报.docx')
      expect(existsSync(file)).toBe(true)
      const documentXml = readZipPart(file, 'word/document.xml')
      expect(documentXml).toContain('TOC')
      const footerXml = readZipPart(file, 'word/footer1.xml')
      expect(footerXml).toContain('PAGE')
      expect(footerXml).toContain('NUMPAGES')
      expect(readZipPart(file, 'word/settings.xml')).toContain('updateFields')

      const report = checkOfficeDocument(readFileSync(file), 'docx')
      expect(report.verdict).toBe('ok')
      expect(report.facts.hasToc).toBe(true)
      expect(report.facts.hasPageField).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('会议纪要没有目录但有页码，check 不报 no_page_field', async () => {
    const { dir, root, deps, actor, space } = setup()
    try {
      await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.create',
        { path: '文档/纪要.docx', template: '会议纪要', variables: { place: '三楼会议室', attendees: '张三、李四' } },
        space as unknown as SpaceArg,
      )
      const file = join(root, '文档', '纪要.docx')
      const report = checkOfficeDocument(readFileSync(file), 'docx')
      expect(report.issues.some((issue) => issue.code === 'docx.no_page_field')).toBe(false)
      const documentXml = readZipPart(file, 'word/document.xml')
      expect(documentXml).toContain('三楼会议室')
      expect(documentXml).not.toContain('{{')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('xlsx 模板（隐患台账）产出八列表头，check 判 ok', async () => {
    const { dir, root, deps, actor, space } = setup()
    try {
      const result = (await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.create',
        { path: '文档/隐患台账.xlsx', template: 'ledger' },
        space as unknown as SpaceArg,
      )) as Record<string, unknown>
      expect(result.template).toBe('ledger')
      expect(result.sheets).toEqual(['隐患台账'])
      const file = join(root, '文档', '隐患台账.xlsx')
      const report = checkOfficeDocument(readFileSync(file), 'xlsx')
      expect(report.verdict).toBe('ok')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('模板与扩展名不匹配时报 VALIDATION，并提示改扩展名', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      await expect(
        executeTool(
          deps,
          actor as unknown as ActorArg,
          'office.create',
          { path: '文档/周报.xlsx', template: 'weekly' },
          space as unknown as SpaceArg,
        ),
      ).rejects.toThrow(/不一致/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('不认识的模板列出可用清单', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      await expect(
        executeTool(
          deps,
          actor as unknown as ActorArg,
          'office.create',
          { path: '文档/随便.docx', template: '不存在的模板' },
          space as unknown as SpaceArg,
        ),
      ).rejects.toThrow(/没有这个模板/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('纯 content 新建的 docx 也默认带页码', async () => {
    const { dir, root, deps, actor, space } = setup()
    try {
      await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.create',
        { path: '文档/手写.docx', content: '# 手写标题\n\n正文一段。' },
        space as unknown as SpaceArg,
      )
      const file = join(root, '文档', '手写.docx')
      expect(readZipPart(file, 'word/footer1.xml')).toContain('PAGE')
      const report = checkOfficeDocument(readFileSync(file), 'docx')
      expect(report.issues.some((issue) => issue.code === 'docx.no_page_field')).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('表格后面的空段落不会把后面几段吞进同一段（<w:p/> 配平）', async () => {
    const { dir, root, deps, actor, space } = setup()
    try {
      await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.create',
        { path: '文档/周报.docx', template: 'weekly', variables: { title: '闸机运维周报' } },
        space as unknown as SpaceArg,
      )
      const outline = readDocxOutline(readFileSync(join(root, '文档', '周报.docx')))
      const texts = outline.elements
        .filter((item) => item.kind === 'paragraph')
        .map((item) => (item.kind === 'paragraph' ? item.text : ''))
      expect(texts).toContain('三、下周计划')
      expect(texts.some((text) => text.includes('三、下周计划1'))).toBe(false)
      expect(texts).toContain('一、本周完成')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('用户自定义模板目录', () => {
  const originalDir = process.env.EAB_TEMPLATE_DIR

  afterEach(() => {
    if (originalDir === undefined) delete process.env.EAB_TEMPLATE_DIR
    else process.env.EAB_TEMPLATE_DIR = originalDir
  })

  function useTemplates(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'eab-custom-template-'))
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, 'utf8')
    process.env.EAB_TEMPLATE_DIR = dir
    return dir
  }

  const MONTHLY = `---
id: monthly
name: 月报
kind: docx
keywords: 月报, 月度总结
toc: true
---
# {{title}}

{{period}} · {{author}}

## 一、本月完成

1. 
`

  const SHIFT = `---
id: shift
name: 排班表
kind: xlsx
sheet: 排班
---
| 日期 | 白班 | 夜班 |
| --- | --- | --- |
| {{date}} |  |  |
`

  it('目录位置按 EAB_TEMPLATE_DIR 走', () => {
    const dir = useTemplates({})
    try {
      expect(officeTemplatesDir()).toBe(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('自定义 docx 模板能被名字与关键词找到，变量填满', () => {
    const dir = useTemplates({ 'monthly.md': MONTHLY })
    try {
      expect(listOfficeTemplates().map((item) => item.id)).toContain('monthly')
      expect(findOfficeTemplate('月报')?.id).toBe('monthly')
      expect(findOfficeTemplate('帮我写个月度总结')?.id).toBe('monthly')
      expect(describeOfficeTemplates()).toContain('月报(monthly, docx, 自定义)')
      const output = renderOfficeTemplate('monthly', { title: '十一月月报', author: '何工' })
      expect(output?.kind).toBe('docx')
      if (output?.kind !== 'docx') throw new Error('不是 docx 模板')
      expect(output.markdown).toContain('# 十一月月报')
      expect(output.markdown).toContain('何工')
      expect(output.markdown).not.toContain('{{')
      expect(output.toc).toBe(true)
      expect(output.pageNumbers).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('自定义 xlsx 模板按 Markdown 表格出工作表', () => {
    const dir = useTemplates({ 'shift.md': SHIFT })
    try {
      const output = renderOfficeTemplate('排班表', { date: '2026-12-08' })
      expect(output?.kind).toBe('xlsx')
      if (output?.kind !== 'xlsx') throw new Error('不是 xlsx 模板')
      expect(output.sheets[0]?.name).toBe('排班')
      expect(output.sheets[0]?.rows[0]).toEqual(['日期', '白班', '夜班'])
      expect(output.sheets[0]?.rows[1]?.[0]).toBe('2026-12-08')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('坏模板不加载：xlsx 没表格、同内置 id、空正文', () => {
    const dir = useTemplates({
      'no-table.md': '---\nid: 坏表\nkind: xlsx\n---\n只有一句话\n',
      'weekly.md': '---\nid: weekly\n---\n# 冒名顶替\n',
      'empty.md': '---\nid: 空模板\n---\n\n',
      'good.md': MONTHLY,
    })
    try {
      const ids = listOfficeTemplates().map((item) => item.id)
      expect(ids).toContain('monthly')
      expect(ids).not.toContain('坏表')
      expect(ids).not.toContain('空模板')
      expect(ids.filter((id) => id === 'weekly')).toHaveLength(1)
      // 内置周报不被同名自定义模板替换
      const weekly = renderOfficeTemplate('weekly', { title: '周报' })
      expect(weekly?.kind).toBe('docx')
      expect(weekly?.kind === 'docx' ? weekly.markdown : '').toContain('一、本周完成')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('office.create 用自定义模板落地 docx，check 判 ok', async () => {
    const dir = useTemplates({ 'monthly.md': MONTHLY })
    const site = setup()
    try {
      const result = (await executeTool(
        site.deps,
        site.actor as unknown as ActorArg,
        'office.create',
        { path: '文档/月报.docx', template: 'monthly', variables: { title: '十一月月报', author: '何工' } },
        site.space as unknown as SpaceArg,
      )) as Record<string, unknown>
      expect(result.ok).not.toBe(false)
      expect(result.template).toBe('monthly')
      const file = join(site.root, '文档', '月报.docx')
      expect(existsSync(file)).toBe(true)
      expect(readZipPart(file, 'word/document.xml')).toContain('TOC')
      const report = checkOfficeDocument(readFileSync(file), 'docx')
      expect(report.verdict).toBe('ok')
      expect(report.facts.hasPageField).toBe(true)
    } finally {
      rmSync(site.dir, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('office.create 用自定义 xlsx 模板落地排班表', async () => {
    const dir = useTemplates({ 'shift.md': SHIFT })
    const site = setup()
    try {
      const result = (await executeTool(
        site.deps,
        site.actor as unknown as ActorArg,
        'office.create',
        { path: '文档/排班.xlsx', template: 'shift', variables: { date: '2026-12-08' } },
        site.space as unknown as SpaceArg,
      )) as Record<string, unknown>
      expect(result.sheets).toEqual(['排班'])
      const file = join(site.root, '文档', '排班.xlsx')
      expect(existsSync(file)).toBe(true)
      const report = checkOfficeDocument(readFileSync(file), 'xlsx')
      expect(report.verdict).not.toBe('fail')
    } finally {
      rmSync(site.dir, { recursive: true, force: true })
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
