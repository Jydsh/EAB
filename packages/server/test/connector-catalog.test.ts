import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, migrate, type Db } from '@eab/storage'
import { SC } from '@eab/domain'
import { createRemoteBot } from '../src/remote/remote-bots.js'
import { buildConnectorCatalog } from '../src/connector/connector-catalog.js'
import { createConnection } from '../src/connector/connections.js'
import { healthOf, isConnectorType, CONNECTOR_TYPES } from '../src/connector/connector-types.js'

interface Fixture {
  db: Db
  dbPath: string
  dir: string
}

const fixtures: Fixture[] = []

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.db.close()
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

function makeDb(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'eab-connector-'))
  const dbPath = join(dir, 'test.db')
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'connector', 'active', Date.now())
  const fixture: Fixture = { db, dbPath, dir }
  fixtures.push(fixture)
  return fixture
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

function insertMcpServer(db: Db, opts: { id: string; name: string; enabled?: number; health?: string; tools?: Array<{ name: string; description: string }> }): void {
  db.prepare(`INSERT INTO mcp_servers
    (id, company_id, name, transport, endpoint, auth_type, secret_ref, allowed_tools_json, enabled, health, last_sync_at, last_error, failure_count, cooldown_until, created_by, created_at, updated_at)
    VALUES (?, ?, ?, 'http', 'https://mcp.example.com', 'none', '', '[]', ?, ?, ?, '', 0, NULL, 'u1', ?, ?)`)
    .run(opts.id, 'c1', opts.name, opts.enabled ?? 1, opts.health ?? 'healthy', Date.now(), Date.now(), Date.now())
  for (const [index, tool] of (opts.tools ?? []).entries()) {
    db.prepare(`INSERT INTO mcp_tools
      (id, server_id, company_id, name, description, input_schema_json, annotations_json, enabled, synced_at)
      VALUES (?, ?, ?, ?, ?, '{}', ?, 1, ?)`)
      .run(`${opts.id}-t${index}`, opts.id, 'c1', tool.name, tool.description,
        JSON.stringify({ readOnlyHint: true }), Date.now())
  }
}

