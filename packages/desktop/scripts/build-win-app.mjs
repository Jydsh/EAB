#!/usr/bin/env node
/**
 * 构建 Windows 桌面应用目录：复制 Electron 运行时 + EAB 桌面应用，供 NSIS 安装包直接打包。
 *
 * 不再产出 zip 或便携目录；桌面版只通过安装包分发。
 */
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rcedit } from 'rcedit'
import { signFileIfConfigured } from './code-sign.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(here, '..')
const electronDist = path.join(packageRoot, 'node_modules', 'electron', 'dist')
const releaseRoot = path.join(packageRoot, 'release')
const appDir = path.join(releaseRoot, 'EAB-Windows-x64-app')
const appResources = path.join(appDir, 'resources', 'app')

async function main() {
  if (!(await stat(path.join(electronDist, 'electron.exe')).catch(() => null))) {
    throw new Error('未找到 Electron 运行时，请先在 packages/desktop 执行 pnpm install')
  }

  // 桌面安装包版本跟网页共用项目根 package.json：网页 /api/health 读同一个值，
  // 不再单独维护 packages/desktop/package.json 的版本，避免桌面和网页漂移。
  const pkg = JSON.parse(await readFile(path.resolve(packageRoot, '..', '..', 'package.json'), 'utf8'))
  await rm(appDir, { recursive: true, force: true })
  await mkdir(appResources, { recursive: true })

  // 1. Electron 运行时（去掉默认 app，避免和我们的 resources/app 混在一起）
  await cp(electronDist, appDir, { recursive: true })
  await rm(path.join(appDir, 'resources', 'default_app.asar'), { force: true })
  await rm(path.join(appDir, 'electron.exe'), { force: true })
  // electronDist 在开发机被运行过时会留下 Chromium debug.log，属于本机日志，不能进分发包。
  await rm(path.join(appDir, 'debug.log'), { force: true })
  const electronExe = path.join(appDir, 'EAB.exe')
  await cp(path.join(electronDist, 'electron.exe'), electronExe)

  // Electron 运行时自带 Electron 图标。只在快捷方式里换图标不够：
  // Windows 的标题栏小图标、资源管理器和 exe 文件本身都读 PE 里的图标。
  // 构建时把品牌 ICO 写入 EAB.exe，保证从安装包到任务栏、标题栏、快捷方式一致。
  const iconSource = path.join(packageRoot, 'installer', 'assets', 'eab.ico')
  await rcedit(electronExe, {
    icon: iconSource,
    'version-string': {
      ProductName: 'EAB',
      FileDescription: 'EAB 企业智能体基座',
      CompanyName: 'EAB',
      LegalCopyright: 'Copyright EAB',
    },
    'file-version': pkg.version,
    'product-version': pkg.version,
  })
  // 安装器只签外层 EXE；应用本体 EAB.exe 也要签，避免安装后启动仍提示未知发布者。
  signFileIfConfigured(electronExe)

  // 2. 应用代码（只复制运行所需文件，不带 devDependencies）
  for (const file of ['main.mjs', 'preload.cjs', 'local-files.mjs', 'setup.html', 'terminal-host.mjs', 'computer-control.ps1']) {
    await cp(path.join(packageRoot, file), path.join(appResources, file))
  }

  // 终端宿主在独立子进程里加载 node-pty。node-pty 是带原生 .node 的运行时依赖，
  // 不能只复制 JS；这里把 lib 与 win32-x64 预编译件一起放进 resources/app/node_modules，
  // 让 terminal-host.mjs 的 createRequire 能在安装目录里直接找到它。
  const nodePtySource = path.join(packageRoot, 'node_modules', 'node-pty')
  const nodePtyTarget = path.join(appResources, 'node_modules', 'node-pty')
  await mkdir(path.join(nodePtyTarget, 'prebuilds'), { recursive: true })
  await cp(path.join(nodePtySource, 'package.json'), path.join(nodePtyTarget, 'package.json'))
  await cp(path.join(nodePtySource, 'lib'), path.join(nodePtyTarget, 'lib'), {
    recursive: true,
    filter: (source) => !/\.test\.js(\.map)?$/.test(source),
  })
  await cp(path.join(nodePtySource, 'prebuilds', 'win32-x64'), path.join(nodePtyTarget, 'prebuilds', 'win32-x64'), {
    recursive: true,
    // 调试符号 PDB 不参与运行，去掉可少带约 23MB。
    filter: (source) => !source.toLowerCase().endsWith('.pdb'),
  })
  const assetSource = path.join(packageRoot, 'installer', 'assets')
  const assetTarget = path.join(appResources, 'assets')
  await mkdir(assetTarget, { recursive: true })
  for (const file of ['eab.ico', 'eab.png']) {
    await cp(path.join(assetSource, file), path.join(assetTarget, file))
  }
  const appPackage = {
    name: 'eab-desktop',
    productName: 'EAB',
    version: pkg.version || '0.0.0',
    private: true,
    type: 'module',
    main: 'main.mjs',
    description: 'EAB 桌面宿主：原生 Chromium 网页标签',
  }
  await writeFile(path.join(appResources, 'package.json'), JSON.stringify(appPackage, null, 2), 'utf8')

  console.log(`EAB Desktop app: ${appDir}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
