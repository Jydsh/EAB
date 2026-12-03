import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, migrate } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { buildApp } from '../src/app.js'

const apps: Array<ReturnType<typeof buildApp>> = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

function makeApp() {
  const db = openDatabase({ path: ':memory:' })
  migrate(db)
  const config = {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    dbPath: ':memory:',
    runtimeProfile: 'local',
    companyId: 'c1',
    devAuth: false,
    consoleToken: '',
    adminUser: 'admin',
    adminPassword: 'test-admin-password',
    logLevel: 'silent',
    onlyOfficeUrl: '',
    onlyOfficeJwtSecret: '',
    onlyOfficeInternalUrl: '',
    chatMaxConcurrent: 8,
    chatQueueLimit: 100,
    chatQueueTimeoutMs: 240_000,
    chatUserMaxInFlight: 0,
    chatUserMessagesPerMinute: 20,
    chatTurnTimeoutMs: 180_000,
    chatProjectTurnTimeoutMs: 1_800_000,
    chatTurnMaxToolCalls: 48,
    chatProjectTurnMaxToolCalls: 160,
    chatTurnMaxReasoningChars: 4_000,
    chatTurnMaxTokens: 400_000,
    chatProjectTurnMaxTokens: 1_500_000,
    chatTurnMaxCost: 0,
    chatProjectTurnMaxCost: 0,
    chatFirstTokenMs: 60_000,
    chatNoProgressMs: 90_000,
    chatProjectNoProgressMs: 300_000,
    chatModelMaxConcurrent: 4,
    chatCompanyMaxConcurrent: 8,
    toolMaxConcurrent: 8,
    toolQueueLimit: 200,
    toolTimeoutMs: 30_000,
    pluginToolMaxConcurrent: 4,
    pluginToolTimeoutMs: 60_000,
    mcpToolTimeoutMs: 30_000,
    agentWorkerIdleMs: 60_000,
    backendsStrict: false,
    cacheBackend: 'memory',
    postgresBackend: 'off',
    auditRead: 'sqlite',
    chatRead: 'sqlite',
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: '' } as ServerDeps
  const app = buildApp(deps, 'chat')
  apps.push(app)
  return app
}

describe('运行时形态探针', () => {
  it('/readyz 返回 local profile 和能力列表', async () => {
    const app = makeApp()
    await app.ready()
    const response = await app.inject({ method: 'GET', url: '/readyz' })
    expect(response.statusCode).toBe(200)
    const body = response.json() as { ok: boolean; data: { profile: string; capabilities: unknown[] } }
    expect(body.ok).toBe(true)
    expect(body.data.profile).toBe('local')
    expect(Array.isArray(body.data.capabilities)).toBe(true)
  })

  it('/metrics 暴露 profile 指标', async () => {
    const app = makeApp()
    await app.ready()
    const response = await app.inject({ method: 'GET', url: '/metrics' })
    expect(response.statusCode).toBe(200)
    expect(response.body).toContain('eab_runtime_profile_info{profile="local"} 1')
  })
})
