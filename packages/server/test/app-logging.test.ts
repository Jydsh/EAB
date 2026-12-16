import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrate, openDatabase } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'
import { closeProcessLogSinks } from '../src/log/log-sink.js'

const dirs: string[] = []

afterEach(async () => {
  await closeProcessLogSinks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('应用日志落盘', () => {
  it('Fastify 日志写入 JSONL，带实例与 traceId', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eab-app-log-'))
    dirs.push(dir)
    const db = openDatabase({ path: ':memory:' })
    migrate(db)
    const config = {
      host: '127.0.0.1',
      port: 0,
      adminPort: 0,
      dbPath: join(dir, 'eab.db'),
      companyId: 'c1',
      devAuth: false,
      consoleToken: '',
      adminUser: 'admin',
      adminPassword: 'test-admin-password',
      logLevel: 'info',
      logDir: join(dir, 'logs'),
      logRetentionDays: 0,
      logMirrorStdout: false,
      onlyOfficeUrl: '',
      onlyOfficeJwtSecret: '',
      onlyOfficeInternalUrl: '',
      dataDir: dir,
      workspacesDir: join(dir, 'workspaces'),
      tmpDir: join(dir, 'tmp'),
    } as ServerConfig
    const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' } as ServerDeps
    const app = buildApp(deps, 'chat')
    app.log.info({ traceId: 't-log-1' }, '落盘验证')
    await app.close()
    await closeProcessLogSinks()

    const files = readdirSync(join(dir, 'logs')).filter((name) => name.endsWith('.jsonl'))
    expect(files.length).toBeGreaterThan(0)
    const lines = readFileSync(join(dir, 'logs', files[0]!), 'utf8').trim().split('\n')
    const entry = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>
    expect(entry.msg).toBe('落盘验证')
    expect(entry.traceId).toBe('t-log-1')
    expect(String(entry.instance ?? '')).not.toBe('')
    expect(entry.role).toBe('all')
    db.close()
  })
})
