#!/usr/bin/env node
/**
 * 把能力包源目录打成可安装的 `.tar.gz`。
 *
 * 用法：
 *   node scripts/build-capability-package.mjs <源目录> <输出.tar.gz> [--key <私钥.pem>] [--publisher-id <id>] [--publisher-label <名字>] [--no-sign]
 *
 * 源目录必须已有 `capability.json`。脚本负责：
 *   1) 有 `--key` 时从私钥推出公钥，写 `publisher.json`（个人开发包带着自己的公钥走）；
 *   2) 递归收集文件 → 算 SHA256 → 写 `checksums.json`（含 capability.json 与 publisher.json）；
 *   3) 用私钥对规范化 checksums 签名 → 写 `signature.bin`；
 *   4) 打 `.tar.gz`（files 首字节对齐无关，tar-stream + gzip）。
 * 不签（--no-sign）只用于造「验签失败」的负向样本。
 */
import crypto from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pipeline } from 'node:stream/promises'

const require = createRequire(import.meta.url)
const tar = require('tar-stream')
const { createGzip } = await import('node:zlib')

const MANIFEST = 'capability.json'
const CHECKSUMS = 'checksums.json'
const SIGNATURE = 'signature.bin'
const PUBLISHER = 'publisher.json'

function canonicalChecksums(files) {
  const paths = Object.keys(files).sort()
  return Buffer.from(paths.map((rel) => `${rel}\0${String(files[rel]).toLowerCase()}\n`).join(''), 'utf8')
}

function fingerprintOf(publicKeyBase64) {
  const raw = Buffer.from(publicKeyBase64, 'base64')
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32).match(/.{1,4}/g).join(' ')
}

function flagValue(name) {
  const index = process.argv.indexOf(name)
  return index > -1 ? String(process.argv[index + 1] || '') : ''
}

async function sha256OfFile(target) {
  const hash = crypto.createHash('sha256')
  await pipeline(createReadStream(target), hash)
  return hash.digest('hex')
}

async function collect(dir, prefix = '') {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await collect(full, rel)))
    else if (entry.isFile()) {
      if (rel === CHECKSUMS || rel === SIGNATURE) continue
      out.push({ rel, full })
    }
  }
  return out
}

async function main() {
  const args = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
  const flags = new Set(process.argv.slice(2).filter((arg) => arg.startsWith('--')))
  const keyIndex = process.argv.indexOf('--key')
  const keyPath = keyIndex > -1 ? process.argv[keyIndex + 1] : ''
  const sourceDir = args[0]
  const output = args[1]
  if (!sourceDir || !output) {
    console.error('用法：node scripts/build-capability-package.mjs <源目录> <输出.tar.gz> [--key <私钥.pem>] [--no-sign]')
    process.exit(2)
  }
  const manifestPath = path.join(sourceDir, MANIFEST)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  if (!manifest.id || !manifest.version || !manifest.entry) {
    console.error('capability.json 缺 id / version / entry')
    process.exit(2)
  }

  let privateKey = null
  if (!flags.has('--no-sign')) {
    if (!keyPath) {
      console.error('缺少 --key <私钥.pem>；只造负向样本时用 --no-sign')
      process.exit(2)
    }
    privateKey = crypto.createPrivateKey(await readFile(keyPath, 'utf8'))
    const spki = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
    const publicKey = Buffer.from(spki).subarray(12).toString('base64')
    const fingerprint = fingerprintOf(publicKey)
    const existing = JSON.parse(await readFile(path.join(sourceDir, PUBLISHER), 'utf8').catch(() => 'null'))
    const publisherId = flagValue('--publisher-id')
      || String(existing?.id || '')
      || `dev-${fingerprint.replace(/\s+/g, '').slice(0, 8)}`
    const publisherLabel = flagValue('--publisher-label')
      || String(existing?.label || '')
      || '个人开发者'
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(publisherId)) {
      console.error('publisher-id 只能用小写字母、数字与连字符，≤40 字符')
      process.exit(2)
    }
    await writeFile(
      path.join(sourceDir, PUBLISHER),
      `${JSON.stringify({ id: publisherId, label: publisherLabel, publicKey }, null, 2)}\n`,
      'utf8',
    )
    console.log(`publisher: ${publisherId} (${publisherLabel}) ${fingerprint}`)
  }

  const files = await collect(sourceDir)
  if (!files.some((file) => file.rel === MANIFEST)) files.push({ rel: MANIFEST, full: manifestPath })
  const checksums = {}
  for (const file of files) checksums[file.rel] = await sha256OfFile(file.full)
  await writeFile(path.join(sourceDir, CHECKSUMS), `${JSON.stringify({ files: checksums }, null, 2)}\n`, 'utf8')

  const payload = canonicalChecksums(checksums)
  if (flags.has('--no-sign')) {
    await writeFile(path.join(sourceDir, SIGNATURE), crypto.randomBytes(64))
  } else {
    await writeFile(path.join(sourceDir, SIGNATURE), crypto.sign(null, payload, privateKey))
  }

  await mkdir(path.dirname(path.resolve(output)), { recursive: true })
  const pack = tar.pack()
  const sink = createWriteStream(output)
  const done = pipeline(pack, createGzip({ level: 9 }), sink)

  const names = [...files.map((file) => file.rel), CHECKSUMS, SIGNATURE].sort()
  for (const rel of names) {
    const buffer = await readFile(path.join(sourceDir, rel))
    await new Promise((resolve, reject) => {
      pack.entry({ name: rel, size: buffer.length, mode: 0o644, mtime: new Date() }, buffer, (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }
  pack.finalize()
  await done
  const info = await stat(output)
  console.log(`package: ${path.resolve(output)} (${info.size} bytes, ${names.length} files)`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
