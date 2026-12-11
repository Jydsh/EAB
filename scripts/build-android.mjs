#!/usr/bin/env node
/**
 * 打 EAB 安卓安装包。
 *
 *   node scripts/build-android.mjs                 # 调试包（debug，可直接装）
 *   node scripts/build-android.mjs --release        # 正式包（release + 签名）
 *   node scripts/build-android.mjs --release --version 2026.12.20
 *
 * 为什么单独写一个脚本：Capacitor 的三步（sync → gradle → 收产物）很容易漏掉某一步，
 * 尤其是 sync——漏了就会打进上一次的兜底页。这里把顺序固定死，并顺手算 SHA256。
 *
 * 版本号：默认取 android/app/build.gradle 里的值；带 --version 时按 v年月日 约定
 * 覆盖 versionName，versionCode 用日期数字（2026.12.20 → 20261220）。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const mobileDir = join(root, 'packages', 'mobile')
const androidDir = join(mobileDir, 'android')
const outDir = join(root, 'release', 'android')

const args = process.argv.slice(2)
const release = args.includes('--release')
const versionArg = args.includes('--version') ? args[args.indexOf('--version') + 1] : null

/** Windows 上默认把工具链装在 C:\Android，这里做一次兜底，免得每次都要先开终端设环境变量 */
const env = {
  ...process.env,
  // Capacitor 7 的 android 模块是 Java 21 源级，JDK 17 会报"无效源发行版: 21"
  JAVA_HOME: process.env.JAVA_HOME || 'C:\\Android\\jdk21',
  ANDROID_HOME: process.env.ANDROID_HOME || 'C:\\Android\\sdk',
  ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT || 'C:\\Android\\sdk',
}

/**
 * Gradle 入口：优先用本地解压好的发行版。
 * 仓库自带的 gradlew 在弱网下会把 219 MB 的发行包下到一半再重来，实测卡过两次，
 * 所以这里先找 C:\Android\gradle 下的可执行文件，找不到才退回 wrapper。
 */
const localGradle = 'C:\\Android\\gradle\\gradle-8.11.1\\bin\\gradle.bat'
const gradleCmd = existsSync(localGradle) ? localGradle : process.platform === 'win32' ? 'gradlew.bat' : './gradlew'

function run(cmd, cmdArgs, cwd) {
  const r = spawnSync(cmd, cmdArgs, { cwd, env, stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) {
    console.error(`\n✗ 命令失败：${cmd} ${cmdArgs.join(' ')}`)
    process.exit(r.status ?? 1)
  }
}

function readVersionName() {
  const gradle = readFileSync(join(androidDir, 'app', 'build.gradle'), 'utf8')
  const m = gradle.match(/versionName\s+project\.hasProperty\('eabVersionName'\)\s*\?\s*project\.eabVersionName\s*:\s*"([^"]+)"/)
  return m ? m[1] : '0.0.0-dev'
}

/** 2026.12.20 / v2026.12.20 → { name: '2026.12.20', code: 20261220 } */
function parseVersion(raw) {
  const digits = String(raw).replace(/^v/, '').replace(/[^\d.]/g, '')
  const code = Number(digits.replace(/\./g, '').slice(0, 9))
  if (!Number.isFinite(code) || code <= 0) {
    console.error(`版本号无法解析：${raw}（应为 v年月日，例如 v2026.12.20）`)
    process.exit(1)
  }
  return { name: digits, code }
}

console.log('· 同步 Web 资源到 Android 工程')
run('npx', ['cap', 'sync', 'android'], mobileDir)

const gradleArgs = [release ? 'assembleRelease' : 'assembleDebug', '--no-daemon', '--console=plain']
let versionName = readVersionName()
if (versionArg) {
  const v = parseVersion(versionArg)
  versionName = v.name
  gradleArgs.push(`-PeabVersionName=${v.name}`, `-PeabVersionCode=${v.code}`)
  console.log(`· 使用版本号 ${v.name}（versionCode ${v.code}）`)
}

console.log(`· 编译 ${release ? 'release' : 'debug'} 包`)
run(gradleCmd, gradleArgs, androidDir)

const built = join(
  androidDir,
  'app',
  'build',
  'outputs',
  'apk',
  release ? 'release' : 'debug',
  release ? 'app-release.apk' : 'app-debug.apk',
)
if (!existsSync(built)) {
  console.error(`✗ 没找到产物：${built}`)
  process.exit(1)
}

const suffix = release ? '' : '-debug'
const target = join(outDir, `eab-android-universal-v${versionName}${suffix}.apk`)
mkdirSync(outDir, { recursive: true })
copyFileSync(built, target)

const buf = readFileSync(target)
const sha = createHash('sha256').update(buf).digest('hex')
writeFileSync(`${target}.sha256`, `${sha}  ${basename(target)}\n`)

const mb = (buf.length / 1024 / 1024).toFixed(1)
console.log(`\n✓ ${basename(target)}  ${mb} MB`)
console.log(`  sha256: ${sha}`)
console.log(`  路径:   ${target}`)
if (release) {
  console.log('  下一步：把 apk 与 .sha256 一起上传到服务器下载页的 Android 磁贴')
}