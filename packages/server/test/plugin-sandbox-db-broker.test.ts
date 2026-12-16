import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '@eab/storage'
import { createPluginDbBroker } from '../src/plugin/plugin-sandbox-db-broker.js'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows 占用 */ }
  }
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'eab-db-broker-'))
  roots.push(root)
  return root
}

function response(rpcDir: string, id: string): { ok: boolean; result?: unknown; error?: { code?: string; message?: string } } {
  return JSON.parse(readFileSync(join(rpcDir, `${id}.json`), 'utf8'))
}

describe('插件数据库代理', () => {
  it('读视图按公司和用户裁剪，拒绝白名单外表、schema 限定名和其他公司写入', () => {
    const root = fixture()
    const dbPath = join(root, 'eab.db')
    const db = openDatabase({ path: dbPath })
    db.exec(`
      CREATE TABLE companies (id TEXT PRIMARY KEY, settings_json TEXT);
      CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, company_id TEXT, user_id TEXT, title TEXT);
      CREATE TABLE chat_messages (id TEXT PRIMARY KEY, company_id TEXT, session_id TEXT, user_id TEXT, role TEXT, text TEXT);
      CREATE TABLE chat_session_summaries (session_id TEXT PRIMARY KEY, company_id TEXT, user_id TEXT, summary_text TEXT);
      CREATE TABLE users (id TEXT PRIMARY KEY, company_id TEXT, name TEXT, email TEXT, mobile TEXT, password_hash TEXT);
      CREATE TABLE plugin_user_installs (company_id TEXT, user_id TEXT, plugin_id TEXT, enabled INTEGER);
      CREATE TABLE secrets (id TEXT PRIMARY KEY, company_id TEXT, value TEXT);
      CREATE TABLE other (id TEXT PRIMARY KEY);
      INSERT INTO companies (id, settings_json) VALUES ('c1', '{"a":1}'), ('c2', '{"a":2}');
      INSERT INTO chat_sessions (id, company_id, user_id, title) VALUES
        ('s1', 'c1', 'u1', '一'), ('s2', 'c1', 'u2', '二'), ('s3', 'c2', 'u2', '三');
      INSERT INTO chat_messages (id, company_id, session_id, user_id, role, text) VALUES
        ('m1', 'c1', 's1', 'u1', 'user', 'a'), ('m2', 'c1', 's2', 'u2', 'user', 'b'), ('m3', 'c2', 's3', 'u2', 'user', 'c');
      INSERT INTO chat_session_summaries (session_id, company_id, user_id, summary_text) VALUES
        ('s1', 'c1', 'u1', '摘要1'), ('s2', 'c1', 'u2', '摘要2'), ('s3', 'c2', 'u2', '摘要3');
      INSERT INTO users (id, company_id, name, email, mobile, password_hash) VALUES
        ('u1', 'c1', '甲', 'u1@example.com', '13800000001', 'hash1'),
        ('u1b', 'c1', '甲同事', 'u1b@example.com', '13800000002', 'hash1b'),
        ('u2', 'c2', '乙', 'u2@example.com', '13800000003', 'hash2');
      INSERT INTO plugin_user_installs (company_id, user_id, plugin_id, enabled) VALUES
        ('c1', 'u1', 'p1', 1), ('c1', 'u2', 'p2', 1), ('c2', 'u2', 'p3', 1);
      INSERT INTO secrets (id, company_id, value) VALUES ('k1', 'c1', 'secret');
      INSERT INTO other (id) VALUES ('x');
    `)
    const rpcDir = join(root, '.eab-db-rpc')
    const broker = createPluginDbBroker(db, rpcDir, { companyId: 'c1', userId: 'u1', scope: 'user' })

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q1',
      method: 'all',
      sql: 'SELECT id, company_id FROM chat_sessions',
      params: [],
    }))
    const scoped = response(rpcDir, 'q1') as { ok: boolean; result: Array<{ id: string; company_id: string }> }
    expect(scoped.ok).toBe(true)
    expect(scoped.result.map((row) => row.id)).toEqual(['s1'])
    expect(scoped.result.every((row) => row.company_id === 'c1')).toBe(true)

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q2',
      method: 'all',
      sql: 'SELECT password_hash FROM users',
      params: [],
    }))
    const password = response(rpcDir, 'q2')
    expect(password.ok).toBe(false)
    expect(password.error?.message).toContain('password_hash')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q3',
      method: 'all',
      sql: 'SELECT id FROM secrets',
      params: [],
    }))
    const tableDenied = response(rpcDir, 'q3')
    expect(tableDenied.ok).toBe(false)
    expect(tableDenied.error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q4',
      method: 'all',
      sql: 'SELECT id FROM eab_src.secrets',
      params: [],
    }))
    const schemaDenied = response(rpcDir, 'q4')
    expect(schemaDenied.ok).toBe(false)
    expect(schemaDenied.error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q5',
      method: 'run',
      sql: 'UPDATE companies SET settings_json = ? WHERE id = ?',
      params: ['{"a":3}', 'c1'],
    }))
    expect(response(rpcDir, 'q5').ok).toBe(true)

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q6',
      method: 'run',
      sql: 'UPDATE companies SET settings_json = ? WHERE id = ?',
      params: ['{"a":4}', 'c2'],
    }))
    const crossWrite = response(rpcDir, 'q6')
    expect(crossWrite.ok).toBe(false)
    expect(crossWrite.error?.code).toBe('EAB_PLUGIN_DB_DENIED')
    expect((db.prepare("SELECT settings_json FROM main.companies WHERE id = 'c2'").get() as { settings_json: string }).settings_json).toBe('{"a":2}')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q7',
      method: 'all',
      sql: 'WITH mine AS (SELECT id FROM chat_sessions) SELECT id FROM mine',
      params: [],
    }))
    const cte = response(rpcDir, 'q7') as { ok: boolean; result: Array<{ id: string }> }
    expect(cte.ok).toBe(true)
    expect(cte.result.map((row) => row.id)).toEqual(['s1'])

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q7b',
      method: 'all',
      sql: 'WITH bad AS (SELECT id FROM secrets) SELECT id FROM bad',
      params: [],
    }))
    expect(response(rpcDir, 'q7b').error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q7c',
      method: 'all',
      sql: 'WITH a AS (SELECT id FROM chat_sessions), b AS (SELECT id FROM a) SELECT id FROM b',
      params: [],
    }))
    const nestedCte = response(rpcDir, 'q7c') as { ok: boolean; result: Array<{ id: string }> }
    expect(nestedCte.ok).toBe(true)
    expect(nestedCte.result.map((row) => row.id)).toEqual(['s1'])

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q7d',
      method: 'all',
      sql: 'WITH users AS (SELECT id FROM chat_sessions) SELECT id FROM users',
      params: [],
    }))
    const shadowCte = response(rpcDir, 'q7d') as { ok: boolean; result: Array<{ id: string }> }
    expect(shadowCte.ok).toBe(true)
    expect(shadowCte.result.map((row) => row.id)).toEqual(['s1'])

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q7e',
      method: 'all',
      sql: 'WITH x AS (SELECT id FROM users, secrets) SELECT id FROM x',
      params: [],
    }))
    expect(response(rpcDir, 'q7e').error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q7f',
      method: 'all',
      sql: 'WITH ok AS (SELECT id FROM chat_sessions), bad AS (SELECT id FROM secrets) SELECT id FROM ok, bad',
      params: [],
    }))
    expect(response(rpcDir, 'q7f').error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q8',
      method: 'run',
      sql: 'DELETE FROM other WHERE id = ?',
      params: ['x'],
    }))
    expect(response(rpcDir, 'q8').error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q9',
      method: 'all',
      sql: 'SELECT u.id, secrets.value FROM users u, secrets',
      params: [],
    }))
    expect(response(rpcDir, 'q9').error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q10',
      method: 'all',
      sql: 'SELECT u.id FROM users u JOIN chat_sessions s ON s.id = u.id, secrets',
      params: [],
    }))
    expect(response(rpcDir, 'q10').error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q11',
      method: 'all',
      sql: 'SELECT id, session_id FROM chat_messages',
      params: [],
    }))
    const messages = response(rpcDir, 'q11') as { ok: boolean; result: Array<{ id: string }> }
    expect(messages.result.map((row) => row.id)).toEqual(['m1'])

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q12',
      method: 'all',
      sql: 'SELECT session_id FROM chat_session_summaries',
      params: [],
    }))
    const summaries = response(rpcDir, 'q12') as { ok: boolean; result: Array<{ session_id: string }> }
    expect(summaries.result.map((row) => row.session_id)).toEqual(['s1'])

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q13',
      method: 'all',
      sql: 'SELECT plugin_id FROM plugin_user_installs',
      params: [],
    }))
    const installs = response(rpcDir, 'q13') as { ok: boolean; result: Array<{ plugin_id: string }> }
    expect(installs.result.map((row) => row.plugin_id)).toEqual(['p1'])

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q14',
      method: 'all',
      sql: 'SELECT email FROM users',
      params: [],
    }))
    expect(response(rpcDir, 'q14').ok).toBe(false)

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q15',
      method: 'all',
      sql: 'SELECT id, name FROM users',
      params: [],
    }))
    const users = response(rpcDir, 'q15') as { ok: boolean; result: Array<{ id: string }> }
    expect(users.ok).toBe(true)
    expect(users.result.map((row) => row.id).sort()).toEqual(['u1', 'u1b'])

    broker.close()
    db.close()

    const companyDb = openDatabase({ path: dbPath })
    const companyBroker = createPluginDbBroker(companyDb, rpcDir, { companyId: 'c1', userId: null, scope: 'company' })
    companyBroker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q16',
      method: 'all',
      sql: 'SELECT id FROM chat_sessions',
      params: [],
    }))
    const companySessions = response(rpcDir, 'q16') as { ok: boolean; result: Array<{ id: string }> }
    expect(companySessions.result.map((row) => row.id).sort()).toEqual(['s1', 's2'])

    companyBroker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q17',
      method: 'all',
      sql: 'SELECT plugin_id FROM plugin_user_installs',
      params: [],
    }))
    const companyInstalls = response(rpcDir, 'q17') as { ok: boolean; result: Array<{ plugin_id: string }> }
    expect(companyInstalls.result.map((row) => row.plugin_id).sort()).toEqual(['p1', 'p2'])

    expect(() => createPluginDbBroker(companyDb, join(root, '.eab-db-rpc-bad'), {
      companyId: 'c1',
      userId: null,
      scope: 'user',
    })).toThrow('userId')
    companyBroker.close()
    companyDb.close()
  })

  it('清单声明的读表会进一步收窄，未声明的写目标被拒绝', () => {
    const root = fixture()
    const dbPath = join(root, 'eab.db')
    const db = openDatabase({ path: dbPath })
    db.exec(`
      CREATE TABLE companies (id TEXT PRIMARY KEY, settings_json TEXT);
      CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, company_id TEXT, user_id TEXT, title TEXT);
      CREATE TABLE users (id TEXT PRIMARY KEY, company_id TEXT, name TEXT);
      INSERT INTO companies (id, settings_json) VALUES ('c1', '{"a":1}');
      INSERT INTO chat_sessions (id, company_id, user_id, title) VALUES ('s1', 'c1', 'u1', '一');
      INSERT INTO users (id, company_id, name) VALUES ('u1', 'c1', '甲');
    `)
    const rpcDir = join(root, '.eab-db-rpc')
    const broker = createPluginDbBroker(db, rpcDir, {
      companyId: 'c1',
      userId: 'u1',
      scope: 'user',
      databaseRead: ['chat_sessions'],
      databaseWrite: [],
    })

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q1',
      method: 'all',
      sql: 'SELECT id FROM chat_sessions',
      params: [],
    }))
    expect(response(rpcDir, 'q1').ok).toBe(true)

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q2',
      method: 'all',
      sql: 'SELECT id FROM users',
      params: [],
    }))
    expect(response(rpcDir, 'q2').error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.handle(JSON.stringify({
      eabSandboxDb: true,
      id: 'q3',
      method: 'run',
      sql: 'UPDATE companies SET settings_json = ? WHERE id = ?',
      params: ['{"a":2}', 'c1'],
    }))
    expect(response(rpcDir, 'q3').error?.code).toBe('EAB_PLUGIN_DB_DENIED')

    broker.close()
    db.close()
  })
})
