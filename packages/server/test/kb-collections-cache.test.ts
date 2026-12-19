import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { SC } from '@eab/domain'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { bumpHotVersion } from '../src/runtime/hot-cache.js'

const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

const CONSOLE_HEADERS = {
  'x-eab-console': '1',
  'x-eab-console-token': 'test-console-token',
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  await bumpHotVersion('kb-collections')
})

function makeApps() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-kb-collections-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'kb-collections', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare('INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at, requestable) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('role_reader', 'c1', 'kb_reader', '知识库读者', 'company', 1, now, 0)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)')
    .run('role_reader', SC.KB_READ)
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_by, granted_at) VALUES (?, ?, ?, ?)')
    .run('u1', 'role_reader', 'seed', now)

  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
    companyId: 'c1',
    devAuth: true,
    consoleToken: 'test-console-token',
    adminUser: 'admin',
    adminPassword: 'test-admin-password',
    logLevel: 'silent',
    onlyOfficeUrl: '',
    onlyOfficeJwtSecret: '',
    onlyOfficeInternalUrl: '',
    dataDir: dir,
    tmpDir: join(dir, 'tmp'),
    agentWorkerIdleMs: 60_000,
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  const consoleApp = buildApp(deps, 'console')
  const chatApp = buildApp(deps, 'chat')
  apps.push(consoleApp, chatApp)
  return { consoleApp, chatApp, db }
}

describe('知识库目录元信息缓存失效', () => {
  it('建库 / 改名 / 删除后员工侧目录立即可见，不读到旧缓存', async () => {
    const { consoleApp, chatApp } = makeApps()
    await consoleApp.ready()
    await chatApp.ready()

    const first = await chatApp.inject({ method: 'GET', url: '/api/kb/collections?as=u1' })
    expect(first.statusCode).toBe(200)
    expect((first.json().data.collections ?? []).length).toBe(0)

    const created = await consoleApp.inject({
      method: 'POST',
      url: '/api/console/kb/collections',
      headers: CONSOLE_HEADERS,
      payload: { name: '质量库', aclMode: 'all', roles: [], deptPaths: [], sourceKind: 'local' },
    })
    expect(created.statusCode).toBe(200)
    const collectionId = created.json().data.collection.id as string

    const afterCreate = await chatApp.inject({ method: 'GET', url: '/api/kb/collections?as=u1' })
    const createdList = afterCreate.json().data.collections as Array<{ id: string; name: string }>
    expect(createdList.map((item) => item.id)).toContain(collectionId)
    expect(createdList.find((item) => item.id === collectionId)?.name).toBe('质量库')

    const renamed = await consoleApp.inject({
      method: 'PATCH',
      url: `/api/console/kb/collections/${collectionId}`,
      headers: CONSOLE_HEADERS,
      payload: { name: '改名库' },
    })
    expect(renamed.statusCode).toBe(200)

    const afterRename = await chatApp.inject({ method: 'GET', url: '/api/kb/collections?as=u1' })
    const renamedList = afterRename.json().data.collections as Array<{ id: string; name: string }>
    expect(renamedList.find((item) => item.id === collectionId)?.name).toBe('改名库')

    const removed = await consoleApp.inject({
      method: 'DELETE',
      url: `/api/console/kb/collections/${collectionId}`,
      headers: CONSOLE_HEADERS,
    })
    expect(removed.statusCode).toBe(200)

    const afterDelete = await chatApp.inject({ method: 'GET', url: '/api/kb/collections?as=u1' })
    const deletedList = afterDelete.json().data.collections as Array<{ id: string }>
    expect(deletedList.map((item) => item.id)).not.toContain(collectionId)
  })
})
