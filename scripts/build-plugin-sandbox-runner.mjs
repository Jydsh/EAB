/**
 * 构建插件工具 worker 的单文件 runner。
 *
 * AppContainer 不能像普通子进程那样读整个 pnpm / tsx 依赖树，所以 runner 必须提前
 * 打成一个只依赖 Node 内置模块的 ESM 文件。这里直接复用仓库里已有的 esbuild
 * （tsx/vite 的传递依赖），不新增运行时依赖。
 */
import { mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const pnpm = join(root, 'node_modules', '.pnpm')
const candidates = readdirSync(pnpm)
  .filter((name) => name.startsWith('esbuild@'))
  .sort()
if (candidates.length === 0) throw new Error('没有找到 esbuild，请先 pnpm install')
const esbuildMain = join(pnpm, candidates[candidates.length - 1], 'node_modules', 'esbuild', 'lib', 'main.js')
const esbuild = (await import(pathToFileURL(esbuildMain).href)).default

const outdir = join(root, 'packages', 'server', 'dist')
mkdirSync(outdir, { recursive: true })
const outfile = join(outdir, 'plugin-sandbox-runner.mjs')
await esbuild.build({
  entryPoints: [join(root, 'packages', 'server', 'src', 'plugin-sandbox-runner.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['node:*'],
  banner: {
    js: "import { createRequire as __sandboxCreateRequire } from 'node:module'; const require = __sandboxCreateRequire(import.meta.url);",
  },
  outfile,
  logLevel: 'info',
})
console.log(`plugin sandbox runner -> ${outfile}`)
