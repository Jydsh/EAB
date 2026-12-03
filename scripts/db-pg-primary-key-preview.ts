/**
 * P4d-1b 自增主键改写预览。
 *
 * 只改写 `INTEGER PRIMARY KEY AUTOINCREMENT`，输出预览文件供核对；
 * 不替换原始迁移，也不执行 SQL。
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rewriteAutoincrementPrimaryKeys } from '../packages/storage/src/pg-primary-key-compat.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

const sourceDir = resolve(repoRoot, argValue('--dir') ?? 'packages/storage/migrations')
const outDir = resolve(repoRoot, argValue('--out-dir') ?? '.eab-dev/p4d-pk-preview')
const reportPath = resolve(repoRoot, argValue('--report') ?? '.eab-dev/p4d-pk-preview.json')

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
  rewrites: [] as Array<{ file: string; column: string; before: string; after: string }>,
}

for (const file of files) {
  const raw = readFileSync(join(sourceDir, file), 'utf8')
  const result = rewriteAutoincrementPrimaryKeys(raw)
  if (result.rewrites.length === 0) continue
  report.rewrittenFiles += 1
  for (const rewrite of result.rewrites) report.rewrites.push({ file, ...rewrite })
  writeFileSync(join(outDir, file), result.sql, 'utf8')
}

mkdirSync(dirname(reportPath), { recursive: true })
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

console.log(`源迁移：${sourceDir}`)
console.log(`含自增主键改写的文件：${report.rewrittenFiles}/${report.fileCount}`)
console.log(`可自动改写：${report.rewrites.length}`)
for (const item of report.rewrites) {
  console.log(`  ${item.file} → ${item.column}: ${item.after}`)
}
console.log(`\n预览目录：${outDir}`)
console.log(`报告：${reportPath}`)
