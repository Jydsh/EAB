import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { RequestActor } from '../src/auth/session.js'
import { retrieveSpaceDocs, shouldRetrieveSpace, spaceDocsBlock, spaceRetrievalTokens } from '../src/space/space-retrieval.js'
import { saveUserWorkspaceFile } from '../src/routes/workspace.js'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function testDeps() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-space-retrieval-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  const config = { dbPath: join(dir, 'eab.db'), dataDir: dir } as ServerConfig
  const deps: ServerDeps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' }
  const actor = {
    subject: { companyId: 'c1', userId: 'u_test', status: 'active', deptId: 'd_test', deptPath: '/d_test', deptChain: [], roles: [] },
  } as unknown as RequestActor
  return { db, deps, actor }
}

/** 往个人云空间放一份文本文件；`saveUserWorkspaceFile` 会压平目录，带子目录的路径在这里补回来。 */
function putFile(deps: ServerDeps, actor: RequestActor, relPath: string, text: string): string {
  const saved = saveUserWorkspaceFile(deps, actor, { relPath, buffer: Buffer.from(text), channel: 'web' })
  if (saved.relPath !== relPath) {
    const target = join(saved.root, relPath)
    mkdirSync(dirname(target), { recursive: true })
    renameSync(join(saved.root, saved.relPath), target)
    deps.db
      .prepare('UPDATE workspace_files SET rel_path = ?, name = ? WHERE id = ?')
      .run(relPath, relPath.split('/').pop() ?? relPath, saved.id)
  }
  return saved.id
}

describe('资料库检索：切词与触发', () => {
  it('中文按停用词切块并削掉首尾虚字，最多 6 个', () => {
    expect(spaceRetrievalTokens('帮我看看云空间里那份闸机台账写了什么')).toEqual(['云空间', '闸机台账'])
    expect(spaceRetrievalTokens('有没有关于 ATS 系统 的 报告 和 合同 以及 纪要 清单 记录 表格')).toHaveLength(6)
    expect(spaceRetrievalTokens('a b xx')).toEqual([])
    expect(spaceRetrievalTokens('你好')).toEqual(['你好'])
  })

  it('只有问资料类问题才自动检索，纯写作/闲聊不扫盘', () => {
    expect(shouldRetrieveSpace('云空间里那份闸机台账写了什么')).toBe(true)
    expect(shouldRetrieveSpace('维保合同那份文档里写了什么')).toBe(true)
    expect(shouldRetrieveSpace('帮我写一段产品介绍文案')).toBe(false)
    expect(shouldRetrieveSpace('帮我写一份月度总结报告')).toBe(false)
    expect(shouldRetrieveSpace('你好')).toBe(false)
  })
})

describe('资料库检索：云空间命中', () => {
  it('命中正文并带回文件 id、行号与片段', () => {
    const { deps, actor } = testDeps()
    putFile(deps, actor, '台账/闸机台账.md', '# 闸机台账\n\n一号线闸机共 24 台，本周故障 2 台。\n二号线闸机共 18 台。\n')
    putFile(deps, actor, '随笔.md', '今天天气不错。\n')

    const result = retrieveSpaceDocs(deps, actor, '云空间里的闸机台账写了什么')
    expect(result.hits.length).toBeGreaterThan(0)
    const top = result.hits[0]
    expect(top.path).toBe('台账/闸机台账.md')
    expect(top.name).toBe('闸机台账.md')
    expect(top.fileId).toBeTruthy()
    // 摘要挑正文行（第 3 行），不拿 # 标题当片段。
    expect(top.line).toBe(3)
    expect(top.snippet).toContain('一号线闸机共 24 台')
    expect(top.updatedAt).toBeGreaterThan(0)
    expect(result.hits.every((hit) => hit.path !== '随笔.md')).toBe(true)
  })

  it('文件名命中也能召回，但正文命中排在前面', () => {
    const { deps, actor } = testDeps()
    putFile(deps, actor, '合同/维保合同-2026.md', '甲方：某公司。\n乙方：某维保公司。\n')
    putFile(deps, actor, '备忘.md', '维保合同续签时记得核对金额。\n')

    const result = retrieveSpaceDocs(deps, actor, '维保合同那份文件里写了什么')
    const paths = result.hits.map((hit) => hit.path)
    expect(paths).toContain('合同/维保合同-2026.md')
    expect(paths).toContain('备忘.md')
    // 文件名命中权重更高，合同文件应排在纯正文命中的备忘之前。
    expect(paths.indexOf('合同/维保合同-2026.md')).toBeLessThan(paths.indexOf('备忘.md'))
  })

  it('只被一个很短的通用词命中的文件不进结果（比如「出处」）', () => {
    const { deps, actor } = testDeps()
    putFile(deps, actor, '闸机台账.md', '# 闸机台账\n一号线闸机共 24 台。\n')
    putFile(deps, actor, '杂项.md', '出处：内部资料。\n')

    const result = retrieveSpaceDocs(deps, actor, '云空间里的闸机台账写了什么，给出出处')
    const paths = result.hits.map((hit) => hit.path)
    expect(paths).toContain('闸机台账.md')
    expect(paths).not.toContain('杂项.md')
  })

  it('版本快照与内部目录不算资料', () => {
    const { deps, actor } = testDeps()
    putFile(deps, actor, '台账.md', '# 台账\n一号线闸机台账共 24 台。\n')
    putFile(deps, actor, '_versions/台账-旧版本.md', '一号线闸机台账共 24 台。\n')

    const result = retrieveSpaceDocs(deps, actor, '云空间里的闸机台账写了什么')
    expect(result.hits.map((hit) => hit.path)).toEqual(['台账.md'])
  })

  it('没有命中时返回空结果，不编造出处', () => {
    const { deps, actor } = testDeps()
    const result = retrieveSpaceDocs(deps, actor, '云空间里关于火星基地的图纸写了什么')
    expect(result.hits).toEqual([])
    expect(result.tokens.length).toBeGreaterThan(0)
    expect(spaceDocsBlock(result)).toBe('')
  })

  it('最多回 4 个文件，避免把整棵树塞进上下文', () => {
    const { deps, actor } = testDeps()
    for (let i = 0; i < 7; i += 1) {
      putFile(deps, actor, `巡检记录/记录-${i}.md`, '巡检记录：闸机读卡异常已处理。\n')
    }
    const result = retrieveSpaceDocs(deps, actor, '云空间里的巡检记录写了什么')
    expect(result.hits).toHaveLength(4)
  })
})

describe('资料库检索：提示词片段', () => {
  it('片段块带路径与行号，并要求用编号标注出处', () => {
    const block = spaceDocsBlock({
      hits: [
        { fileId: 'f1', name: '闸机台账.md', path: '台账/闸机台账.md', line: 3, snippet: '一号线闸机共 24 台', score: 4, updatedAt: 1 },
        { fileId: null, name: '巡检记录.md', path: '巡检记录.md', line: null, snippet: '巡检记录.md', score: 2, updatedAt: null },
      ],
      tokens: ['闸机台账'],
      filesScanned: 12,
      truncated: false,
    })
    expect(block).toContain('台账/闸机台账.md 第 3 行：一号线闸机共 24 台')
    expect(block).toContain('2. 巡检记录.md：巡检记录.md')
    expect(block).toContain('[资料1]')
    expect(block).toContain('这份资料里没写')
  })
})
