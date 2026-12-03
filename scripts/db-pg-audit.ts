/**
 * P4d-1 迁移方言审计 CLI。
 *
 * 用法：
 *   pnpm db:pg-audit
 *   pnpm db:pg-audit -- --out .eab-dev/p4d-migration-audit.json
 *   pnpm db:pg-audit -- --dir packages/storage/migrations --json
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditMigrationsForPostgres } from '../packages/storage/src/pg-migration-audit.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

const dir = resolve(repoRoot, argValue('--dir') ?? 'packages/storage/migrations')
const audit = auditMigrationsForPostgres(dir)
const out = argValue('--out')
const jsonOnly = process.argv.includes('--json')

if (out) {
  const path = resolve(repoRoot, out)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(audit, null, 2)}\n`, 'utf8')
}

if (jsonOnly) {
  process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`)
} else {
  console.log(`迁移目录：${dir}`)
  console.log(`文件：${audit.fileCount}，语句：${audit.statementCount}`)
  console.log(`阻塞项：${audit.blocking}，复核项：${audit.review}`)
  console.log('按写法统计：')
  for (const [token, count] of Object.entries(audit.byToken).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${token}\t${count}`)
  }
  console.log('')
  console.log('前 40 条阻塞/复核：')
  const issues = audit.files
    .flatMap((file) => file.issues)
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'blocking' ? -1 : 1) || a.file.localeCompare(b.file) || a.line - b.line)
  for (const issue of issues.slice(0, 40)) {
    console.log(`[${issue.severity}] ${issue.file}:${issue.line} ${issue.token} — ${issue.snippet}`)
  }
  if (out) console.log(`\nJSON 已写入：${resolve(repoRoot, out)}`)
}
