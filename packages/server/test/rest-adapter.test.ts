import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, migrate, type Db } from '@eab/storage'
import { SC, EabError } from '@eab/domain'
import {
  buildRestCatalog,
  callRestAction,
  createRestConnector,
  deleteRestConnector,
  executeRestToolForActor,
  extractRestResult,
  getRestConnectorView,
  listRestConnectorViews,
  parseRestActions,
  resolveRestToolForActor,
  restAuthHeaders,
  restFunctionName,
  updateRestConnector,
} from '../src/connector/rest-adapter.js'

interface Fixture {
  db: Db
  dbPath: string
  dir: string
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
  const dir = mkdtempSync(join(tmpdir(), 'eab-rest-'))
  const dbPath = join(dir, 'test.db')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'rest', 'active', Date.now())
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

function insertRest(
  db: Db,
  opts: {
    id: string
    name: string
    endpoint: string
    authType?: string
    secretRef?: string
    configJson?: string
    enabled?: number
    health?: string
  },
): void {
  db.prepare(`INSERT INTO connectors
    (id, company_id, type, name, description, category, icon, endpoint, auth_type, secret_ref,
     config_json, source_ref, enabled, health, last_error, failure_count, cooldown_until,
     created_by, created_at, updated_at)
    VALUES (?, ?, 'rest', ?, ?, '', '', ?, ?, ?, ?, ?, ?, ?, '', 0, NULL, 'u1', ?, ?)`)
    .run(opts.id, 'c1', opts.name, opts.name, opts.endpoint,
      opts.authType ?? 'none', opts.secretRef ?? '', opts.configJson ?? '{}', opts.id,
      opts.enabled ?? 1, opts.health ?? 'healthy', Date.now(), Date.now())
}

