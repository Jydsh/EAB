import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { migrate, openDatabase } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { ActiveSpace } from '../src/space.js'
import { executeTool } from '../src/routes/tools.js'

function makeDocx(text: string): Buffer {
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
      ),
      'word/_rels/document.xml.rels': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`,
      ),
      'word/document.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body>
</w:document>`,
      ),
    }),
  )
}

function docxText(buffer: Buffer): string {
  const files = unzipSync(new Uint8Array(buffer))
  return strFromU8(files['word/document.xml']).replace(/<[^>]+>/g, '')
}

function setup(mode: 'read_write' | 'read_only' = 'read_write') {
  const dir = mkdtempSync(join(tmpdir(), 'eab-office-local-'))
  const root = join(dir, '项目')
  mkdirSync(join(root, '周报'), { recursive: true })
  writeFileSync(join(root, '周报', '十月.docx'), makeDocx('本月完成三项巡检'))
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
    mode,
    allowSensitive: false,
    deviceId: null,
    instructions: '',
    cloudRefs: [],
  } as ActiveSpace
  return { dir, root, deps, actor, space, filePath: join(root, '周报', '十月.docx') }
}

type ActorArg = Parameters<typeof executeTool>[1]
type SpaceArg = Parameters<typeof executeTool>[4]

describe('office 工具直接读写本地项目文件', () => {
  it('按项目相对路径读取并原地改写 docx', async () => {
    const { dir, deps, actor, space, filePath } = setup()
    try {
      const outline = (await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.read_outline',
        { path: '周报/十月.docx' },
        space as unknown as SpaceArg,
        {},
      )) as { name: string; elements: Array<{ text: string }> }
      expect(outline.name).toBe('十月.docx')
      expect(JSON.stringify(outline)).toContain('本月完成三项巡检')

      const found = (await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.find',
        { path: '周报/十月.docx', query: '三项巡检' },
        space as unknown as SpaceArg,
        {},
      )) as { matches: Array<{ elementId: string }> }
      expect(found.matches.length).toBe(1)

      const replaced = (await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.replace',
        {
          path: '周报/十月.docx',
          elementId: found.matches[0].elementId,
          find: '三项巡检',
          newText: '五项巡检',
        },
        space as unknown as SpaceArg,
        {},
      )) as { wrote: boolean; relPath: string }
      expect(replaced.wrote).toBe(true)
      expect(replaced.relPath).toBe('周报/十月.docx')
      expect(docxText(readFileSync(filePath))).toContain('五项巡检')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('只读项目拒绝写回，且原文件保持不变', async () => {
    const { dir, deps, actor, space, filePath } = setup('read_only')
    const before = readFileSync(filePath)
    try {
      await expect(
        executeTool(
          deps,
          actor as unknown as ActorArg,
          'office.replace',
          { path: '周报/十月.docx', find: '三项巡检', replace: '五项巡检' },
          space as unknown as SpaceArg,
          {},
        ),
      ).rejects.toThrow()
      expect(readFileSync(filePath).equals(before)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('本地文件的 office.versions 降级为 supported:false', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      const versions = (await executeTool(
        deps,
        actor as unknown as ActorArg,
        'office.versions',
        { path: '周报/十月.docx', action: 'list' },
        space as unknown as SpaceArg,
        {},
      )) as { supported: boolean; count: number; wrote: boolean }
      expect(versions).toMatchObject({ supported: false, count: 0, wrote: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('项目里没有这个文件时给出可执行的提示', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      await expect(
        executeTool(
          deps,
          actor as unknown as ActorArg,
          'office.read_outline',
          { path: '周报/十一月.docx' },
          space as unknown as SpaceArg,
          {},
        ),
      ).rejects.toThrow(/没有找到/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('绝对路径但没有绑定桌面电脑时明确报错，不去读服务端本机', async () => {
    const { dir, deps, actor, space } = setup()
    try {
      await expect(
        executeTool(
          deps,
          actor as unknown as ActorArg,
          'office.read_outline',
          { path: 'D:\\资料\\外部周报.docx' },
          space as unknown as SpaceArg,
          {},
        ),
      ).rejects.toThrow(/没有绑定桌面电脑/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
