import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase, migrate } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import type { RequestActor } from '../src/session.js'
import { resolveChatAttachments } from '../src/routes/chat.js'
import { saveUserWorkspaceFile } from '../src/routes/workspace.js'

// 1x1 PNG；附件入口校验魔数，不能用假 Buffer 冒充。
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function testDeps() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-chat-any-space-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.exec('PRAGMA foreign_keys = OFF')
  const config = { dbPath: join(dir, 'eab.db'), dataDir: dir } as ServerConfig
  const deps: ServerDeps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' }
  const actor = {
    subject: {
      companyId: 'c1',
      userId: 'u_owner',
      status: 'active',
      deptId: 'd1',
      deptPath: '/d1',
      deptChain: [],
      roles: [],
    },
    person: {
      id: 'u_owner',
      name: '附件本人',
      title: null,
      deptId: 'd1',
      deptPath: '/d1',
      deptName: '测试部门',
      companyId: 'c1',
      companyName: '测试公司',
    },
  } as unknown as RequestActor
  return { deps, actor }
}

describe('非云空间会话也按文件 ID 读取附件', () => {
  it('项目会话（spaceKind=none）引用图片时内联成 dataUrl', async () => {
    const { deps, actor } = testDeps()
    const saved = saveUserWorkspaceFile(deps, actor, {
      relPath: '对话附件/2026-12-04/upload-1/现场.png',
      buffer: PNG_1X1,
      mime: 'image/png',
    })

    const [item] = await resolveChatAttachments(
      deps,
      actor,
      [{ name: '现场.png', size: PNG_1X1.length, type: 'image/png', workspaceFileId: saved.id }],
      'none',
    )

    expect(item.workspaceFileId).toBe(saved.id)
    expect(item.dataUrl?.startsWith('data:image/png;base64,')).toBe(true)
    expect(item.size).toBe(PNG_1X1.length)
  })

  it('项目会话引用文本时读回正文，不以客户端声明的 name/size 为准', async () => {
    const { deps, actor } = testDeps()
    const saved = saveUserWorkspaceFile(deps, actor, {
      relPath: '对话附件/2026-12-04/upload-1/记录.txt',
      buffer: Buffer.from('会议记录正文', 'utf8'),
      mime: 'text/plain',
    })

    const [item] = await resolveChatAttachments(
      deps,
      actor,
      [{ name: '伪造名.txt', size: 1, type: 'text/plain', workspaceFileId: saved.id }],
      'none',
    )

    expect(item.name).toBe('记录.txt')
    expect(item.text).toBe('会议记录正文')
    expect(item.size).toBe(Buffer.byteLength('会议记录正文', 'utf8'))
  })

  it('超过 40 个附件时明确报错，不静默丢掉后面的附件', async () => {
    const { deps, actor } = testDeps()
    const many = Array.from({ length: 41 }, (_, index) => ({
      name: `图-${index}.png`,
      size: PNG_1X1.length,
      type: 'image/png',
    }))
    await expect(resolveChatAttachments(deps, actor, many, 'none')).rejects.toThrow(/最多 40 个/)
  })
})
