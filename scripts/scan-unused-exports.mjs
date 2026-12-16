/**
 * 未使用导出扫描（只读，出候选清单，不删代码）。
 *
 * 口径：
 * - 扫描 packages/server/src 下每个文件的导出符号；
 * - 在仓库内（后端 src/test、其它包、scripts、demo、plugins、workspaces、evals、skills）
 *   按单词边界统计符号出现次数；次数 ≤1（仅定义处）列为候选；
 * - 候选须人工核对：插件 RPC / 动态字符串调用 / 测试入口 / re-export 聚合可能被误判，禁止凭结果直接删。
 *
 * 用法：node scripts/scan-unused-exports.mjs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, extname } from 'node:path'

const ROOT = process.cwd()
const SCAN_DIRS = [
  'packages/server/src',
  'packages/server/test',
  'packages/domain/src',
  'packages/authz/src',
  'packages/storage/src',
  'packages/channel/src',
  'packages/workspace/src',
  'scripts',
  'demo',
  'plugins',
  'workspaces',
  'evals',
  'skills',
]
const SCAN_EXTS = new Set(['.ts', '.mjs', '.js', '.cjs'])

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    const full = join(dir, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (name === 'node_modules' || name === 'dist' || name === '.build' || name === '.eab-dev') continue
      walk(full, out)
    } else if (SCAN_EXTS.has(extname(name))) {
      out.push(full)
    }
  }
  return out
}

const scanFiles = SCAN_DIRS.flatMap((d) => walk(join(ROOT, d)))
const textByFile = new Map(scanFiles.map((f) => [f, readFileSync(f, 'utf8')]))
const allText = [...textByFile.values()].join('\n')

const exportRe = /export\s+(?:async\s+)?(function|const|let|var|class|interface|type|enum)\s+(\w+)/g
const exportBlockRe = /export\s*\{([^}]*)\}/g

const candidates = []
const srcDir = join(ROOT, 'packages/server/src')

for (const [file, text] of textByFile) {
  if (!file.startsWith(srcDir)) continue
  const symbols = new Map()
  for (const m of text.matchAll(exportRe)) {
    symbols.set(m[2], m[1])
  }
  for (const m of text.matchAll(exportBlockRe)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim()
      if (name && /^\w+$/.test(name)) symbols.set(name, 're-export')
    }
  }
  for (const [symbol, kind] of symbols) {
    const re = new RegExp(`\\b${symbol}\\b`, 'g')
    const count = (allText.match(re) ?? []).length
    if (count <= 1) {
      candidates.push({ file: relative(ROOT, file), symbol, kind, count })
    }
  }
}

candidates.sort((a, b) => a.file.localeCompare(b.file) || a.symbol.localeCompare(b.symbol))
console.log(`扫描文件 ${scanFiles.length} 个；未使用导出候选 ${candidates.length} 个：\n`)
for (const c of candidates) console.log(`${c.file}  ${c.kind}  ${c.symbol}  (引用 ${c.count})`)