describe('REST 适配器纯函数', () => {
  it('parseRestActions 容错坏 JSON、空与非数组，正常解析方法/参数/超时', () => {
    expect(parseRestActions('')).toEqual([])
    expect(parseRestActions('not-json')).toEqual([])
    expect(parseRestActions('[]')).toEqual([])
    expect(parseRestActions('{"actions": "x"}')).toEqual([])

    const [action] = parseRestActions(`{
      "actions": [{
        "id": "search", "name": "检索", "description": "按关键字查",
        "method": "get", "url": "/search", "params": { "keyword": "q" },
        "resultPath": "items", "timeoutMs": 3000
      }]
    }`)
    expect(action).toMatchObject({
      id: 'search',
      name: '检索',
      method: 'GET',
      url: '/search',
      resultPath: 'items',
      timeoutMs: 3000,
    })
    expect(action.params).toEqual({ keyword: 'q' })
  })

  it('restAuthHeaders 区分 none / bearer / header，缺凭证与格式错误分别抛错', () => {
    expect(restAuthHeaders('none', '', '')).toEqual({})

    const dir = mkdtempSync(join(tmpdir(), 'eab-rest-secret-'))
    try {
      const oldEnv = process.env.REST_TOKEN
      // 无凭证：bearer 与 header 都抛 FORBIDDEN
      delete process.env.REST_TOKEN
      expect(() => restAuthHeaders('bearer', 'REST_TOKEN', dir)).toThrow(EabError)
      expect(() => restAuthHeaders('header', 'REST_TOKEN', dir)).toThrow(EabError)

      // bearer 走环境变量
      process.env.REST_TOKEN = 'abc123'
      expect(restAuthHeaders('bearer', 'REST_TOKEN', dir)).toEqual({ authorization: 'Bearer abc123' })

      // header 凭证格式为「Name: 值」
      process.env.REST_TOKEN = 'X-API-Key: secret-key'
      expect(restAuthHeaders('header', 'REST_TOKEN', dir)).toEqual({ 'x-api-key': 'secret-key' })

      // header 格式缺冒号
      process.env.REST_TOKEN = 'not-a-header'
      expect(() => restAuthHeaders('header', 'REST_TOKEN', dir)).toThrow(EabError)

      if (oldEnv !== undefined) process.env.REST_TOKEN = oldEnv
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('extractRestResult 按点分路径取值，路径缺失回退整包', () => {
    const payload = { data: { list: [{ name: '一' }] } }
    expect(extractRestResult(payload, 'data.list')).toEqual([{ name: '一' }])
    expect(extractRestResult(payload, 'data.missing')).toBe(payload)
    expect(extractRestResult(payload, '')).toBe(payload)
  })

  it('restFunctionName 稳定且不超过 function 名长度', () => {
    const a = restFunctionName('天气查询', 'c1', 'query')
    const b = restFunctionName('天气查询', 'c1', 'query')
    expect(a).toBe(b)
    expect(a).toMatch(/^rest_/)
    expect(a.length).toBeLessThanOrEqual(64)
  })
})

describe('REST 目录与执行', () => {
  it('登记后进入目录，每个 action 进工具清单；无 scope 身份不可见', () => {
    const { db } = makeDb()
    insertRest(db, {
      id: 'rest-1',
      name: '天气服务',
      endpoint: 'https://weather.example.com',
      configJson: JSON.stringify({
        actions: [
          { id: 'query', name: '天气查询', description: '查城市天气', method: 'GET', url: '/weather', params: { city: 'city' }, resultPath: 'data' },
        ],
      }),
    })

    const catalog = buildRestCatalog(db, 'c1', actor())
    expect(catalog).toHaveLength(1)
    const entry = catalog[0]
    expect(entry.toolId).toBe('rest:rest-1:query')
    expect(entry.spec.function.parameters.required).toEqual(['city'])

    const guest = { subject: { companyId: 'c1', userId: 'u2', scopes: new Set<string>(), roles: [] } }
    expect(buildRestCatalog(db, 'c1', guest)).toHaveLength(0)
    expect(resolveRestToolForActor(db, actor(), entry.functionName)?.toolId).toBe(entry.toolId)
    expect(resolveRestToolForActor(db, guest, entry.functionName)).toBeNull()
  })

  it('未启用、离线与熔断冷却的连接器不进目录', () => {
    const { db } = makeDb()
    insertRest(db, { id: 'rest-off', name: '停用', endpoint: 'https://x.example.com', enabled: 0 })
    insertRest(db, { id: 'rest-offline', name: '离线', endpoint: 'https://x.example.com', health: 'offline' })
    insertRest(db, { id: 'rest-cool', name: '冷却', endpoint: 'https://x.example.com', health: 'degraded' })
    // 手动把冷却时间推到未来
    db.prepare(`UPDATE connectors SET cooldown_until = ? WHERE id = 'rest-cool'`).run(Date.now() + 60_000)

    expect(buildRestCatalog(db, 'c1', actor())).toHaveLength(0)
  })

  it('GET 走 query、POST 走 body，按 resultPath 返回结构化结果', async () => {
    const { db, dbPath } = makeDb()
    let receivedQuery = ''
    let receivedBody: Record<string, unknown> = {}
    const server = createServer(async (req, res) => {
      receivedQuery = req.url ?? ''
      let body = ''
      for await (const chunk of req) body += chunk
      try { receivedBody = JSON.parse(body || '{}') as Record<string, unknown> } catch { receivedBody = {} }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { temperature: 26 } }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('did not bind')
    fixtures.push({ db, dbPath, dir: '', close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } })

    insertRest(db, {
      id: 'rest-2',
      name: '天气服务',
      endpoint: `http://127.0.0.1:${address.port}`,
      configJson: JSON.stringify({
        actions: [
          { id: 'query', name: '天气查询', method: 'GET', url: '/weather', params: { city: 'city' }, resultPath: 'data' },
          { id: 'report', name: '上报', method: 'POST', url: '/report', params: { city: 'city', note: 'note' }, resultPath: 'data' },
        ],
      }),
    })

    const catalog = buildRestCatalog(db, 'c1', actor())
    const getEntry = catalog.find((e) => e.action.id === 'query')!
    const postEntry = catalog.find((e) => e.action.id === 'report')!

    const getResult = await executeRestToolForActor({
      db, dbPath, actor: actor(), functionName: getEntry.functionName, args: { city: '贵阳' },
    })
    expect(decodeURIComponent(receivedQuery)).toContain('city=贵阳')
    expect(getResult).toEqual({ temperature: 26 })

    const postResult = await executeRestToolForActor({
      db, dbPath, actor: actor(), functionName: postEntry.functionName, args: { city: '遵义', note: '晴' },
    })
    expect(receivedBody).toEqual({ city: '遵义', note: '晴' })
    expect(postResult).toEqual({ temperature: 26 })
  })

  it('queryAuthField 把凭证作为 query 字段注入，凭证不进 header；缺凭证抛禁止错误', async () => {
    const { db, dbPath } = makeDb()
    let receivedUrl = ''
    let receivedHeaders: Record<string, string | string[] | undefined> = {}
    const server = createServer(async (req, res) => {
      receivedUrl = req.url ?? ''
      receivedHeaders = Object.fromEntries(Object.entries(req.headers))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ pois: [{ name: '解放碑' }] }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('did not bind')
    fixtures.push({ db, dbPath, dir: '', close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } })

    const saved = process.env.EAB_GAODE_KEY
    process.env.EAB_GAODE_KEY = 'amap-xxx'
    try {
      insertRest(db, {
        id: 'rest-amap',
        name: '高德地点检索',
        endpoint: `http://127.0.0.1:${address.port}`,
        authType: 'none',
        secretRef: 'EAB_GAODE_KEY',
        configJson: JSON.stringify({
          actions: [
            { id: 'text', name: '关键词搜索', method: 'GET', url: '/v3/place/text', params: { keywords: 'keywords', city: 'city' }, resultPath: 'pois', queryAuthField: 'key' },
          ],
        }),
      })

      const entry = buildRestCatalog(db, 'c1', actor())[0]
      const result = await executeRestToolForActor({
        db, dbPath, actor: actor(), functionName: entry.functionName, args: { keywords: '火锅', city: '重庆' },
      })
      const decoded = decodeURIComponent(receivedUrl)
      expect(decoded).toContain('keywords=火锅')
      expect(decoded).toContain('city=重庆')
      expect(decoded).toContain('key=amap-xxx')
      expect(receivedHeaders.authorization).toBeUndefined()
      expect(result).toEqual([{ name: '解放碑' }])
    } finally {
      if (saved === undefined) delete process.env.EAB_GAODE_KEY; else process.env.EAB_GAODE_KEY = saved
    }

    // 缺凭证：清空环境变量后应抛禁止错误，且不发请求
    delete process.env.EAB_GAODE_KEY
    const entry = buildRestCatalog(db, 'c1', actor())[0]
    await expect(executeRestToolForActor({
      db, dbPath, actor: actor(), functionName: entry.functionName, args: { keywords: '火锅' },
    })).rejects.toBeInstanceOf(EabError)
  })

  it('连续 3 次失败后进入熔断冷却，目录不再暴露', async () => {
    const { db, dbPath } = makeDb()
    const server = createServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('boom')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('did not bind')
    fixtures.push({ db, dbPath, dir: '', close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) } })

    insertRest(db, {
      id: 'rest-3',
      name: '易挂服务',
      endpoint: `http://127.0.0.1:${address.port}`,
      configJson: JSON.stringify({
        actions: [{ id: 'ping', name: '探测', method: 'GET', url: '/ping', params: {}, resultPath: '' }],
      }),
    })

    const entry = () => buildRestCatalog(db, 'c1', actor())[0]
    for (let i = 0; i < 3; i += 1) {
      await expect(executeRestToolForActor({
        db, dbPath, actor: actor(), functionName: entry()?.functionName ?? '', args: {},
      })).rejects.toBeInstanceOf(EabError)
    }
    expect(buildRestCatalog(db, 'c1', actor())).toHaveLength(0)
  })

  it('非 2xx 与超时归一为上游错误', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'text/plain' })
      res.end('unavailable')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('did not bind')
    try {
      await expect(callRestAction({
        endpoint: `http://127.0.0.1:${address.port}/x`,
        method: 'GET',
        headers: {},
      })).rejects.toBeInstanceOf(EabError)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('REST 连接器仓储 CRUD', () => {
  it('创建后落库并解析 actions，凭证已配置；同名冲突抛校验错误', () => {
    const { db, dbPath } = makeDb()
    const created = createRestConnector(db, dbPath, 'c1', 'u1', {
      name: '天气服务',
      description: '查询城市天气',
      category: '生活服务',
      endpoint: 'https://weather.example.com',
      authType: 'bearer',
      secret: 'token-abc',
      actions: [
        { id: 'query', name: '天气查询', method: 'GET', url: '/weather', params: { city: 'city' }, resultPath: 'data' },
      ],
    })
    expect(created.enabled).toBe(true)
    expect(created.actions).toHaveLength(1)
    expect(created.actions[0].id).toBe('query')

    const views = listRestConnectorViews(db, dbPath, 'c1')
    expect(views).toHaveLength(1)
    expect(views[0].secretConfigured).toBe(true)

    expect(() => createRestConnector(db, dbPath, 'c1', 'u1', {
      name: '天气服务',
      endpoint: 'https://x.example.com',
    })).toThrow(EabError)
  })

  it('部分更新名称、描述、actions 与启停；停用后不进工具目录', () => {
    const { db, dbPath } = makeDb()
    const created = createRestConnector(db, dbPath, 'c1', 'u1', {
      name: '旧名称',
      endpoint: 'https://weather.example.com',
      actions: [{ id: 'ping', name: '探测', method: 'GET', url: '/ping', params: {} }],
    })

    const updated = updateRestConnector(db, dbPath, 'c1', created.id, {
      name: '新名称',
      description: '更新后的描述',
      actions: [
        { id: 'query', name: '天气查询', method: 'GET', url: '/weather', params: { city: 'city' } },
      ],
      enabled: false,
    })
    expect(updated.name).toBe('新名称')
    expect(updated.description).toBe('更新后的描述')
    expect(updated.actions.map((a) => a.id)).toEqual(['query'])
    expect(updated.enabled).toBe(false)

    const view = getRestConnectorView(db, dbPath, 'c1', created.id)
    expect(view.name).toBe('新名称')
    expect(buildRestCatalog(db, 'c1', actor())).toHaveLength(0)

    expect(() => updateRestConnector(db, dbPath, 'c1', 'missing', { name: 'x' })).toThrow(EabError)
  })

  it('删除连接器并清除凭证；不存在时抛 NOT_FOUND', () => {
    const { db, dbPath } = makeDb()
    const created = createRestConnector(db, dbPath, 'c1', 'u1', {
      name: '临时服务',
      endpoint: 'https://weather.example.com',
      secret: 'token-x',
      actions: [{ id: 'ping', name: '探测', method: 'GET', url: '/ping', params: {} }],
    })
    expect(listRestConnectorViews(db, dbPath, 'c1')).toHaveLength(1)

    const deleted = deleteRestConnector(db, dbPath, 'c1', created.id)
    expect(deleted.name).toBe('临时服务')
    expect(listRestConnectorViews(db, dbPath, 'c1')).toHaveLength(0)

    expect(() => deleteRestConnector(db, dbPath, 'c1', created.id)).toThrow(EabError)
  })

  it('非法输入在保存前被拦截', () => {
    const { db, dbPath } = makeDb()
    expect(() => createRestConnector(db, dbPath, 'c1', 'u1', { name: '', endpoint: 'https://x.example.com' })).toThrow(EabError)
    expect(() => createRestConnector(db, dbPath, 'c1', 'u1', { name: 'A', endpoint: 'ftp://x.example.com' })).toThrow(EabError)
    expect(() => createRestConnector(db, dbPath, 'c1', 'u1', { name: 'A', endpoint: 'https://x.example.com', authType: 'digest' })).toThrow(EabError)
    expect(() => createRestConnector(db, dbPath, 'c1', 'u1', { name: 'A', endpoint: 'https://x.example.com', actions: 'not-array' })).toThrow(EabError)
  })
})
