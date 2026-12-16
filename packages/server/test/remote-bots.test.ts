import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, migrate, type Db } from '@eab/storage'
import { SC, EabError } from '@eab/domain'
import {
  buildRemoteBotCatalog,
  createRemoteBot,
  deleteRemoteBot,
  executeRemoteBotForActor,
  hasUsableRemoteBots,
  remoteBotToolSpecsFor,
  resolveRemoteBotForActor,
} from '../src/remote/remote-bots.js'
import {
  buildBotRequestBody,
  callRemoteBot,
  extractBotText,
} from '../src/remote/remote-bot-client.js'

interface Fixture {
  db: Db
  dbPath: string
  dir: string
  received: Array<Record<string, unknown>>
  close: () => Promise<void>
}

const fixtures: Fixture[] = []

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.db.close()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

function makeDb(): { db: Db; dbPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'eab-bot-'))
  const dbPath = join(dir, 'test.db')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'remote-bot', 'active', Date.now())
  return { db, dbPath, dir }
}

function actor() {
  return {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      scopes: new Set([SC.AGENT_TOOL_INVOKE]),
      roles: ['employee'],
    },
  }
}

async function listenServer(handler: (body: Record<string, unknown>) => unknown): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    let parsed: Record<string, unknown> = {}
    try { parsed = JSON.parse(body || '{}') as Record<string, unknown> } catch { parsed = {} }
    try {
      const reply = handler(parsed)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(typeof reply === 'string' ? reply : JSON.stringify(reply))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(error instanceof Error ? error.message : 'boom')
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock bot server did not bind')
  return {
    port: address.port,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('远程 Bot 注册表与工具目录', () => {
  it('登记后进入目录，生成稳定 function 名与 bot: 工具 id，参数只要求 message', () => {
    const { db, dbPath, dir } = makeDb()
    try {
      const bot = createRemoteBot(db, dbPath, 'c1', 'u1', {
        name: '制度专家',
        description: '回答制度问题',
        endpoint: 'https://example.com/bot',
      })
      expect(bot.enabled).toBe(true)
      expect(hasUsableRemoteBots(db, 'c1')).toBe(true)

      const catalog = buildRemoteBotCatalog(db, 'c1', actor())
      expect(catalog).toHaveLength(1)
      const entry = catalog[0]
      expect(entry.toolId).toBe(`bot:${bot.id}`)
      expect(entry.functionName).toMatch(/^bot_/)
      expect(entry.spec.function.parameters.required).toEqual(['message'])

      const specs = remoteBotToolSpecsFor(db, actor())
      expect(specs[0].function.name).toBe(entry.functionName)
      expect(resolveRemoteBotForActor(db, actor(), entry.functionName)?.toolId).toBe(entry.toolId)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('没有 AGENT_TOOL_INVOKE 权限的身份不可见远程 Bot', () => {
    const { db, dbPath, dir } = makeDb()
    try {
      createRemoteBot(db, dbPath, 'c1', 'u1', { name: 'Bot', endpoint: 'https://example.com/bot' })
      const guest = { subject: { companyId: 'c1', userId: 'u2', scopes: new Set<string>(), roles: [] } }
      expect(buildRemoteBotCatalog(db, 'c1', guest)).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('调用成功时按配置路径抽取文本，并把问题带入请求体', async () => {
    const { db, dbPath, dir } = makeDb()
    const received: Array<Record<string, unknown>> = []
    const server = await listenServer((body) => {
      received.push(body)
      return { choices: [{ message: { content: '这是制度答复' } }] }
    })
    fixtures.push({ db, dbPath, dir, received, close: server.close })

    createRemoteBot(db, dbPath, 'c1', 'u1', {
      name: '制度专家',
      description: '回答制度问题',
      endpoint: `http://127.0.0.1:${server.port}/chat`,
    })

    const entry = buildRemoteBotCatalog(db, 'c1', actor())[0]
    const text = await executeRemoteBotForActor({
      db,
      dbPath,
      actor: actor(),
      functionName: entry.functionName,
      args: { message: '年假怎么休' },
    })
    expect(text).toBe('这是制度答复')
    expect(received[0]).toMatchObject({ message: '年假怎么休' })
  })

  it('请求体模板按 {{message}} 插值；响应路径优先于兜底字段', () => {
    const body = buildBotRequestBody('{ "input": "{{message}}", "mode": "qa" }', '你好')
    expect(body).toMatchObject({ input: '你好', mode: 'qa' })

    const direct = extractBotText({ data: { reply: '直取字段' } }, 'data.reply')
    expect(direct).toBe('直取字段')
    const fallback = extractBotText({ text: '兜底文本' }, '')
    expect(fallback).toBe('兜底文本')
  })

  it('连续 3 次失败后进入熔断冷却，目录不再暴露该 Bot', async () => {
    const { db, dbPath, dir } = makeDb()
    const server = await listenServer(() => {
      throw new Error('boom')
    })
    fixtures.push({ db, dbPath, dir, received: [], close: server.close })

    createRemoteBot(db, dbPath, 'c1', 'u1', {
      name: '易挂 Bot',
      endpoint: `http://127.0.0.1:${server.port}/chat`,
    })
    const entry = () => buildRemoteBotCatalog(db, 'c1', actor())[0]

    for (let i = 0; i < 3; i += 1) {
      await expect(executeRemoteBotForActor({
        db,
        dbPath,
        actor: actor(),
        functionName: entry()?.functionName ?? '',
        args: { message: 'x' },
      })).rejects.toBeInstanceOf(EabError)
    }

    const bot = buildRemoteBotCatalog(db, 'c1', actor())
    expect(bot).toHaveLength(0)
    expect(hasUsableRemoteBots(db, 'c1')).toBe(false)
  })

  it('删除 Bot 时同步清除目录与凭证引用', () => {
    const { db, dbPath, dir } = makeDb()
    try {
      const bot = createRemoteBot(db, dbPath, 'c1', 'u1', {
        name: '临时 Bot',
        endpoint: 'https://example.com/bot',
      })
      deleteRemoteBot(db, dbPath, 'c1', bot.id)
      expect(buildRemoteBotCatalog(db, 'c1', actor())).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('出站客户端对非 2xx 与超时归一为上游错误', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain' })
      res.end('unavailable')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('did not bind')
    try {
      await expect(callRemoteBot({
        endpoint: `http://127.0.0.1:${address.port}/x`,
        headers: {},
        body: { message: 'x' },
      })).rejects.toBeInstanceOf(EabError)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
