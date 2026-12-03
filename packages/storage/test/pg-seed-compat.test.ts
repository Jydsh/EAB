import { describe, expect, it } from 'vitest'
import { rewriteSeedStatements } from '../src/pg-seed-compat.js'

describe('P4d-1a 种子数据 PG 改写', () => {
  it('INSERT OR IGNORE 改成 ON CONFLICT DO NOTHING', () => {
    const sql = `INSERT OR IGNORE INTO role_scopes (role_id, scope)\nVALUES ('member', 'chat:use');\n`
    const result = rewriteSeedStatements(sql)
    expect(result.unsupported).toHaveLength(0)
    expect(result.rewrites).toHaveLength(1)
    expect(result.rewrites[0]?.kind).toBe('ignore')
    expect(result.sql).toContain("INSERT INTO role_scopes (role_id, scope)")
    expect(result.sql.trimEnd()).toMatch(/ON CONFLICT DO NOTHING;$/)
  })

  it('eab_pg_outbox 的 INSERT OR REPLACE 按唯一键改 DO UPDATE', () => {
    const sql = `INSERT OR REPLACE INTO eab_pg_outbox (entity, entity_id, op, created_at)\nSELECT 'chat_sessions', id, 'upsert', COALESCE(updated_at, created_at)\n  FROM chat_sessions;\n`
    const result = rewriteSeedStatements(sql)
    expect(result.unsupported).toHaveLength(0)
    expect(result.rewrites[0]?.kind).toBe('replace')
    expect(result.sql).toContain('ON CONFLICT (entity, entity_id, op) DO UPDATE SET created_at = EXCLUDED.created_at;')
  })

  it('未知表的 INSERT OR REPLACE 不改写，交给人工确认', () => {
    const sql = 'INSERT OR REPLACE INTO unknown_table (id, value) VALUES (1, \'a\');\n'
    const result = rewriteSeedStatements(sql)
    expect(result.rewrites).toHaveLength(0)
    expect(result.unsupported).toHaveLength(1)
    expect(result.unsupported[0]?.table).toBe('unknown_table')
    expect(result.sql.toLowerCase()).toContain('insert or replace')
  })

  it('触发器体内的 INSERT OR REPLACE 不被误改', () => {
    const sql = `CREATE TRIGGER trg_demo AFTER INSERT ON demo\nBEGIN\n  INSERT OR REPLACE INTO eab_pg_outbox (entity, entity_id, op, created_at)\n  VALUES ('demo', NEW.id, 'upsert', NEW.created_at);\nEND;\n`
    const result = rewriteSeedStatements(sql)
    expect(result.rewrites).toHaveLength(0)
    expect(result.unsupported).toHaveLength(0)
    expect(result.sql).toContain('INSERT OR REPLACE')
  })

  it('字符串里的分号和注释不会被当成语句边界', () => {
    const sql = `-- 这里是注释；不是语句\nINSERT OR IGNORE INTO t (v) VALUES ('a;b');\n`
    const result = rewriteSeedStatements(sql)
    expect(result.rewrites).toHaveLength(1)
    expect(result.sql).toContain("'a;b'")
    expect(result.sql).toContain('ON CONFLICT DO NOTHING')
  })
})
