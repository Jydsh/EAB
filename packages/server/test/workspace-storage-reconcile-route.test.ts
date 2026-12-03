import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

const dirs: string[] = []
const apps: Array<ReturnType<typeof buildApp>> = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('workspace storage reconcile route', () => {
  it('控制台用服务令牌可拿到对账报告', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eab-reconcile-route-'))
    dirs.push(dir)
    const db = openDatabase({ path: ':memory:' })
    migrate(db)
    const now = Date.now()
    db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'c1',
      '测试公司',
      'c1',
      'active',
      now,
    )
    db.prepare(
      'INSERT INTO departments (id, company_id, parent_id, name, path, depth, order_no, created_at) VALUES (?, ?, NULL, ?, ?, 1, 0, ?)',
    ).run('d1', 'c1', '测试部门', '/c1/测试部门/', now)
    db.prepare(
      `INSERT INTO workspace_files (id, company_id, scope_type, scope_id, owner_user_id, rel_path, name, size, created_at, updated_at)
       VALUES ('f1', 'c1', 'user', 'u1', 'u1', '报告.txt', '报告.txt', 5, ?, ?)`,
    ).run(now, now)

    const config = {
      host: '127.0.0.1',
      port: 0,
      adminPort: 0,
      dbPath: join(dir, 'eab.db'),
      companyId: 'c1',
      devAuth: false,
      consoleToken: 'console-secret',
      adminUser: 'admin',
      adminPassword: 'test-admin-password',
      logLevel: 'silent',
      onlyOfficeUrl: '',
      onlyOfficeJwtSecret: '',
      onlyOfficeInternalUrl: '',
      dataDir: dir,
      workspacesDir: join(dir, 'workspaces'),
      tmpDir: join(dir, 'tmp'),
    } as ServerConfig
    const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: config.consoleToken } as ServerDeps
    const app = buildApp(deps, 'console')
    apps.push(app)

    const response = await app.inject({
      method: 'GET',
      url: '/api/console/workspace-storage/reconcile',
      headers: { 'x-eab-console': '1', 'x-eab-console-token': config.consoleToken },
    })
    expect(response.statusCode, response.body).toBe(200)
    const body = response.json() as { ok: boolean; data: { companyId: string; dbActiveBytes: number } }
    expect(body.ok).toBe(true)
    expect(body.data.companyId).toBe('c1')
    expect(body.data.dbActiveBytes).toBe(5)
    db.close()
  })
})
