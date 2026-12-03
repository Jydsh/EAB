/**
 * P4d-3：把一批 SQLite 迁移改写为 PostgreSQL 可执行版本。
 *
 * 只处理“确定、可验证”的差异：
 * - `INSERT OR IGNORE/REPLACE`：复用 P4d-1a；
 * - `INTEGER PRIMARY KEY AUTOINCREMENT`：复用 P4d-1b；
 * - 所有 `INTEGER` 列改 `BIGINT`：SQLite INTEGER 是 64 位，PG INTEGER 会在毫秒时间戳上溢出；
 * - 简单 `CREATE TRIGGER ... RAISE(ABORT, 'msg')`：转成 PG 函数 + 触发器。
 *
 * 复杂触发器、FTS5、strftime、BLOB 等继续留在阻塞/复核清单，不静默生成。
 */
import { rewriteSeedStatements } from './pg-seed-compat.js'
import { rewriteAutoincrementPrimaryKeys } from './pg-primary-key-compat.js'
import { stripSqlComments } from './pg-migration-audit.js'

export type PgConvertSeverity = 'blocking' | 'review'

export interface PgConvertIssue {
  readonly token: string
  readonly severity: PgConvertSeverity
  readonly count: number
  readonly note: string
}

export interface PgMigrationConversion {
  readonly name: string
  readonly sql: string
  readonly manual: boolean
  readonly seedRewrites: number
  readonly primaryKeyRewrites: number
  readonly integerRewrites: number
  readonly triggersConverted: number
  readonly issues: readonly PgConvertIssue[]
}

const SIMPLE_RAISE_TRIGGER =
  /CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_$]*)\s+(BEFORE|AFTER)\s+(UPDATE|DELETE|INSERT)\s+ON\s+([A-Za-z_][A-Za-z0-9_$]*)\s+BEGIN\s+SELECT\s+RAISE\s*\(\s*ABORT\s*,\s*'((?:''|[^'])*)'\s*\)\s*;\s+END\s*;/gi

