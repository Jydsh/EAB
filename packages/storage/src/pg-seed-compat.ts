/**
 * P4d-1a：种子数据语句的 PostgreSQL 兼容改写。
 *
 * 只处理独立的 `INSERT OR IGNORE` / `INSERT OR REPLACE` 语句，不碰触发器和表结构。
 * - `INSERT OR IGNORE` 语义等价于 `ON CONFLICT DO NOTHING`；
 * - `INSERT OR REPLACE` 需要明确冲突目标，目前只支持已知的 `eab_pg_outbox`，
 *   其余表必须人工确认，不能猜主键。
 */

export interface SeedRewrite {
  readonly table: string
  readonly kind: 'ignore' | 'replace'
  readonly before: string
  readonly after: string
}

export interface UnsupportedSeed {
  readonly table: string
  readonly statement: string
  readonly reason: string
}

export interface SeedRewriteResult {
  readonly sql: string
  readonly rewrites: readonly SeedRewrite[]
  readonly unsupported: readonly UnsupportedSeed[]
}

const KNOWN_REPLACE_TARGETS: Record<string, { readonly columns: readonly string[]; readonly update: readonly string[] }> = {
  eab_pg_outbox: {
    columns: ['entity', 'entity_id', 'op'],
    update: ['created_at'],
  },
}

interface StatementChunk {
  readonly text: string
  readonly terminator: string
}

function splitStatements(sql: string): StatementChunk[] {
  const chunks: StatementChunk[] = []
  let start = 0
  let index = 0
  let inSingle = false
  let inDouble = false
  let inTriggerBody = false
  while (index < sql.length) {
    const char = sql[index]
    const next = sql[index + 1]
    if (!inSingle && !inDouble && char === '-' && next === '-') {
      while (index < sql.length && sql[index] !== '\n') index += 1
      continue
    }
    if (!inSingle && !inDouble && char === '/' && next === '*') {
      index += 2
      while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index += 1
      index = Math.min(index + 2, sql.length)
      continue
    }
    if (!inSingle && !inDouble && /[A-Za-z_]/.test(char)) {
      let end = index + 1
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end] ?? '')) end += 1
      const word = sql.slice(index, end).toUpperCase()
      if (word === 'BEGIN' && leadingKeywordText(sql.slice(start, index)).toUpperCase().startsWith('CREATE TRIGGER')) {
        inTriggerBody = true
      }
      index = end
      continue
    }
    if (char === "'" && !inDouble) inSingle = !inSingle
    if (char === '"' && !inSingle) inDouble = !inDouble
    if (char === ';' && !inSingle && !inDouble) {
      if (inTriggerBody) {
        const before = sql.slice(start, index).trimEnd()
        if (!/\bEND$/i.test(before)) {
          index += 1
          continue
        }
        inTriggerBody = false
        chunks.push({ text: sql.slice(start, index), terminator: ';' })
        index += 1
        start = index
        continue
      }
      chunks.push({ text: sql.slice(start, index), terminator: ';' })
      index += 1
      start = index
      continue
    }
    index += 1
  }
  if (start < sql.length) chunks.push({ text: sql.slice(start), terminator: '' })
  return chunks
}

function leadingKeywordText(text: string): string {
  const withoutComments = text.replace(/^((\s*--[^\n]*\n)|(\s*\/\*[\s\S]*?\*\/))*/u, '')
  return withoutComments.trimStart()
}

function tableOfInsert(text: string): string {
  const match = /\bINSERT\s+(?:OR\s+(?:IGNORE|REPLACE)\s+)?INTO\s+([A-Za-z_][A-Za-z0-9_$]*)/i.exec(text)
  return match?.[1] ?? ''
}

function replacePrefix(text: string, prefix: string | RegExp): string {
  const index = text.search(prefix)
  return `${text.slice(0, index)}${text.slice(index).replace(prefix, 'INSERT INTO')}`
}

function appendBeforeTerminator(text: string, clause: string): string {
  return `${text.trimEnd()} ${clause}`
}

function rewriteStatement(text: string): { text: string; rewrite?: SeedRewrite; unsupported?: UnsupportedSeed } {
  const keyword = leadingKeywordText(text)
  if (!/^\s*INSERT\s+OR\s+(IGNORE|REPLACE)\b/i.test(keyword)) return { text }
  const match = /^\s*INSERT\s+OR\s+(IGNORE|REPLACE)\s+INTO\b/i.exec(keyword)
  if (!match) return { text }
  const kind = match[1]?.toUpperCase() === 'IGNORE' ? 'ignore' : 'replace'
  const table = tableOfInsert(keyword)
  const original = keyword.trim()

  if (kind === 'ignore') {
    const after = appendBeforeTerminator(replacePrefix(text, /\bINSERT\s+OR\s+IGNORE\s+INTO\b/i), 'ON CONFLICT DO NOTHING')
    return {
      text: after,
      rewrite: { table, kind, before: original, after: leadingKeywordText(after).trim() },
    }
  }

  const target = KNOWN_REPLACE_TARGETS[table]
  if (!target) {
    return {
      text,
      unsupported: {
        table: table || '(unknown)',
        statement: original.slice(0, 300),
        reason: 'INSERT OR REPLACE 的冲突目标未登记，不能安全改写',
      },
    }
  }
  const setClause = target.update.map((column) => `${column} = EXCLUDED.${column}`).join(', ')
  const after = appendBeforeTerminator(
    replacePrefix(text, /\bINSERT\s+OR\s+REPLACE\s+INTO\b/i),
    `ON CONFLICT (${target.columns.join(', ')}) DO UPDATE SET ${setClause}`,
  )
  return {
    text: after,
    rewrite: { table, kind, before: original, after: leadingKeywordText(after).trim() },
  }
}

export function rewriteSeedStatements(sql: string): SeedRewriteResult {
  const rewrites: SeedRewrite[] = []
  const unsupported: UnsupportedSeed[] = []
  const chunks = splitStatements(sql)
  const rewritten = chunks.map((chunk) => {
    const result = rewriteStatement(chunk.text)
    if (result.rewrite) rewrites.push(result.rewrite)
    if (result.unsupported) unsupported.push(result.unsupported)
    return `${result.text}${chunk.terminator}`
  })
  return { sql: rewritten.join(''), rewrites, unsupported }
}

/**
 * 把审计结果里的种子改写项汇总成人能看的清单。
 * 只读，不生成迁移文件。
 */
export function summarizeSeedRewrites(result: SeedRewriteResult): string {
  const lines = [
    `可自动改写：${result.rewrites.length}`,
    `需人工确认：${result.unsupported.length}`,
  ]
  for (const rewrite of result.rewrites) {
    lines.push(`- ${rewrite.kind === 'ignore' ? 'IGNORE → DO NOTHING' : 'REPLACE → DO UPDATE'} ${rewrite.table}`)
  }
  for (const item of result.unsupported) {
    lines.push(`- 未改写 ${item.table}：${item.reason}`)
  }
  return lines.join('\n')
}
