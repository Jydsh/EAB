import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { loadPersonalSkills, setSkillRoot } from '../src/skill/skills.js'

/**
 * 安装前预览：浏览器文件夹先暂存扫一遍就删，只回清单、风险与文件统计，
 * 不写入 skills/。这里只闭环浏览器上传这一条本机可复现的来源。
 */
const dirs: string[] = []
const handles: Db[] = []
const apps: ReturnType<typeof buildApp>[] = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const MANIFEST = {
  id: 'preview-demo',
  name: '预览演示技能',
  version: '1.0.0',
  description: '安装前预览用例',
  author: 'EAB',
  level: 'L2',
  scopes: ['workspace:read'],
  triggers: ['预览'],
  tools: [],
}

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'eab-skill-preview-'))
  dirs.push(dir)
  setSkillRoot(join(dir, 'skills'))
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'skill-preview', 'active', now)
  db.prepare('INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare('INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('u1', 'c1', 'd1', '/c1/d1/', '测试员工', 'active', now, now)
  db.prepare('INSERT INTO roles (id, company_id, code, name, data_scope, builtin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('r-skill', 'c1', 'company_admin', '技能安装', 'company', 1, now)
  db.prepare('INSERT INTO role_scopes (role_id, scope) VALUES (?, ?)').run('r-skill', 'skill:install')
  db.prepare('INSERT INTO user_roles (user_id, role_id, granted_at) VALUES (?, ?, ?)').run('u1', 'r-skill', now)

  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
    companyId: 'c1',
    devAuth: true,
    consoleToken: '',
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
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' } as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return { app, db }
}

describe('技能安装预览 /api/my/skills/preview', () => {
  it('浏览器上传合法包回预览清单与文件统计，且不落盘', async () => {
    const { app, db } = makeApp()
    await app.ready()
    const files = [
      { path: 'skill.json', data: b64(JSON.stringify(MANIFEST)) },
      { path: 'SKILL.md', data: b64('# 预览演示\n\n只读说明，不含可执行指令。') },
    ]
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/skills/preview?as=u1',
      payload: { source: 'browser-dir', files },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as {
      data: {
        preview: { skillId: string; name: string; version: string; level: string; alreadyInstalled: boolean; findings: unknown[] }
        fileCount: number
        bytes: number | null
        approvalRequired: boolean
      }
    }
    expect(body.data.preview.skillId).toBe('preview-demo')
    expect(body.data.preview.name).toBe('预览演示技能')
    expect(body.data.preview.version).toBe('1.0.0')
    expect(body.data.preview.alreadyInstalled).toBe(false)
    expect(body.data.fileCount).toBe(2)
    expect(Number(body.data.bytes)).toBeGreaterThan(0)

    // 预览只是扫描，个人技能清单里不该出现这条
    expect(loadPersonalSkills(db, 'c1', 'u1').some((skill) => skill.id === 'preview-demo')).toBe(false)
  })

  it('空文件清单被拒绝', async () => {
    const { app } = makeApp()
    await app.ready()
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/skills/preview?as=u1',
      payload: { source: 'browser-dir', files: [] },
    })
    expect(res.statusCode).toBe(400)
  })

  it('含越界路径的包被拒绝', async () => {
    const { app } = makeApp()
    await app.ready()
    const res = await app.inject({
      method: 'POST',
      url: '/api/my/skills/preview?as=u1',
      payload: { source: 'browser-dir', files: [{ path: '../escape.json', data: b64('{}') }] },
    })
    expect(res.statusCode).toBe(400)
  })
})
