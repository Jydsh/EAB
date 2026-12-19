import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { migrate, openDatabase, type Db } from '@eab/storage'
import type { ServerConfig } from '../src/config.js'
import type { ServerDeps } from '../src/deps.js'
import { storeSecret } from '../src/auth/secrets.js'
import { handleWeComTextMessage, loadWeComConfig, resolveWeComActor } from '../src/wecom/wecom-bot.js'

const dirs: string[] = []
const handles: Db[] = []
const AES_KEY = Buffer.alloc(32, 5).toString('base64').slice(0, 43)

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  for (const db of handles.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.unstubAllGlobals()
})

function makeDeps(options: { bind?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'eab-wecom-turn-'))
  dirs.push(dir)
  const db = openDatabase({ path: ':memory:' })
  handles.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'c1',
    '测试公司',
    'wecom-turn',
    'active',
    now,
  )
  db.prepare(
    'INSERT INTO departments (id, company_id, name, path, depth, order_no, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run('d1', 'c1', '测试部门', '/c1/d1/', 1, 0, now)
  db.prepare(
    'INSERT INTO users (id, company_id, dept_id, dept_path, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('u1', 'c1', 'd1', '/c1/d1/', '张三', 'active', now, now)
  const config = {
    dbPath: join(dir, 'test.db'),
    dataDir: dir,
    tmpDir: join(dir, 'tmp'),
    companyId: 'c1',
    devAuth: true,
    logLevel: 'silent',
  } as ServerConfig
  const deps = { db, config, companyId: 'c1', migrations: [], consoleToken: 'test-console-token' } as ServerDeps
  if (options.bind !== false) {
    db.prepare(
      `INSERT INTO channel_identities (id, company_id, provider, external_id, user_id, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    ).run('ci_1', 'c1', 'wecom', 'zhangsan', 'u1', now)
  }
  return { deps, db }
}

function configureChannel(db: Db, config: ServerConfig, enabled = true) {
  const secretRef = storeSecret(config.dbPath, null, 'ww-app-secret', 'EAB_WECOM_APP_SECRET')
  const keyRef = storeSecret(config.dbPath, null, AES_KEY, 'EAB_WECOM_ENCODING_AES_KEY')
  const now = Date.now()
  db.prepare(
    `INSERT INTO channel_configs
       (id, company_id, provider, enabled, status, corp_id, agent_id, secret_ref,
        callback_token, encoding_aes_key_ref, sync_mode, created_at, updated_at)
     VALUES (?, ?, 'wecom', ?, 'bound', ?, ?, ?, ?, ?, 'manual', ?, ?)`,
  ).run('ch_wecom', 'c1', enabled ? 1 : 0, 'ww-corp', '1000002', secretRef, 'callback-token', keyRef, now, now)
}

describe('企业微信身份解析', () => {
  it('已绑定的成员能解析出 actor', () => {
    const { db } = makeDeps()
    const actor = resolveWeComActor(db, 'c1', 'zhangsan')
    expect(actor?.person.id).toBe('u1')
    expect(actor?.subject.companyId).toBe('c1')
  })

  it('没绑定的外部 UserID 一律拒绝，不自动建成员', () => {
    const { db } = makeDeps()
    expect(resolveWeComActor(db, 'c1', 'lisi')).toBeNull()
  })

  it('绑定还在但成员被停用时也拒绝', () => {
    const { db } = makeDeps()
    db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(Date.now(), 'u1')
    expect(resolveWeComActor(db, 'c1', 'zhangsan')).toBeNull()
  })
})

describe('企业微信渠道配置', () => {
  it('缺 EncodingAESKey 时明确报缺哪一项', () => {
    const { db, deps } = makeDeps()
    const now = Date.now()
    db.prepare(
      `INSERT INTO channel_configs
         (id, company_id, provider, enabled, status, corp_id, agent_id, secret_ref, callback_token, created_at, updated_at)
       VALUES (?, ?, 'wecom', 1, 'configured', ?, ?, ?, ?, ?, ?)`,
    ).run('ch_partial', 'c1', 'ww-corp', '1000002', storeSecret(deps.config.dbPath, null, 's', 'EAB_X'), 'tk', now, now)
    const loaded = loadWeComConfig(db, deps.config, 'c1')
    expect(loaded.config).toBeNull()
    expect(loaded.missing).toContain('EncodingAESKey')
  })

  it('全配齐后能读回 CorpId / AgentId / 密钥', () => {
    const { db, deps } = makeDeps()
    configureChannel(db, deps.config)
    const loaded = loadWeComConfig(db, deps.config, 'c1')
    expect(loaded.config?.corpId).toBe('ww-corp')
    expect(loaded.config?.agentId).toBe('1000002')
    expect(loaded.config?.encodingAesKey).toBe(AES_KEY)
    expect(loaded.config?.appSecret).toBe('ww-app-secret')
  })
})

describe('企业微信入站兜底', () => {
  it('渠道没启用时直接判未配置，不发请求', async () => {
    const { deps, db } = makeDeps()
    configureChannel(db, deps.config, false)
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    const result = await handleWeComTextMessage(deps, { companyId: 'c1', fromUser: 'zhangsan', text: '你好', msgId: 'm1' })
    expect(result).toMatchObject({ handled: false, reason: 'channel-unconfigured' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('未绑定身份时回一条绑定指引，而不是静默丢弃', async () => {
    const { deps, db } = makeDeps({ bind: false })
    configureChannel(db, deps.config)
    const calls: Array<{ url: string; body?: string }> = []
    globalThis.fetch = (async (url: string, init?: { body?: string }) => {
      calls.push({ url: String(url), body: init?.body })
      return {
        ok: true,
        json: async () => ({ errcode: 0, access_token: 'tok', expires_in: 7200 }),
      }
    }) as unknown as typeof fetch
    const result = await handleWeComTextMessage(deps, { companyId: 'c1', fromUser: 'lisi', text: '你好', msgId: 'm2' })
    expect(result).toMatchObject({ handled: true, sessionId: null, reason: 'identity-unbound' })
    const sent = calls.find((call) => call.url.includes('/message/send'))
    expect(sent?.url).toContain('/cgi-bin/message/send')
    expect(sent?.body ?? '').toContain('lisi')
    expect(sent?.body ?? '').toContain('还没绑定')
  })
})
