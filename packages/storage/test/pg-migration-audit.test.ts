import { describe, expect, it } from 'vitest'
import { auditMigrationSql, auditMigrationsForPostgres } from '../src/pg-migration-audit.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

describe('P4d 迁移方言审计', () => {
  it('识别阻塞项与复核项，并忽略注释里的示例', () => {
    const sql = `
-- CREATE TRIGGER 示例，注释里不应计数
CREATE TABLE demo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  payload BLOB
);
INSERT OR IGNORE INTO demo (id, name) VALUES (1, 'a');
SELECT strftime('%s', 'now');
`
    const audit = auditMigrationSql('0001_demo.sql', sql)
    expect(audit.statements).toBe(3)
    const tokens = audit.issues.map((issue) => issue.token)
    expect(tokens).toContain('AUTOINCREMENT')
    expect(tokens).toContain('INTEGER PRIMARY KEY')
    expect(tokens).toContain('INSERT OR IGNORE')
    expect(tokens).toContain('BLOB')
    expect(tokens).toContain('strftime')
    expect(tokens).not.toContain('CREATE TRIGGER')
    expect(audit.issues.find((issue) => issue.token === 'INSERT OR IGNORE')?.severity).toBe('blocking')
    expect(audit.issues.find((issue) => issue.token === 'BLOB')?.severity).toBe('review')
  })

  it('按文件汇总阻塞与复核数量', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eab-pg-audit-'))
    try {
      writeFileSync(join(dir, '0001_a.sql'), 'CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT);')
      writeFileSync(join(dir, '0002_b.sql'), 'SELECT datetime(0);')
      const audit = auditMigrationsForPostgres(dir)
      expect(audit.fileCount).toBe(2)
      expect(audit.statementCount).toBe(2)
      expect(audit.blocking).toBe(1)
      expect(audit.review).toBeGreaterThanOrEqual(2)
      expect(audit.byToken.AUTOINCREMENT).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
