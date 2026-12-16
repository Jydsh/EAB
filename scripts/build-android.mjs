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
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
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

/**
 * 正式包必须用发布签名：先确认本机备好了 keystore.properties + .jks，
 * 否则等到 gradle 报错时人已经在看编译日志了。
 */
const keystoreDir = join(process.env.USERPROFILE || process.env.HOME || '', '.eab', 'keystore')
if (release && !existsSync(join(keystoreDir, 'keystore.properties'))) {
  console.error(`✗ 缺少发布签名材料：${join(keystoreDir, 'keystore.properties')}`)
  console.error('  正式包不允许用调试签名。keystore 一旦丢失，同包名的升级包就再也签不出来，务必备份。')
  process.exit(1)
}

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

/**
 * 正式包的签名体检 + 交付信息。
 * 三件事在这里一次性做完，避免"发出去的包是调试签名/换过密钥"这类事故：
 *   1. apksigner 校验签名方案（要求 v2 + v3 都通过），并读出证书指纹；
 *   2. 证书指纹与 release/android/eab-signing.json 里记下的一比对，不一致直接失败——
 *      升级包必须与已装版本同签名，否则用户只能卸载重装；
 *   3. 把版本号、构建时间、sha256、指纹写成 build.json，给下载页和运维对账用。
 */
if (release) {
  const buildTools = join(env.ANDROID_HOME, 'build-tools')
  const versions = existsSync(buildTools)
    ? readdirSync(buildTools).filter((v) => existsSync(join(buildTools, v, `apksigner${process.platform === 'win32' ? '.bat' : ''}`)))
    : []
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  if (!versions.length) {
    console.error('✗ 找不到 apksigner，无法校验签名；正式包不签发未经校验的产物')
    process.exit(1)
  }
  const bin = join(buildTools, versions[0])
  const apksigner = join(bin, `apksigner${process.platform === 'win32' ? '.bat' : ''}`)
  const aapt2 = join(bin, `aapt2${process.platform === 'win32' ? '.exe' : ''}`)

  // 注意：路径里有空格（D:\AI kaifa\...），.bat 只能过 shell 跑，参数要自己加引号
  const verify = spawnSync(`"${apksigner}" verify --verbose --print-certs "${target}"`, {
    encoding: 'utf8',
    shell: true,
  })
  const report = `${verify.stdout || ''}\n${verify.stderr || ''}`
  if (verify.status !== 0) {
    console.error('✗ 签名校验没通过：\n' + report)
    process.exit(1)
  }
  const scheme = (name) => new RegExp(`Verified using ${name} scheme[^:]*:\\s*(true|false)`, 'i').exec(report)?.[1] === 'true'
  const v1 = scheme('v1')
  const v2 = scheme('v2')
  const v3 = scheme('v3')
  const dn = /Signer #1 certificate DN:\s*(.+)/.exec(report)?.[1]?.trim() || ''
  const certSha = (/Signer #1 certificate SHA-256 digest:\s*([0-9a-f]+)/i.exec(report)?.[1] || '').toLowerCase()

  if (!v2 || !v3) {
    console.error(`✗ 签名方案不全（v1=${v1} v2=${v2} v3=${v3}）：正式包必须 v2 + v3`)
    process.exit(1)
  }
  if (!certSha) {
    console.error('✗ 读不出签名证书指纹')
    process.exit(1)
  }
  if (/Android Debug/i.test(dn)) {
    console.error(`✗ 这是调试签名（${dn}），禁止当正式包分发`)
    process.exit(1)
  }

  const badging = spawnSync(aapt2, ['dump', 'badging', target], { encoding: 'utf8' })
  const meta = badging.stdout || ''
  const pkg = /package: name='([^']+)'/.exec(meta)?.[1] || 'com.eab.workbench'
  const code = /versionCode='([^']+)'/.exec(meta)?.[1] || ''
  const name = /versionName='([^']+)'/.exec(meta)?.[1] || versionName
  const sdk = /minSdkVersion:'([^']+)'/.exec(meta)?.[1] || ''
  const targetSdk = /targetSdkVersion:'([^']+)'/.exec(meta)?.[1] || ''
  const perms = [...meta.matchAll(/uses-permission: name='([^']+)'/g)].map((m) => m[1].replace(/^android\.permission\./, ''))

  const pinFile = join(outDir, 'eab-signing.json')
  let pin = null
  if (existsSync(pinFile)) {
    try {
      pin = JSON.parse(readFileSync(pinFile, 'utf8'))
    } catch {
      pin = null
    }
  }
  if (pin && pin.certSha256 && pin.certSha256 !== certSha) {
    console.error('\n✗ 签名证书和已记录的不一致，这样的包覆盖安装会被系统拒绝：')
    console.error(`  记录：${pin.certSha256}`)
    console.error(`  本次：${certSha}`)
    console.error('  确认要换密钥，就先删掉 release/android/eab-signing.json（老用户将需要卸载重装）。')
    process.exit(1)
  }
  if (!pin) {
    writeFileSync(
      pinFile,
      JSON.stringify(
        {
          packageName: pkg,
          certSha256: certSha,
          certDn: dn,
          keyAlias: 'eab',
          note: '升级包必须用同一份 keystore 签名；改了这里就等于换了签名，老用户只能卸载重装。',
        },
        null,
        2,
      ) + '\n',
    )
  }

  const info = {
    artifact: basename(target),
    packageName: pkg,
    versionName: name,
    versionCode: Number(code) || 0,
    buildTime: new Date().toISOString(),
    sizeBytes: buf.length,
    sha256: sha,
    signing: { v1, v2, v3, certSha256: certSha, certDn: dn, keyAlias: 'eab' },
    permissions: perms,
    minSdk: sdk,
    targetSdk,
  }
  writeFileSync(join(outDir, `eab-android-${name}.build.json`), JSON.stringify(info, null, 2) + '\n')

  console.log(`  签名:   v1=${v1} v2=${v2} v3=${v3}`)
  console.log(`  证书:   ${dn}`)
  console.log(`  指纹:   ${certSha}`)
  console.log(`  版本:   ${name} (${code})  构建时间 ${info.buildTime}`)
  console.log(`  权限:   ${perms.join(' / ')}`)
  console.log(`  清单:   ${join(outDir, `eab-android-${name}.build.json`)}`)
  console.log('  下一步：把 apk、.sha256 与这份 build.json 一起上传到服务器下载页的 Android 磁贴')
}