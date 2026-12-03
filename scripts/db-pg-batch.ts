/**
 * P4d-3：按批次把 SQLite 迁移转成 PG 兼容版本。
 *
 * 用法：
 *   pnpm db:pg-batch -- --from 0001 --to 0011
 *   pnpm db:pg-batch -- --from 0001 --to 0011 --write
 *   pnpm db:pg-batch -- --from 0001 --to 0011 --write --force
 *
 * 默认只预览；`--write` 才落盘。有 blocking 项时整批不写；
 * review 项默认也拒绝，确认语义后才加 `--allow-review`。
 * 复杂 SQL 可放在 `packages/storage/migrations-pg-overrides/` 同名文件，
 * 优先于自动转换结果，仍会做 blocking 扫描。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { convertMigrationToPostgres, findPgMigrationIssues } from '../packages/storage/src/pg-migration-compat.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

const from = arg('from')
const to = arg('to')
if (!from || !to) {
  console.error('[eab] 必须同时提供 --from 与 --to，例如 --from 0001 --to 0011')
  process.exit(2)
}

const sourceDir = resolve(repoRoot, arg('source') ?? 'packages/storage/migrations')
const outDir = resolve(repoRoot, arg('out') ?? 'packages/storage/migrations-pg')
const overridesDir = resolve(repoRoot, arg('overrides') ?? 'packages/storage/migrations-pg-overrides')
const write = process.argv.includes('--write')
const force = process.argv.includes('--force')
const allowReview = process.argv.includes('--allow-review')
const jsonOnly = process.argv.includes('--json')

const files = readdirSync(sourceDir)
  .filter((name) => {
    if (!name.endsWith('.sql')) return false
    if (name < from) return false
    return name <= to || name.startsWith(`${to}_`) || name === to
  })
  .sort()

if (files.length === 0) {
  console.error(`[eab] ${sourceDir} 中没有匹配 ${from}..${to} 的迁移`)
  process.exit(2)
}

const results = files.map((name) => {
  const overridePath = join(overridesDir, name)
  if (existsSync(overridePath)) {
    const sql = readFileSync(overridePath, 'utf8').replace(/^\uFEFF/, '')
    return {
      name,
      sql,
      manual: true,
      seedRewrites: 0,
      primaryKeyRewrites: 0,
      integerRewrites: 0,
      triggersConverted: 0,
      issues: findPgMigrationIssues(sql),
    }
  }
  const raw = readFileSync(join(sourceDir, name), 'utf8').replace(/^\uFEFF/, '')
  return convertMigrationToPostgres(name, raw)
})

const blocking = results.flatMap((result) => result.issues.filter((issue) => issue.severity === 'blocking').map((issue) => ({ file: result.name, ...issue })))
const reviews = results.flatMap((result) => result.issues.filter((issue) => issue.severity === 'review').map((issue) => ({ file: result.name, ...issue })))

if (jsonOnly) {
  console.log(JSON.stringify({ from, to, files: results, blocking, reviews }, null, 2))
} else {
  console.log(`批次：${from}..${to}，文件 ${results.length}`)
  for (const result of results) {
    const marker = result.manual ? 'manual' : `seed=${result.seedRewrites} pk=${result.primaryKeyRewrites} integer→bigint=${result.integerRewrites} trigger=${result.triggersConverted}`
    console.log(`  ${result.name}: ${marker}`)
  }
  if (blocking.length > 0) {
    console.log('阻塞项：')
    for (const issue of blocking) console.log(`  ${issue.file} ${issue.token} ×${issue.count} — ${issue.note}`)
  }
  if (reviews.length > 0) {
    console.log('复核项：')
    for (const issue of reviews) console.log(`  ${issue.file} ${issue.token} ×${issue.count} — ${issue.note}`)
  }
}

if (blocking.length > 0) {
  console.error('[eab] 存在 blocking 项，未写入任何文件')
  process.exit(1)
}
if (reviews.length > 0 && !allowReview) {
  console.error('[eab] 存在 review 项；确认后加 --allow-review 再写入')
  process.exit(1)
}

if (!write) {
  console.log('[eab] 预览模式，未写入；需要落盘请加 --write')
  process.exit(0)
}

mkdirSync(outDir, { recursive: true })
let written = 0
let unchanged = 0
for (const result of results) {
  const target = join(outDir, result.name)
  const header = result.manual
    ? [
        `-- Manual PG override from packages/storage/migrations-pg-overrides/${result.name}`,
        '-- Keep this file in sync with the SQLite migration; review before applying.',
      ]
    : [
        `-- Generated from packages/storage/migrations/${result.name}`,
        '-- P4d PG compatibility batch. Do not edit by hand; regenerate with `pnpm db:pg-batch`.',
      ]
  const content = [...header, '', result.sql].join('\n')
  if (existsSync(target)) {
    const current = readFileSync(target, 'utf8')
    if (current === content) {
      unchanged += 1
      continue
    }
    if (!force) {
      console.error(`[eab] 目标已存在且内容不同：${target}；确认覆盖请加 --force`)
      process.exit(1)
    }
  }
  writeFileSync(target, content, 'utf8')
  written += 1
}
console.log(`[eab] 已写入 ${written} 个，未变化 ${unchanged} 个；目录 ${outDir}`)
