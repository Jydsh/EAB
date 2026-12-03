/**
 * P4d-1a 种子数据改写预览。
 *
 * 把每个 SQLite 迁移里的独立种子 INSERT 改写成 PG 写法，输出到预览目录供人工核对。
 * 不替换原始迁移，也不执行任何 SQL；触发器与表结构仍由后续 P4d-1b/1c 处理。
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rewriteSeedStatements } from '../packages/storage/src/pg-seed-compat.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

const sourceDir = resolve(repoRoot, argValue('--dir') ?? 'packages/storage/migrations')
const outDir = resolve(repoRoot, argValue('--out-dir') ?? '.eab-dev/p4d-seed-preview')
const reportPath = resolve(repoRoot, argValue('--report') ?? '.eab-dev/p4d-seed-preview.json')

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const files = readdirSync(sourceDir)
  .filter((file) => file.endsWith('.sql'))
  .sort((a, b) => a.localeCompare(b))

const report = {
  sourceDir,
  outDir,
  fileCount: files.length,
  rewrittenFiles: 0,
  rewrites: [] as Array<{ file: string; table: string; kind: string; before: string; after: string }>,
  unsupported: [] as Array<{ file: string; table: string; reason: string; statement: string }>,
}

for (const file of files) {
  const raw = readFileSync(join(sourceDir, file), 'utf8')
  const result = rewriteSeedStatements(raw)
  if (result.rewrites.length > 0) {
    report.rewrittenFiles += 1
    writeFileSync(join(outDir, file), result.sql, 'utf8')
  }
  for (const rewrite of result.rewrites) {
    report.rewrites.push({ file, ...rewrite })
  }
  for (const item of result.unsupported) {
    report.unsupported.push({ file, ...item })
  }
}

mkdirSync(dirname(reportPath), { recursive: true })
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

console.log(`源迁移：${sourceDir}`)
console.log(`含种子改写的文件：${report.rewrittenFiles}/${report.fileCount}`)
console.log(`可自动改写：${report.rewrites.length}`)
console.log(`需人工确认：${report.unsupported.length}`)
for (const item of report.rewrites) {
  console.log(`  [${item.kind}] ${item.file} → ${item.table}`)
}
for (const item of report.unsupported) {
  console.log(`  [unsupported] ${item.file} → ${item.table}: ${item.reason}`)
}
console.log(`\n预览目录：${outDir}`)
console.log(`报告：${reportPath}`)