function insertChannel(db: Db, opts: { id: string; provider: string; status?: string; enabled?: number; secretRef?: string; syncMode?: string }): void {
  db.prepare(`INSERT INTO channel_configs
    (id, company_id, provider, enabled, status, secret_ref, sync_mode, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(opts.id, 'c1', opts.provider, opts.enabled ?? 1, opts.status ?? 'bound',
      opts.secretRef ?? '', opts.syncMode ?? 'STREAM', Date.now(), Date.now())
}

function insertOAuth(db: Db, opts: { id: string; name: string; provider?: string; enabled?: number; description?: string; category?: string }): void {
  const config = JSON.stringify({
    provider: opts.provider ?? opts.id,
    description: opts.description ?? '',
    category: opts.category ?? '',
    scopes: ['geo:read'],
  })
  db.prepare(`INSERT INTO connectors
    (id, company_id, type, name, description, category, icon, endpoint, auth_type, secret_ref,
     config_json, source_ref, enabled, health, last_sync_at, last_error, failure_count, cooldown_until,
     created_by, created_at, updated_at)
    VALUES (?, ?, 'oauth', ?, ?, ?, '', '', 'none', '', ?, ?, ?, 'unknown', NULL, '', 0, NULL, 'u1', ?, ?)`)
    .run(opts.id, 'c1', opts.name, opts.description ?? '', opts.category ?? '', config,
      opts.id, opts.enabled ?? 1, Date.now(), Date.now())
}

function insertKb(db: Db, opts: {
  id: string
  name: string
  description?: string | null
  mode: 'all' | 'roles' | 'depts' | 'private'
  roleCodes?: readonly string[]
  deptPaths?: readonly string[]
  ownerUserId?: string
  status?: string
}): void {
  db.prepare(`INSERT INTO kb_collections
    (id, company_id, name, description, acl_mode, acl_roles, acl_dept_paths, owner_user_id,
     status, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'u1', ?, ?)`)
    .run(
      opts.id, 'c1', opts.name, opts.description ?? null, opts.mode,
      opts.roleCodes ? JSON.stringify(opts.roleCodes) : null,
      opts.deptPaths ? JSON.stringify(opts.deptPaths) : null,
      opts.ownerUserId ?? null, opts.status ?? 'active', Date.now(), Date.now(),
    )
}

function kbActor() {
  return {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      deptId: 'd1',
      deptPath: '/c1/d1/',
      deptChain: ['/c1/'],
      roles: ['employee'],
      status: 'active',
      scopes: new Set([SC.KB_READ, SC.AGENT_TOOL_INVOKE]),
    },
  }
}

function insertDepartment(db: Db, id: string, name: string): void {
  db.prepare(`INSERT INTO departments
    (id, company_id, parent_id, name, path, depth, order_no, channel_dept_id, manager_user_id, created_at)
    VALUES (?, 'c1', NULL, ?, ?, 1, 1, NULL, NULL, ?)`)
    .run(id, name, `/${id}/`, Date.now())
}

function insertOrgMember(db: Db, opts: { id: string; name: string; deptId: string; title?: string | null }): void {
  db.prepare(`INSERT INTO users
    (id, company_id, dept_id, dept_path, name, employee_no, title, email, mobile, status, password_hash, created_at, updated_at)
    VALUES (?, 'c1', ?, '/${opts.deptId}/', ?, NULL, ?, NULL, NULL, 'active', NULL, ?, ?)`)
    .run(opts.id, opts.deptId, opts.name, opts.title ?? null, Date.now(), Date.now())
}

function orgActor(scopes: ReadonlySet<string> = new Set([SC.ORG_DEPT_READ, SC.ORG_MEMBER_READ])) {
  return {
    subject: {
      companyId: 'c1',
      userId: 'u1',
      deptId: 'd1',
      deptPath: '/c1/d1/',
      deptChain: ['/c1/'],
      roles: ['employee'],
      status: 'active',
      scopes,
    },
  }
}

describe('连接器目录聚合器', () => {
  it('聚合远程 Bot 为一条 bot 视图，携带单条问答工具', () => {
    const { db, dbPath } = makeDb()
    createRemoteBot(db, dbPath, 'c1', 'u1', {
      name: '行情专家',
      description: '查询股票行情',
      endpoint: 'https://bot.example.com/chat',
      authType: 'none',
    })

    const catalog = buildConnectorCatalog(db, dbPath, actor())
    expect(catalog).toHaveLength(1)
    const view = catalog[0]
    expect(view.type).toBe('bot')
    expect(view.name).toBe('行情专家')
    expect(view.transport).toBe('http-bot')
    expect(view.connected).toBe(true)
    expect(view.installed).toBe(true)
    expect(view.tools).toHaveLength(1)
    expect(view.tools[0].toolId).toMatch(/^bot:/)
    expect(view.tools[0].description).toBe('查询股票行情')
  })

  it('同一 MCP Server 的多条工具合并为一条 mcp 视图', () => {
    const { db, dbPath } = makeDb()
    insertMcpServer(db, {
      id: 's1',
      name: 'Docs Hub',
      tools: [
        { name: 'search', description: '检索文档' },
        { name: 'get', description: '读取文档' },
      ],
    })

    const catalog = buildConnectorCatalog(db, dbPath, actor())
    expect(catalog).toHaveLength(1)
    const view = catalog[0]
    expect(view.type).toBe('mcp')
    expect(view.transport).toBe('http')
    expect(view.tools).toHaveLength(2)
    expect(view.tools.map((tool) => tool.name)).toEqual(['get', 'search'])
  })

  it('未启用与离线的连接器不进目录', () => {
    const { db, dbPath } = makeDb()
    insertMcpServer(db, { id: 's-off', name: '已停用', enabled: 0, tools: [{ name: 'a', description: 'x' }] })
    insertMcpServer(db, { id: 's-offline', name: '离线', health: 'offline', tools: [{ name: 'b', description: 'y' }] })
    createRemoteBot(db, dbPath, 'c1', 'u1', { name: '停用 Bot', endpoint: 'https://bot.example.com', authType: 'none', enabled: false })

    expect(buildConnectorCatalog(db, dbPath, actor())).toHaveLength(0)
  })

  it('MCP 在前、Bot 在后，按名称稳定排序', () => {
    const { db, dbPath } = makeDb()
    insertMcpServer(db, { id: 's2', name: 'Zeta MCP', tools: [{ name: 't', description: 'x' }] })
    createRemoteBot(db, dbPath, 'c1', 'u1', { name: 'Alpha Bot', endpoint: 'https://bot.example.com', authType: 'none' })

    const catalog = buildConnectorCatalog(db, dbPath, actor())
    expect(catalog.map((view) => view.type)).toEqual(['mcp', 'bot'])
    expect(catalog.map((view) => view.name)).toEqual(['Zeta MCP', 'Alpha Bot'])
  })

  it('把已绑定的 IM 渠道投影为 im 视图，区分连接/启用状态', () => {
    const { db, dbPath } = makeDb()
    // 钉钉：已绑定且启用；飞书：已绑定但停用；企微：未配置
    insertChannel(db, { id: 'ch-ding', provider: 'dingtalk', status: 'bound', enabled: 1, secretRef: 'dingtalk_secret' })
    insertChannel(db, { id: 'ch-feishu', provider: 'feishu', status: 'bound', enabled: 0 })
    insertChannel(db, { id: 'ch-wecom', provider: 'wecom', status: 'unconfigured', enabled: 0 })

    const catalog = buildConnectorCatalog(db, dbPath, actor())
    const im = catalog.filter((view) => view.type === 'im')
    expect(im).toHaveLength(3)

    const dingView = im.find((view) => view.name === '钉钉')!
    expect(dingView.connected).toBe(true)
    expect(dingView.installed).toBe(true)
    expect(dingView.health).toBe('healthy')
    expect(dingView.category).toBe('沟通协作')
    expect(dingView.tools).toHaveLength(0)
    expect(dingView.description).toBe('连接钉钉中的工作信息与服务')

    const feishu = im.find((view) => view.name === '飞书')!
    expect(feishu.connected).toBe(true)
    expect(feishu.installed).toBe(false)
    expect(feishu.health).toBe('degraded')

    const wecom = im.find((view) => view.name === '企业微信')!
    expect(wecom.connected).toBe(false)
    expect(wecom.installed).toBe(false)
    expect(wecom.health).toBe('degraded')
  })

  it('非 IM 渠道的 provider 不进连接器目录', () => {
    const { db, dbPath } = makeDb()
    insertChannel(db, { id: 'ch-qq', provider: 'qq', status: 'bound', enabled: 1 })
    expect(buildConnectorCatalog(db, dbPath, actor())).toHaveLength(0)
  })

  it('把启用的 OAuth 账号型连接器投影为 oauth 视图，未连接时 connected=false', () => {
    const { db, dbPath } = makeDb()
    insertOAuth(db, {
      id: 'con-amap',
      name: '高德地图',
      provider: 'amap',
      description: '连接高德位置与服务',
      category: '出行服务',
    })

    const catalog = buildConnectorCatalog(db, dbPath, actor())
    const oauth = catalog.filter((view) => view.type === 'oauth')
    expect(oauth).toHaveLength(1)
    const view = oauth[0]
    expect(view.name).toBe('高德地图')
    expect(view.description).toBe('连接高德位置与服务')
    expect(view.category).toBe('出行服务')
    expect(view.transport).toBe('oauth')
    expect(view.connected).toBe(false)
    expect(view.installed).toBe(true)
    expect(view.sourceRef).toBe('con-amap')
    expect(view.connectionId).toBeNull()
    expect(view.tools).toHaveLength(0)
  })

  it('OAuth 视图按个人连接记录判定 connected；已解绑不计为已连接', () => {
    const { db, dbPath } = makeDb()
    insertOAuth(db, { id: 'con-amap', name: '高德地图', provider: 'amap' })
    insertOAuth(db, { id: 'con-wx', name: '微信账号', provider: 'wechat' })
    const active = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap',
      connectorId: 'con-amap',
      externalAccountId: 'amap-001',
      externalAccountName: '高德账号',
      accessToken: 'token-a',
    })
    const revoked = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'wechat',
      connectorId: 'con-wx',
      externalAccountId: 'wx-001',
      externalAccountName: '微信账号',
      accessToken: 'token-w',
    })
    // 手动置 revoked 模拟解绑
    db.prepare("UPDATE connector_connections SET status = 'revoked' WHERE id = ?").run(revoked.id)

    const catalog = buildConnectorCatalog(db, dbPath, actor())
    const byName = Object.fromEntries(catalog.map((view) => [view.name, view]))
    expect(byName['高德地图'].connected).toBe(true)
    expect(byName['高德地图'].connectionId).toBe(active.id)
    expect(byName['微信账号'].connected).toBe(false)
    expect(byName['微信账号'].connectionId).toBeNull()
  })

  it('同一提供方下多个账号并列展示；active 在前，revoked 不进 accounts', () => {
    const { db, dbPath } = makeDb()
    insertOAuth(db, { id: 'con-amap', name: '高德地图', provider: 'amap' })
    const active1 = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap', connectorId: 'con-amap', externalAccountId: 'amap-001',
      externalAccountName: '主账号', accessToken: 't1',
    })
    const active2 = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap', connectorId: 'con-amap', externalAccountId: 'amap-002',
      externalAccountName: '备用账号', accessToken: 't2',
    })
    const expired = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap', connectorId: 'con-amap', externalAccountId: 'amap-003',
      externalAccountName: '过期账号', accessToken: 't3',
    })
    const revoked = createConnection(db, dbPath, 'c1', 'u1', {
      provider: 'amap', connectorId: 'con-amap', externalAccountId: 'amap-004',
      externalAccountName: '已解绑', accessToken: 't4',
    })
    db.prepare('UPDATE connector_connections SET status = ? WHERE id = ?').run('expired', expired.id)
    db.prepare('UPDATE connector_connections SET status = ? WHERE id = ?').run('revoked', revoked.id)

    const catalog = buildConnectorCatalog(db, dbPath, actor())
    const view = catalog.find((item) => item.id === 'con-amap')!
    expect(view.connected).toBe(true)
    expect(view.connectionId).toBe(view.accounts[0].id)
    expect(view.accounts).toHaveLength(3)
    expect(view.accounts.map((account) => account.externalAccountId)).toEqual(['amap-002', 'amap-001', 'amap-003'])
    expect(view.accounts[0].status).toBe('active')
    expect(view.accounts[0].id).toBe(active2.id)
    expect(view.accounts[1].id).toBe(active1.id)
    expect(view.accounts[2].status).toBe('expired')
    expect(view.accounts.some((account) => account.id === revoked.id)).toBe(false)
  })

  it('OAuth 视图健康态按个人连接记录状态推导', () => {
    const { db, dbPath } = makeDb()
    insertOAuth(db, { id: 'con-ok', name: '已连接正常', provider: 'ok' })
    insertOAuth(db, { id: 'con-fail', name: '连接但失败', provider: 'fail' })
    insertOAuth(db, { id: 'con-exp', name: '已过期', provider: 'exp' })
    insertOAuth(db, { id: 'con-rev', name: '已解绑', provider: 'rev' })

    const mk = (provider: string, connectorId: string) =>
      createConnection(db, dbPath, 'c1', 'u1', {
        provider,
        connectorId,
        externalAccountId: `${provider}-1`,
        externalAccountName: provider,
        accessToken: 't',
      })
    const fail = mk('fail', 'con-fail')
    const exp = mk('exp', 'con-exp')
    const rev = mk('rev', 'con-rev')
    mk('ok', 'con-ok')
    db.prepare('UPDATE connector_connections SET failure_count = 3 WHERE id = ?').run(fail.id)
    db.prepare('UPDATE connector_connections SET status = ? WHERE id = ?').run('expired', exp.id)
    db.prepare('UPDATE connector_connections SET status = ? WHERE id = ?').run('revoked', rev.id)

    const catalog = buildConnectorCatalog(db, dbPath, actor())
    const byName = Object.fromEntries(catalog.map((view) => [view.name, view]))
    expect(byName['已连接正常'].health).toBe('healthy')
    expect(byName['已连接正常'].connected).toBe(true)
    expect(byName['连接但失败'].health).toBe('degraded')
    expect(byName['连接但失败'].connected).toBe(true)
    expect(byName['已过期'].health).toBe('degraded')
    expect(byName['已过期'].connected).toBe(false)
    expect(byName['已解绑'].health).toBe('unknown')
    expect(byName['已解绑'].connected).toBe(false)
  })

  it('停用的 OAuth 连接器不进目录', () => {
    const { db, dbPath } = makeDb()
    insertOAuth(db, { id: 'con-off', name: '已停用 OAuth', enabled: 0 })
    expect(buildConnectorCatalog(db, dbPath, actor())).toHaveLength(0)
  })

  it('把可见的知识库集合投影为 context 视图，无 KB_READ 权限不投影', () => {
    const { db, dbPath } = makeDb()
    insertKb(db, { id: 'kb-all', name: '全员手册', description: '制度与流程', mode: 'all' })

    const withKb = buildConnectorCatalog(db, dbPath, kbActor())
    const context = withKb.filter((view) => view.type === 'context')
    expect(context).toHaveLength(1)
    const view = context[0]
    expect(view.id).toBe('context:kb-all')
    expect(view.name).toBe('全员手册')
    expect(view.description).toBe('制度与流程')
    expect(view.category).toBe('知识上下文')
    expect(view.transport).toBe('kb')
    expect(view.health).toBe('healthy')
    expect(view.connected).toBe(true)
    expect(view.installed).toBe(true)
    expect(view.sourceRef).toBe('kb-all')
    expect(view.tools).toHaveLength(0)

    // 无知识库读取权限：context 不进目录
    expect(buildConnectorCatalog(db, dbPath, actor()).filter((v) => v.type === 'context')).toHaveLength(0)
  })

  it('不可见的私有/角色受限知识库不进 context 目录', () => {
    const { db, dbPath } = makeDb()
    insertKb(db, { id: 'kb-pub', name: '公开知识库', mode: 'all' })
    insertKb(db, { id: 'kb-priv', name: '私有笔记', mode: 'private', ownerUserId: 'u2' })
    insertKb(db, { id: 'kb-mgr', name: '管理层资料', mode: 'roles', roleCodes: ['manager'] })

    const catalog = buildConnectorCatalog(db, dbPath, kbActor())
    const names = catalog.filter((v) => v.type === 'context').map((v) => v.name)
    expect(names).toEqual(['公开知识库'])
  })

  it('context 视图按名称排序', () => {
    const { db, dbPath } = makeDb()
    insertKb(db, { id: 'kb-z', name: 'Zebra 库', mode: 'all' })
    insertKb(db, { id: 'kb-a', name: 'Alpha 库', mode: 'all' })
    const catalog = buildConnectorCatalog(db, dbPath, kbActor())
    expect(catalog.filter((v) => v.type === 'context').map((v) => v.name)).toEqual(['Alpha 库', 'Zebra 库'])
  })

  it('把可见的部门架构与成员目录投影为 context 组织条目', () => {
    const { db, dbPath } = makeDb()
    insertDepartment(db, 'd1', '研发部')
    insertOrgMember(db, { id: 'u2', name: '张三', deptId: 'd1', title: '工程师' })

    const catalog = buildConnectorCatalog(db, dbPath, orgActor())
    const context = catalog.filter((v) => v.type === 'context')
    expect(context.map((v) => v.name)).toEqual(['部门架构', '成员目录'])

    const dept = context.find((v) => v.name === '部门架构')!
    expect(dept.id).toBe('context:org-depts')
    expect(dept.description).toBe('1 个部门')
    expect(dept.category).toBe('组织架构')
    expect(dept.transport).toBe('org-dept')
    expect(dept.connected).toBe(true)
    expect(dept.installed).toBe(true)
    expect(dept.sourceRef).toBe('org-depts')
    expect(dept.tools).toHaveLength(0)

    const member = context.find((v) => v.name === '成员目录')!
    expect(member.id).toBe('context:org-members')
    expect(member.description).toBe('1 名成员')
    expect(member.transport).toBe('org-member')
    expect(member.tools).toHaveLength(0)
  })

  it('无组织域读取权限时不投影部门/成员条目', () => {
    const { db, dbPath } = makeDb()
    insertDepartment(db, 'd1', '研发部')
    insertOrgMember(db, { id: 'u2', name: '张三', deptId: 'd1' })
    const org = buildConnectorCatalog(db, dbPath, actor()).filter((v) => v.type === 'context')
    expect(org).toHaveLength(0)
  })

  it('部门与成员读取权限分离，缺哪类就不投影哪类', () => {
    const { db, dbPath } = makeDb()
    insertDepartment(db, 'd1', '研发部')
    insertOrgMember(db, { id: 'u2', name: '张三', deptId: 'd1' })

    const deptOnly = buildConnectorCatalog(db, dbPath, orgActor(new Set([SC.ORG_DEPT_READ])))
    expect(deptOnly.filter((v) => v.type === 'context').map((v) => v.name)).toEqual(['部门架构'])

    const memberOnly = buildConnectorCatalog(db, dbPath, orgActor(new Set([SC.ORG_MEMBER_READ])))
    expect(memberOnly.filter((v) => v.type === 'context').map((v) => v.name)).toEqual(['成员目录'])
  })
})

describe('连接器类型纯函数', () => {
  it('类型枚举穷尽且可校验', () => {
    expect(CONNECTOR_TYPES).toEqual(['mcp', 'bot', 'im', 'rest', 'oauth', 'context'])
    expect(isConnectorType('mcp')).toBe(true)
    expect(isConnectorType('oauth')).toBe(true)
    expect(isConnectorType('phone')).toBe(false)
  })

  it('healthOf 归一化未知值为 unknown', () => {
    expect(healthOf('healthy')).toBe('healthy')
    expect(healthOf('degraded')).toBe('degraded')
    expect(healthOf('offline')).toBe('offline')
    expect(healthOf('')).toBe('unknown')
    expect(healthOf(null)).toBe('unknown')
    expect(healthOf('weird')).toBe('unknown')
  })
})
