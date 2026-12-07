import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase } from '@eab/storage'
import { SC } from '@eab/domain'
import { unzipSync } from 'fflate'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { ActiveSpace } from '../src/space.js'
import { executeTool } from '../src/routes/tools.js'
import { describeOfficeTemplates, findOfficeTemplate, listOfficeTemplates, renderOfficeTemplate } from '../src/office-template.js'
import { checkOfficeDocument } from '../src/office-check.js'
import { readDocxOutline } from '../src/office-content.js'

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
