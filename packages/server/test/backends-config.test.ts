import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadConfig } from '../src/config.js'

let home = ''
let previousHome: string | undefined

beforeEach(() => {
  previousHome = process.env.EAB_HOME
  home = mkdtempSync(join(tmpdir(), 'eab-backends-config-'))
  process.env.EAB_HOME = home
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.EAB_HOME
  else process.env.EAB_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

describe('可选后端配置', () => {
  it('不配置 PostgreSQL/Redis 时默认 auto，不会强制外部依赖', () => {
    const config = loadConfig({} as NodeJS.ProcessEnv)
    expect(config.cacheBackend).toBe('auto')
    expect(config.postgresBackend).toBe('auto')
    expect(config.redisUrl).toBe('')
    expect(config.postgresUrl).toBe('')
    expect(config.auditRead).toBe('sqlite')
    expect(config.chatRead).toBe('sqlite')
    expect(config.chatWrite).toBe('sqlite')
    expect(config.relationalStore).toBe('sqlite')
    expect(config.relationalStoreAllowPartial).toBe(false)
    expect(config.backendsFromEnv).toBe(false)
    expect(config.backendsStrict).toBe(false)
  })

  it('日志分片与保留默认值可配置', () => {
    const defaults = loadConfig({} as NodeJS.ProcessEnv)
    expect(defaults.logMaxFileBytes).toBe(50 * 1024 * 1024)
    expect(defaults.logRetentionDays).toBe(14)
    expect(defaults.logMirrorStdout).toBe(true)

    const custom = loadConfig({
      EAB_LOG_DIR: 'D:\\logs\\eab',
      EAB_LOG_ARCHIVE_DIR: 'D:\\logs\\archive',
      EAB_LOG_MAX_FILE_BYTES: '1048576',
      EAB_LOG_RETENTION_DAYS: '3',
      EAB_LOG_MIRROR_STDOUT: '0',
    } as NodeJS.ProcessEnv)
    expect(custom.logDir).toBe('D:\\logs\\eab')
    expect(custom.logArchiveDir).toBe('D:\\logs\\archive')
    expect(custom.logMaxFileBytes).toBe(1048576)
    expect(custom.logRetentionDays).toBe(3)
    expect(custom.logMirrorStdout).toBe(false)
  })

  it('支持任意组合与 strict 开关', () => {
    const config = loadConfig({
      EAB_CACHE: 'redis',
      EAB_REDIS_URL: 'redis://127.0.0.1:6379/0',
      EAB_REDIS_PREFIX: 'eab-test:',
      EAB_POSTGRES: 'mirror',
      EAB_POSTGRES_URL: 'postgres://eab@127.0.0.1:5432/eab',
      EAB_AUDIT_READ: 'postgres',
      EAB_CHAT_READ: 'postgres',
      EAB_CHAT_WRITE: 'shadow',
      EAB_RELATIONAL_STORE: 'postgres',
      EAB_RELATIONAL_STORE_ALLOW_PARTIAL: '1',
      EAB_BACKENDS_STRICT: '1',
    } as NodeJS.ProcessEnv)
    expect(config.cacheBackend).toBe('redis')
    expect(config.postgresBackend).toBe('mirror')
    expect(config.auditRead).toBe('postgres')
    expect(config.chatRead).toBe('postgres')
    expect(config.chatWrite).toBe('shadow')
    expect(config.relationalStore).toBe('postgres')
    expect(config.relationalStoreAllowPartial).toBe(true)
    expect(config.redisPrefix).toBe('eab-test:')
    expect(config.backendsStrict).toBe(true)
  })

  it('环境变量后端回退默认关闭，只有显式开关才启用', () => {
    const config = loadConfig({
      EAB_CACHE: 'redis',
      EAB_REDIS_URL: 'redis://127.0.0.1:6379/0',
    } as NodeJS.ProcessEnv)
    expect(config.backendsFromEnv).toBe(false)

    const legacy = loadConfig({
      EAB_BACKENDS_FROM_ENV: '1',
    } as NodeJS.ProcessEnv)
    expect(legacy.backendsFromEnv).toBe(true)
  })

  it('S3 可单独配置外部访问地址，供 OnlyOffice 预签名使用', () => {
    const config = loadConfig({
      EAB_S3_ENDPOINT: 'http://127.0.0.1:9000',
      EAB_S3_PUBLIC_ENDPOINT: ' https://minio.example.com ',
      EAB_S3_BUCKET: 'eab',
      EAB_S3_ACCESS_KEY: 'key',
      EAB_S3_SECRET_KEY: 'secret',
    } as NodeJS.ProcessEnv)
    expect(config.objectStorage?.endpoint).toBe('http://127.0.0.1:9000')
    expect(config.objectStorage?.publicEndpoint).toBe('https://minio.example.com')

    const withoutPublic = loadConfig({
      EAB_S3_ENDPOINT: 'http://127.0.0.1:9000',
      EAB_S3_BUCKET: 'eab',
      EAB_S3_ACCESS_KEY: 'key',
      EAB_S3_SECRET_KEY: 'secret',
    } as NodeJS.ProcessEnv)
    expect(withoutPublic.objectStorage?.publicEndpoint).toBeUndefined()
  })

  it('公司工作区硬上限与对账间隔可配置，默认 20 GiB / 6 小时', () => {
    const config = loadConfig({} as NodeJS.ProcessEnv)
    expect(config.workspaceCompanyQuotaBytes).toBe(20 * 1024 * 1024 * 1024)
    expect(config.workspaceReconcileIntervalMs).toBe(6 * 60 * 60 * 1000)

    const custom = loadConfig({
      EAB_WORKSPACE_COMPANY_QUOTA_BYTES: String(5 * 1024 * 1024 * 1024),
      EAB_WORKSPACE_RECONCILE_INTERVAL_MS: '0',
    } as NodeJS.ProcessEnv)
    expect(custom.workspaceCompanyQuotaBytes).toBe(5 * 1024 * 1024 * 1024)
    expect(custom.workspaceReconcileIntervalMs).toBe(0)
  })

  it('非法模式直接报人话错误，不猜默认值', () => {
    expect(() =>
      loadConfig({ EAB_CACHE: 'memcached' } as NodeJS.ProcessEnv),
    ).toThrow('EAB_CACHE 只能是 auto / memory / redis / off')
    expect(() =>
      loadConfig({ EAB_POSTGRES: 'primary' } as NodeJS.ProcessEnv),
    ).toThrow('EAB_POSTGRES 只能是 auto / off / mirror')
    expect(() =>
      loadConfig({ EAB_AUDIT_READ: 'pg' } as NodeJS.ProcessEnv),
    ).toThrow('EAB_AUDIT_READ 只能是 sqlite / postgres / auto')
    expect(() =>
      loadConfig({ EAB_CHAT_READ: 'pg' } as NodeJS.ProcessEnv),
    ).toThrow('EAB_CHAT_READ 只能是 sqlite / postgres / auto')
    expect(() =>
      loadConfig({ EAB_CHAT_WRITE: 'primary' } as NodeJS.ProcessEnv),
    ).toThrow('EAB_CHAT_WRITE 只能是 sqlite / shadow / postgres')
  })
})