const REVIEW_PATTERNS: ReadonlyArray<{ token: string; regex: RegExp; note: string }> = [
  {
    token: 'strftime/datetime',
    regex: /\b(strftime|datetime|julianday|unixepoch)\s*\(/i,
    note: 'SQLite 时间函数，PG 需改成 now()/to_timestamp/EXTRACT。',
  },
  {
    token: 'BLOB',
    regex: /\bBLOB\b/i,
    note: 'PG 对应 BYTEA，读写驱动与长度语义需确认。',
  },
  {
    token: 'ON CONFLICT',
    regex: /\bON\s+CONFLICT\b/i,
    note: 'PG 支持 ON CONFLICT，但冲突目标可能与 SQLite 不同。',
  },
  {
    token: 'GLOB/IFNULL/GROUP_CONCAT',
    regex: /\b(GLOB|IFNULL|GROUP_CONCAT)\b/i,
    note: 'SQLite 专有函数，PG 需改成 LIKE/COALESCE/string_agg。',
  },
]

const BLOCKING_PATTERNS: ReadonlyArray<{ token: string; regex: RegExp; note: string }> = [
  {
    token: 'AUTOINCREMENT',
    regex: /\bAUTOINCREMENT\b/i,
    note: '自增主键尚未改写。',
  },
  {
    token: 'INSERT OR',
    regex: /\bINSERT\s+OR\s+(REPLACE|IGNORE)\b/i,
    note: '种子语句尚未改写。',
  },
  {
    token: 'CREATE VIRTUAL TABLE',
    regex: /\bCREATE\s+VIRTUAL\s+TABLE\b/i,
    note: 'SQLite 虚拟表不能直接执行。',
  },
  {
    token: 'RAISE(',
    regex: /\bRAISE\s*\(/i,
    note: '仍有 SQLite 触发器体未转换。',
  },
  {
    token: 'PRAGMA',
    regex: /\bPRAGMA\b/i,
    note: 'PRAGMA 不能进 PG 迁移。',
  },
  {
    token: 'WITHOUT ROWID',
    regex: /\bWITHOUT\s+ROWID\b/i,
    note: 'SQLite 表选项，PG 不支持。',
  },
  {
    token: 'randomblob/hex',
    regex: /\b(randomblob|hex)\s*\(/i,
    note: 'SQLite 随机字节/十六进制函数；PG 需改成 gen_random_uuid()/encode。',
  },
  {
    token: 'SQLite JSON',
    regex: /\b(json_extract|json_each|json_group_array|json_object|json_array)\s*\(/i,
    note: 'SQLite JSON 函数语义与 PG 不同，需逐条改写。',
  },
]

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function countMatches(sql: string, regex: RegExp): number {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  const global = new RegExp(regex.source, flags)
  return (sql.match(global) ?? []).length
}

/**
 * 只替换 SQL 词法里的 INTEGER，避免改到注释和字符串。
 * 保留 `INTEGER` 原样出现在说明文字里。
 */
export function rewriteIntegerToBigInt(sql: string): { sql: string; rewrites: number } {
  let out = ''
  let index = 0
  let inSingle = false
  let singleHasContent = false
  let inDouble = false
  let inLineComment = false
  let inBlockComment = false
  let rewrites = 0

  while (index < sql.length) {
    const char = sql[index] ?? ''
    const next = sql[index + 1] ?? ''

    if (inLineComment) {
      out += char
      index += 1
      if (char === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      out += char
      index += 1
      if (char === '*' && next === '/') {
        out += next
        index += 1
        inBlockComment = false
      }
      continue
    }
    if (!inSingle && !inDouble && char === '-' && next === '-') {
      out += char + next
      index += 2
      inLineComment = true
      continue
    }
    if (!inSingle && !inDouble && char === '/' && next === '*') {
      out += char + next
      index += 2
      inBlockComment = true
      continue
    }
    if (char === "'" && !inDouble) {
      if (!inSingle) {
        out += char
        index += 1
        inSingle = true
        singleHasContent = false
        continue
      }
      if (char === "'" && next === "'" && singleHasContent) {
        // 字符串内部的 '' 是转义单引号，仍留在字符串内。
        out += char + next
        index += 2
        continue
      }
      out += char
      index += 1
      inSingle = false
      singleHasContent = false
      continue
    }
    if (inSingle) singleHasContent = true
    if (char === '"' && !inSingle) {
      out += char
      index += 1
      inDouble = !inDouble
      continue
    }
    if (!inSingle && !inDouble && /[A-Za-z_]/.test(char)) {
      let end = index + 1
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end] ?? '')) end += 1
      const word = sql.slice(index, end)
      if (word.toUpperCase() === 'INTEGER') {
        out += 'BIGINT'
        rewrites += 1
      } else {
        out += word
      }
      index = end
      continue
    }
    out += char
    index += 1
  }

  return { sql: out, rewrites }
}

/** 简单 RAISE(ABORT) 触发器转 PG 函数 + 触发器；复杂体不猜，留给阻塞清单。 */
function convertSimpleRaiseTriggers(sql: string): { sql: string; converted: number } {
  let converted = 0
  const rewritten = sql.replace(SIMPLE_RAISE_TRIGGER, (_match, name: string, timing: string, event: string, table: string, message: string) => {
    converted += 1
    const fn = `eab_p4d_guard_${name}`.toLowerCase()
    return [
      `-- P4d PG trigger: ${name}`,
      `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger`,
      'LANGUAGE plpgsql AS $$',
      'BEGIN',
      `  RAISE EXCEPTION ${quoteLiteral(message.replace(/''/g, "'"))};`,
      'END;',
      '$$;',
      `DROP TRIGGER IF EXISTS ${name} ON ${table};`,
      `CREATE TRIGGER ${name}`,
      `${timing} ${event} ON ${table}`,
      `FOR EACH ROW EXECUTE FUNCTION ${fn}();`,
    ].join('\n')
  })
  return { sql: rewritten, converted }
}

export function findPgMigrationIssues(sql: string): PgConvertIssue[] {
  const plain = stripSqlComments(sql)
  const issues: PgConvertIssue[] = []
  for (const pattern of BLOCKING_PATTERNS) {
    const count = countMatches(plain, pattern.regex)
    if (count > 0) {
      issues.push({ token: pattern.token, severity: 'blocking', count, note: pattern.note })
    }
  }
  for (const pattern of REVIEW_PATTERNS) {
    const count = countMatches(plain, pattern.regex)
    if (count > 0) {
      issues.push({ token: pattern.token, severity: 'review', count, note: pattern.note })
    }
  }
  return issues
}

export function convertMigrationToPostgres(name: string, rawSql: string): PgMigrationConversion {
  const originalTriggerCount = countMatches(rawSql, /CREATE\s+TRIGGER/gi)

  const seed = rewriteSeedStatements(rawSql)
  const pks = rewriteAutoincrementPrimaryKeys(seed.sql)
  const integers = rewriteIntegerToBigInt(pks.sql)
  const triggers = convertSimpleRaiseTriggers(integers.sql)

  const triggerIssue: PgConvertIssue[] =
    triggers.converted === originalTriggerCount
      ? []
      : [
          {
            token: 'CREATE TRIGGER',
            severity: 'blocking',
            count: originalTriggerCount - triggers.converted,
            note: '只自动转换简单 RAISE(ABORT) 触发器；复杂触发器需人工改写。',
          },
        ]

  const issues = [...findPgMigrationIssues(triggers.sql), ...triggerIssue]
  return {
    name,
    sql: triggers.sql,
    manual: false,
    seedRewrites: seed.rewrites.length,
    primaryKeyRewrites: pks.rewrites.length,
    integerRewrites: integers.rewrites,
    triggersConverted: triggers.converted,
    issues,
  }
}
