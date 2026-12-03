import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('console logs route', () => {
  it('用控制台服务令牌查询本地 JSONL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eab-console-logs-'))
    dirs.push(dir)
    const logDir = join(dir, 'logs')
    mkdirSync(logDir, { recursive: true })
    const lines = [
      { level: 30, levelName: 'info', time: '2026-12-02T01:00:00.000Z', instance: 'a:1', traceId: 't1', msg: 'info-a' },
      { level: 40, levelName: 'warn', time: '2026-12-02T01:01:00.000Z', instance: 'a:1', traceId: 't1', msg: 'warn-a' },
      { level: 50, levelName: 'error', time: '2026-12-02T01:02:00.000Z', instance: 'a:1', traceId: 't1', msg: 'error-c' },
    ]
    writeFileSync(join(logDir, 'eab-2026-12-02.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)

    const db = openDatabase({ path: ':memory:' })
    migrate(db)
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
      logDir,
      logRetentionDays: 0,
      logMirrorStdout: false,
      onlyOfficeUrl: '',
      onlyOfficeJwtSecret: '',
      onlyOfficeInternalUrl: '',
      dataDir: dir,
      workspacesDir: join(dir, 'workspaces'),
      tmpDir: join(dir, 'tmp'),
    } as ServerConfig
    const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: config.consoleToken } as ServerDeps
    const app = buildApp(deps, 'console')
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/console/logs?trace=t1&level=warn',
        headers: { 'x-eab-console': '1', 'x-eab-console-token': 'console-secret' },
      })
      expect(response.statusCode).toBe(200)
      const body = response.json() as { ok: boolean; data: { source: string; total: number; lines: string[] } }
      expect(body.ok).toBe(true)
      expect(body.data.source).toBe('local')
      expect(body.data.total).toBe(1)
      expect(body.data.lines[0]).toContain('warn-a')

      const denied = await app.inject({
        method: 'GET',
        url: '/api/console/logs?trace=t1',
        headers: { 'x-eab-console': '1' },
      })
      expect(denied.statusCode).toBe(401)
    } finally {
      await app.close()
      db.close()
    }
  })
})
