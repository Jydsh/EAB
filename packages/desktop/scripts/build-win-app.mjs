#!/usr/bin/env node
/**
 * 构建 Windows 桌面应用目录：复制 Electron 运行时 + EAB 桌面应用，供 NSIS 安装包直接打包。
 *
 * 不再产出 zip 或便携目录；桌面版只通过安装包分发。
 */
import { cp, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire, isBuiltin } from 'node:module'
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
  for (const file of ['main.mjs', 'desktop-session-provider.mjs', 'desktop-deep-link.mjs', 'preload.cjs', 'local-files.mjs', 'archive-codec.mjs', 'lease-guard.mjs', 'project-git.mjs', 'file-bridge.mjs', 'computer-idempotency.mjs', 'computer-approval.mjs', 'computer-memory.mjs', 'voice-early-action.mjs', 'installed-apps.mjs', 'virtual-desktop-manager.mjs', 'computer-host-manager.mjs', 'virtual-desktop-host.ps1', 'virtual-desktop-frame-health.ps1', 'virtual-desktop-cleanup.ps1', 'virtual-desktop-preview.html', 'virtual-desktop-preview-preload.cjs', 'computer-bar.html', 'computer-bar-preload.cjs', 'wake-listener.html', 'wake-listener.js', 'wake-preload.cjs', 'setup.html', 'recovery.html', 'launcher.html', 'launcher-preload.cjs', 'launcher-context.ps1', 'local-preview.html', 'local-preview-preload.cjs', 'file-browser.html', 'file-browser-preload.cjs', 'terminal-host.mjs', 'computer-control.ps1', 'doctor.mjs', 'recorder.mjs', 'voice-input.html', 'voice-input.js', 'voice-input-preload.cjs', 'asr-model.mjs', 'asr-host.mjs', 'capability-sandbox.mjs', 'capability-run.mjs', 'local-tools.mjs']) {
    await cp(path.join(packageRoot, file), path.join(appResources, file))
  }

  // 主进程新增本地模块时，复制清单很容易漏一项；打包后统一核对相对导入，
  // 缺文件就在构建期失败，不要等用户安装后才看到 ERR_MODULE_NOT_FOUND。
  const source = await readFile(path.join(appResources, 'main.mjs'), 'utf8')
  const localImports = [...source.matchAll(/from '\.\/([^']+)'/g)].map((match) => match[1])
  const missingImports = localImports.filter((file) => !existsSync(path.join(appResources, file)))
  if (missingImports.length > 0) {
    throw new Error(`桌面应用缺少 main.mjs 导入的本地文件：${missingImports.join(', ')}`)
  }
  // 预加载与页面是路径引用而不是 import，漏拷不会报错、只会让窗口变空壳（顶部条按钮全哑）。
  // 只校验「源目录里真有、且应随包发布」的文件；运行时生成的（配置、日志、dist 目录）不在此列。
  const hereRefs = [...new Set([...source.matchAll(/path\.join\(here, '([^']+)'\)/g)].map((match) => match[1]))]
  const missingRefs = hereRefs
    // 带斜杠或点前缀的是开发期落盘位置（日志、探针结果），不是随包发布的资源。
    .filter((file) => !file.includes('/') && !file.includes('\\') && !file.startsWith('.'))
    .filter((file) => existsSync(path.join(packageRoot, file)))
    .filter((file) => !existsSync(path.join(appResources, file)))
  if (missingRefs.length > 0) {
    throw new Error(`桌面应用缺少 main.mjs 按路径引用的本地文件：${missingRefs.join(', ')}`)
  }

  // 2.1 桌面端本机渲染层：新窗口加载 app://eab/index.html，不再依赖远端 /chat。
  const desktopUiDist = path.join(packageRoot, '..', 'desktop-ui', 'dist')
  if (!existsSync(path.join(desktopUiDist, 'index.html'))) {
    throw new Error('缺少桌面本机界面构建产物，请先执行 pnpm --filter @eab/desktop-ui build')
  }
  await cp(desktopUiDist, path.join(appResources, 'desktop-ui'), { recursive: true })

  // 2.2 随包自带的本机工具（ffmpeg 这类）：装完就能用，不需要用户再导入能力包。
  // 走 resources/app/tools/<id>/<exe>，和开发态的 packages/desktop/tools 布局一致，
  // local-tools.mjs 两处都会找。缺文件直接失败，不要在包里留一个「看起来有其实没有」的清单。
  const toolsSource = path.join(packageRoot, 'tools')
  if (existsSync(toolsSource)) {
    const toolsTarget = path.join(appResources, 'tools')
    await cp(toolsSource, toolsTarget, { recursive: true })
    const bundled = await readdir(toolsTarget)
    console.log(`Bundled tools: ${bundled.join(', ') || '(empty)'}`)
  } else {
    console.log('Bundled tools: 源目录不存在，跳过（local-tools.mjs 会返回空清单）')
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
  // D18 端侧离线语音：asr-host.mjs 在子进程里加载 sherpa-onnx-node。
  // 原生件按「兄弟目录」布局放：sherpa-onnx-node 的加载器会找 ../sherpa-onnx-win-x64/sherpa-onnx.node。
  const sherpaJs = path.join(packageRoot, 'node_modules', 'sherpa-onnx-node')
  if (await stat(sherpaJs).catch(() => null)) {
    const sherpaTarget = path.join(appResources, 'node_modules', 'sherpa-onnx-node')
    await mkdir(sherpaTarget, { recursive: true })
    await cp(sherpaJs, sherpaTarget, {
      recursive: true,
      // pnpm 的包目录是符号链接，必须解引用后才能按目录拷
      dereference: true,
      filter: (source) => !/test|README|\.md$/i.test(path.basename(source)),
    })
    const pnpmRoot = path.join(packageRoot, '..', '..', 'node_modules', '.pnpm')
    const nativeDir = (await readdir(pnpmRoot).catch(() => []))
      .filter((name) => name.startsWith('sherpa-onnx-win-x64@'))
      .sort()
      .pop()
    if (!nativeDir) throw new Error('未找到 sherpa-onnx-win-x64 原生包，请先在 packages/desktop 执行 pnpm install')
    await cp(
      path.join(pnpmRoot, nativeDir, 'node_modules', 'sherpa-onnx-win-x64'),
      path.join(appResources, 'node_modules', 'sherpa-onnx-win-x64'),
      { recursive: true, filter: (source) => !/\.md$/i.test(source) },
    )
  }

  // D14 本地能力包：运行层用 koffi 调 CreateJobObjectW 做内核级收口。
  // koffi 3.x 是「JS 壳 + @koromix/koffi-win32-x64 原生包」两层结构：
  // 壳里的 loadStatic 会 require('@koromix/koffi-win32-x64')，所以两棵都要进 app/node_modules。
  const koffiShell = path.join(packageRoot, 'node_modules', 'koffi')
  if (await stat(koffiShell).catch(() => null)) {
    await cp(koffiShell, path.join(appResources, 'node_modules', 'koffi'), {
      recursive: true,
      // pnpm 的包目录是符号链接，必须解引用后才能按目录拷
      dereference: true,
      // doc / vendor 是源码与文档，不参与运行
      filter: (source) => !/\.md$/i.test(source) && !/(^|[\\/])(doc|vendor)([\\/]|$)/i.test(source),
    })
    const koffiPnpmRoot = path.join(packageRoot, '..', '..', 'node_modules', '.pnpm')
    const koffiNativeDir = (await readdir(koffiPnpmRoot).catch(() => []))
      .filter((name) => name.startsWith('@koromix+koffi-win32-x64@'))
      .sort()
      .pop()
    if (!koffiNativeDir) throw new Error('未找到 @koromix/koffi-win32-x64 原生包，请先在 packages/desktop 执行 pnpm install')
    await cp(
      path.join(koffiPnpmRoot, koffiNativeDir, 'node_modules', '@koromix', 'koffi-win32-x64'),
      path.join(appResources, 'node_modules', '@koromix', 'koffi-win32-x64'),
      { recursive: true, filter: (source) => !/\.md$/i.test(source) },
    )
  }

  // D18：asr-model.mjs 用纯 JS 解 bzip2（Windows 自带 tar 没有 bzip2 后端），
  // 这两棵依赖树必须随包走。pnpm 的符号链接按真实目录拷贝，依赖平铺到同一个 node_modules。
  const runtimeDeps = ['unbzip2-stream', 'tar-stream']
  const copiedDeps = new Set()
  // pnpm 的依赖只在自己的 node_modules 里可见，所以按「从哪个包目录开始找」来解析
  const depQueue = runtimeDeps.map((name) => ({ name, from: packageRoot }))
  while (depQueue.length) {
    const { name, from } = depQueue.shift()
    if (copiedDeps.has(name)) continue
    copiedDeps.add(name)
    // buffer / stream 这类是老版本为浏览器垫片声明依赖，Node 里是内置模块，不随包
    if (isBuiltin(name)) continue
    const localRequire = createRequire(path.join(from, 'package.json'))
    let entry = ''
    try {
      // 有些包（tar-stream）不在 exports 里暴露 package.json，先解析入口再往上找包根
      entry = await realpath(localRequire.resolve(name))
    } catch {
      throw new Error(`打包缺少运行时依赖 ${name}（在 ${from} 里找不到），请先在 packages/desktop 执行 pnpm install`)
    }
    let realDir = path.dirname(entry)
    while (!(await stat(path.join(realDir, 'package.json')).catch(() => null))) {
      const parent = path.dirname(realDir)
      if (parent === realDir) throw new Error(`找不到依赖 ${name} 的包根目录`)
      realDir = parent
    }
    const target = path.join(appResources, 'node_modules', name)
    await mkdir(target, { recursive: true })
    await cp(realDir, target, {
      recursive: true,
      filter: (source) => !/\.md$/i.test(source) && !/(^|[\\/])(test|tests|examples?)([\\/]|$)/i.test(source),
    })
    const depPkg = JSON.parse(await readFile(path.join(realDir, 'package.json'), 'utf8'))
    for (const dep of Object.keys(depPkg.dependencies || {})) depQueue.push({ name: dep, from: realDir })
  }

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

  // Windows 渲染进程运行在 AppContainer 沙箱里。构建目录如果放在非系统盘，
  // 不会继承 Program Files 的 ACL，直接运行构建产物会以
  // install_dir_access.cc FATAL 退出。补一条只读执行权限，让构建目录也能做启动验收；
  // 安装到 Program Files 时仍由安装目录自身继承的 ACL 兜底。
  if (process.platform === 'win32') {
    try {
      execFileSync('icacls', [appDir, '/grant', '*S-1-15-2-1:(OI)(CI)(RX)'], { stdio: 'ignore' })
    } catch (error) {
      console.warn(`[build-win-app] 授予 AppContainer 读取权限失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  console.log(`EAB Desktop app: ${appDir}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
