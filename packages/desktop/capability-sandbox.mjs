/**
 * D14 本地能力包沙箱 · 安装层
 *
 * 只做「包 → 可信装在本地」这一半，运行在 capability-run.mjs。
 *
 * 四条硬约束（与设计稿一致）：
 * 1) 只认信任根里的公钥签过的包，没有「忽略签名」开关；
 * 2) 逐文件比对 SHA256，多一个 / 少一个 / 改一个字节都不装；
 * 3) 落盘走 `.staging-…` 再 rename，`index.json` 指针切换是唯一一步「生效」；
 * 4) 解包拒绝绝对路径与 `..`，符号链接一律不认（只落普通文件与目录）。
 *
 * 包结构：
 *   capability.json      清单
 *   checksums.json       逐文件 SHA256（{ files: { relPath: sha256 } }）
 *   signature.bin        对规范化 checksums 摘要的 ed25519 签名（裸 64 字节）
 *   bin/… files/…        载荷
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, verify as verifySignature } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'

const require = createRequire(import.meta.url)
const tar = require('tar-stream')

export const CAPABILITY_MANIFEST = 'capability.json'
export const CAPABILITY_CHECKSUMS = 'checksums.json'
export const CAPABILITY_SIGNATURE = 'signature.bin'
export const CAPABILITY_PUBLISHER = 'publisher.json'
export const CAPABILITY_INDEX = 'index.json'
export const CAPABILITY_TRUST_FILE = 'trust-keys.json'
export const CAPABILITY_DEV_KEY = 'dev-key.pem'

/**
 * 官方信任根。生产发布前替换成正式公钥；当前是开发测试对，
 * 私钥只在 `.eab-dev/cap-keys/`，不进仓库也不进安装包。
 */
export const OFFICIAL_TRUST_KEYS = [
  {
    id: 'eab-official-dev',
    label: 'EAB 官方（开发测试）',
    publicKey: 'l7NEs57Z5upKyFkehCtgRsEo0M1f/RpbuXctWncqtlM=',
  },
]

/** 单个包解压后总大小上限，防止 zip 炸弹把磁盘写满 */
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024
const MAX_ENTRIES = 4000

/** 包 id 规则：小写字母数字与连字符 */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/
/** 版本号规则：数字与点，允许 `1.2.3` / `1.2` */
const VERSION_PATTERN = /^\d+(\.\d+){0,3}$/

export class CapabilityError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'CapabilityError'
    this.code = options.code || 'EAB_VALIDATION'
    this.details = options.details
  }
}

export function capabilitiesRoot(userDataDir) {
  return path.join(userDataDir, 'capabilities')
}

export function capabilityIndexPath(userDataDir) {
  return path.join(capabilitiesRoot(userDataDir), CAPABILITY_INDEX)
}

export function capabilityTrustPath(userDataDir) {
  return path.join(capabilitiesRoot(userDataDir), CAPABILITY_TRUST_FILE)
}

export function capabilityDir(userDataDir, id, version) {
  return path.join(capabilitiesRoot(userDataDir), id, version)
}

function spkiKeyOf(rawBase64) {
  // ed25519 的 SPKI 头固定 12 字节，后面 32 字节才是裸公钥
  const raw = Buffer.from(String(rawBase64 || ''), 'base64')
  if (raw.length !== 32) throw new CapabilityError('公钥格式不对（应为 32 字节 ed25519）')
  const prefix = Buffer.from('302a300506032b6570032100', 'hex')
  return createPublicKey({ key: Buffer.concat([prefix, raw]), format: 'der', type: 'spki' })
}

/** 从 ed25519 公钥算一个短指纹，给「信任这个开发者」对话框看，不泄露私钥。 */
export function keyFingerprint(rawBase64) {
  const raw = Buffer.from(String(rawBase64 || ''), 'base64')
  if (raw.length !== 32) throw new CapabilityError('公钥格式不对（应为 32 字节 ed25519）')
  const hex = createHash('sha256').update(raw).digest('hex')
  return hex.slice(0, 32).match(/.{1,4}/g).join(' ')
}

/** 包内 `publisher.json`：让个人开发者的包能带着自己的公钥走，安装时由用户确认信任。 */
function validatePublisher(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  const publicKey = String(raw.publicKey || '').trim()
  if (!ID_PATTERN.test(id)) return null
  try {
    spkiKeyOf(publicKey)
  } catch {
    return null
  }
  return { id, label: String(raw.label || id), publicKey, fingerprint: keyFingerprint(publicKey) }
}

/**
 * 本机开发密钥：第一次调用生成 ed25519 私钥，之后复用。
 * 私钥只落在 `<userData>\capabilities\dev-key.pem`，返回值只带路径与公钥，
 * 打包脚本拿这个路径签名；安装时仍要用户确认一次「信任这个开发者」。
 */
export async function ensureDevKey(userDataDir) {
  const root = capabilitiesRoot(userDataDir)
  await mkdir(root, { recursive: true })
  const keyPath = path.join(root, CAPABILITY_DEV_KEY)
  let privateKeyPem = ''
  try {
    privateKeyPem = await readFile(keyPath, 'utf8')
  } catch {
    const pair = generateKeyPairSync('ed25519')
    privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    await writeFile(keyPath, privateKeyPem, { encoding: 'utf8', mode: 0o600 })
  }
  const privateKey = createPrivateKey(privateKeyPem)
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
  const publicKey = Buffer.from(spki).subarray(12).toString('base64')
  const fingerprint = keyFingerprint(publicKey)
  const id = `dev-${fingerprint.replace(/\s+/g, '').slice(0, 8)}`
  return {
    id,
    label: '本机开发密钥',
    publicKey,
    fingerprint,
    privateKeyPath: keyPath,
    algorithm: 'ed25519',
  }
}

async function readJsonFile(target, fallback) {
  try {
    const text = await readFile(target, 'utf8')
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/** 信任根：内置官方 + 本地导入的企业公钥 */
export async function trustKeysOf(userDataDir) {
  const local = await readJsonFile(capabilityTrustPath(userDataDir), { keys: [] })
  const extra = Array.isArray(local?.keys) ? local.keys : []
  const merged = [...OFFICIAL_TRUST_KEYS]
  const seen = new Set(merged.map((key) => key.id))
  for (const key of extra) {
    if (!key || typeof key.id !== 'string' || typeof key.publicKey !== 'string') continue
    if (seen.has(key.id)) continue
    seen.add(key.id)
    merged.push({ id: key.id, label: String(key.label || key.id), publicKey: key.publicKey })
  }
  // 设置页需要展示指纹并区分「官方内置 / 本地信任」；公钥本身可以公开，私钥不在返回值里。
  return merged.map((key) => ({
    ...key,
    fingerprint: keyFingerprint(key.publicKey),
    builtin: OFFICIAL_TRUST_KEYS.some((item) => item.id === key.id),
  }))
}

export async function addTrustKey(userDataDir, input) {
  const id = String(input?.id || '').trim()
  const publicKey = String(input?.publicKey || '').trim()
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new CapabilityError('公钥 id 只能用小写字母、数字与连字符')
  spkiKeyOf(publicKey) // 先验证格式，坏公钥不进信任根
  if (OFFICIAL_TRUST_KEYS.some((key) => key.id === id)) throw new CapabilityError('这个 id 属于内置公钥，请换一个')
  await mkdir(capabilitiesRoot(userDataDir), { recursive: true })
  const current = await readJsonFile(capabilityTrustPath(userDataDir), { keys: [] })
  const keys = (Array.isArray(current?.keys) ? current.keys : []).filter((key) => key?.id !== id)
  keys.push({ id, label: String(input?.label || id), publicKey })
  await writeFile(
    capabilityTrustPath(userDataDir),
    `${JSON.stringify({ keys }, null, 2)}\n`,
    'utf8',
  )
  return trustKeysOf(userDataDir)
}

export async function removeTrustKey(userDataDir, id) {
  const current = await readJsonFile(capabilityTrustPath(userDataDir), { keys: [] })
  const keys = (Array.isArray(current?.keys) ? current.keys : []).filter((key) => key?.id !== id)
  await mkdir(capabilitiesRoot(userDataDir), { recursive: true })
  await writeFile(capabilityTrustPath(userDataDir), `${JSON.stringify({ keys }, null, 2)}\n`, 'utf8')
  return trustKeysOf(userDataDir)
}

/** 规范化待签字节：按路径字典序 `path\0sha256\n` 拼接，末尾不带换行 */
export function canonicalChecksums(files) {
  const paths = Object.keys(files).sort()
  return Buffer.from(paths.map((rel) => `${rel}\0${String(files[rel]).toLowerCase()}\n`).join(''), 'utf8')
}

async function sha256OfFile(target) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(target), hash)
  return hash.digest('hex')
}

function safeRelative(name) {
  const rel = String(name || '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '')
  if (!rel) return ''
  const parts = rel.split('/')
  if (parts.some((part) => part === '..' || part === '')) throw new CapabilityError(`包里有非法路径：${name}`)
  return rel
}

/** 解 `.tar.gz` 到目标目录；只落普通文件与目录，其余（链接/设备）忽略 */
function extractTarGz(archive, destDir) {
  return new Promise((resolve, reject) => {
    const extract = tar.extract()
    let entries = 0
    let written = 0
    let failed = false
    const fail = (error) => {
      if (failed) return
      failed = true
      reject(error)
    }
    extract.on('entry', (header, stream, next) => {
      entries += 1
      if (entries > MAX_ENTRIES) {
        stream.resume()
        stream.on('end', next)
        fail(new CapabilityError(`包内文件数超过上限（${MAX_ENTRIES}）`))
        return
      }
      let rel = ''
      try {
        rel = safeRelative(header.name)
      } catch (error) {
        stream.resume()
        stream.on('end', next)
        fail(error)
        return
      }
      if (!rel) {
        stream.resume()
        stream.on('end', next)
        return
      }
      const target = path.join(destDir, rel)
      if (header.type === 'directory') {
        mkdirSync(target, { recursive: true })
        stream.resume()
        stream.on('end', next)
        return
      }
      if (header.type !== 'file') {
        // 符号链接会绕开后续「逐文件校验」，直接不落
        stream.resume()
        stream.on('end', next)
        return
      }
      const size = Number(header.size || 0)
      written += size
      if (written > MAX_EXTRACTED_BYTES) {
        stream.resume()
        stream.on('end', next)
        fail(new CapabilityError('解压后体积超过上限（512MB）'))
        return
      }
      mkdirSync(path.dirname(target), { recursive: true })
      const sink = createWriteStream(target)
      sink.on('error', fail)
      sink.on('finish', next)
      stream.on('error', fail)
      stream.pipe(sink)
    })
    extract.on('finish', () => resolve({ entries }))
    extract.on('error', fail)
    pipeline(createReadStream(archive), createGunzip(), extract).catch(fail)
  })
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new CapabilityError('缺少 capability.json')
  const id = String(manifest.id || '').trim()
  const version = String(manifest.version || '').trim()
  if (!ID_PATTERN.test(id)) throw new CapabilityError('能力包 id 不合法（小写字母、数字、连字符，≤40 字符）')
  if (!VERSION_PATTERN.test(version)) throw new CapabilityError('版本号不合法（应形如 1.2.3）')
  const entry = String(manifest.entry || '').trim()
  if (!entry) throw new CapabilityError('清单没声明入口文件')
  const timeoutMs = Number(manifest.timeoutMs ?? 120000)
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600000) {
    throw new CapabilityError('timeoutMs 超出范围（1–600000）')
  }
  const permissions = manifest.permissions && typeof manifest.permissions === 'object' ? manifest.permissions : {}
  return {
    id,
    name: String(manifest.name || id),
    version,
    publisher: String(manifest.publisher || ''),
    description: String(manifest.description || ''),
    entry,
    args: Array.isArray(manifest.args) ? manifest.args.map((value) => String(value)) : [],
    timeoutMs,
    permissions: {
      fs: Array.isArray(permissions.fs) ? permissions.fs.map((value) => String(value)) : [],
      net: Array.isArray(permissions.net) ? permissions.net.map((value) => String(value)) : [],
      allowChildren: Boolean(permissions.allowChildren),
    },
  }
}

function verifyWithKeys(files, signature, keys) {
  const payload = canonicalChecksums(files)
  for (const key of keys) {
    try {
      if (verifySignature(null, payload, spkiKeyOf(key.publicKey), signature)) return key
    } catch {
      // 单个公钥格式异常不影响其他公钥
    }
  }
  return null
}

function verifyWithPublisher(files, signature, publisher) {
  try {
    return verifySignature(null, canonicalChecksums(files), spkiKeyOf(publisher.publicKey), signature)
  } catch {
    return false
  }
}

/**
 * 解包 + 校验，返回 { manifest, keyId, dir }。
 * 调用方负责在 finally 里删掉 dir（staging）。
 */
export async function unpackAndVerify(userDataDir, archivePath, options = {}) {
  const root = capabilitiesRoot(userDataDir)
  await mkdir(root, { recursive: true })
  const staging = path.join(root, `.staging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })

  try {
    await extractTarGz(archivePath, staging)

    const manifestRaw = await readJsonFile(path.join(staging, CAPABILITY_MANIFEST), null)
    const manifest = validateManifest(manifestRaw)

    const checksumsRaw = await readJsonFile(path.join(staging, CAPABILITY_CHECKSUMS), null)
    const files = checksumsRaw?.files
    if (!files || typeof files !== 'object' || Array.isArray(files) || !Object.keys(files).length) {
      throw new CapabilityError('缺少 checksums.json 或其中没有文件清单')
    }
    if (!Object.prototype.hasOwnProperty.call(files, CAPABILITY_MANIFEST)) {
      throw new CapabilityError('checksums.json 没有覆盖 capability.json，包不可信')
    }

    let signature
    try {
      signature = await readFile(path.join(staging, CAPABILITY_SIGNATURE))
    } catch {
      throw new CapabilityError('缺少 signature.bin，未签名的包不能安装')
    }
    if (signature.length !== 64) throw new CapabilityError('签名长度不对（应为 64 字节 ed25519）')

    const keys = options.trustKeys || (await trustKeysOf(userDataDir))
    const signer = verifyWithKeys(files, signature, keys)
    const publisherRaw = await readJsonFile(path.join(staging, CAPABILITY_PUBLISHER), null)
    const publisher = validatePublisher(publisherRaw)
    const personalPublisher = !signer && publisher && verifyWithPublisher(files, signature, publisher) ? publisher : null
    if (!signer && !personalPublisher) {
      throw new CapabilityError('签名验不过：这个包不是信任根里的公钥签的', {
        code: 'EAB_FORBIDDEN',
        details: { trustKeyIds: keys.map((key) => key.id) },
      })
    }

    // 逐文件比对：清单里的每个文件都要在，哈希都要对
    const mismatched = []
    const missing = []
    for (const [rawRel, expected] of Object.entries(files)) {
      const rel = safeRelative(rawRel)
      const target = path.join(staging, rel)
      let digest
      try {
        const info = await lstat(target)
        if (!info.isFile()) {
          missing.push(rel)
          continue
        }
        digest = await sha256OfFile(target)
      } catch {
        missing.push(rel)
        continue
      }
      if (digest.toLowerCase() !== String(expected).toLowerCase()) mismatched.push(rel)
    }
    if (missing.length) {
      throw new CapabilityError(`包不完整，缺 ${missing.length} 个文件`, { details: { missing } })
    }
    if (mismatched.length) {
      throw new CapabilityError(`有 ${mismatched.length} 个文件校验不通过`, { details: { mismatched } })
    }

    // 反向检查：目录里不许有清单外的可执行载荷（多出来的文件一律拒绝）
    const declared = new Set(Object.keys(files).map((rel) => safeRelative(rel)))
    declared.add(CAPABILITY_CHECKSUMS)
    declared.add(CAPABILITY_SIGNATURE)
    const extras = []
    const walk = async (dir, prefix) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) await walk(full, rel)
        else if (!declared.has(rel)) extras.push(rel)
      }
    }
    await walk(staging, '')
    if (extras.length) {
      throw new CapabilityError(`包里有 ${extras.length} 个未声明的文件`, { details: { extras } })
    }

    const entryRel = safeRelative(manifest.entry)
    if (!declared.has(entryRel)) throw new CapabilityError('入口文件不在 checksums.json 里')
    const entryStat = await stat(path.join(staging, entryRel)).catch(() => null)
    if (!entryStat || !entryStat.isFile()) throw new CapabilityError('入口文件不存在')

    if (personalPublisher) {
      throw new CapabilityError(
        `这个包由「${personalPublisher.label}」签名，本机还没信任这个开发者`,
        {
          code: 'EAB_UNTRUSTED_PUBLISHER',
          details: {
            publisher: personalPublisher,
            package: { id: manifest.id, name: manifest.name, version: manifest.version },
            trustKeyIds: keys.map((key) => key.id),
          },
        },
      )
    }

    return { manifest, keyId: signer.id, keyLabel: signer.label, dir: staging, fileCount: Object.keys(files).length }
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

async function readIndex(userDataDir) {
  const raw = await readJsonFile(capabilityIndexPath(userDataDir), { capabilities: {} })
  const caps = raw && typeof raw.capabilities === 'object' && raw.capabilities ? raw.capabilities : {}
  return { capabilities: caps }
}

async function writeIndex(userDataDir, index) {
  await mkdir(capabilitiesRoot(userDataDir), { recursive: true })
  await writeFile(
    capabilityIndexPath(userDataDir),
    `${JSON.stringify(index, null, 2)}\n`,
    'utf8',
  )
}

/**
 * 安装：解包校验 → rename 进版本目录 → 切 index 指针。
 * 已存在同版本时按 overwrite 决定覆盖还是报冲突；覆盖走 `.trash-…`。
 */
export async function installCapability(userDataDir, archivePath, options = {}) {
  const root = capabilitiesRoot(userDataDir)
  const unpacked = await unpackAndVerify(userDataDir, archivePath, options)
  const { manifest } = unpacked
  const dest = capabilityDir(userDataDir, manifest.id, manifest.version)
  const trash = path.join(root, `.trash-${manifest.id}-${manifest.version}-${Date.now()}`)

  try {
    const existing = await stat(dest).catch(() => null)
    if (existing && !options.overwrite) {
      throw new CapabilityError(`已装过 ${manifest.id} ${manifest.version}；要覆盖请显式选择覆盖`, {
        code: 'EAB_CONFLICT',
      })
    }
    await mkdir(path.dirname(dest), { recursive: true })
    if (existing) {
      await rename(dest, trash)
    }
    try {
      await rename(unpacked.dir, dest)
    } catch (error) {
      // 新版本落不进去就把旧版本搬回来
      if (existing) await rename(trash, dest).catch(() => {})
      throw error
    }

    const index = await readIndex(userDataDir)
    const previous = index.capabilities[manifest.id]
    const versions = new Set(Array.isArray(previous?.versions) ? previous.versions : [])
    versions.add(manifest.version)
    index.capabilities[manifest.id] = {
      id: manifest.id,
      name: manifest.name,
      publisher: manifest.publisher,
      activeVersion: manifest.version,
      versions: Array.from(versions).sort(),
      installedAt: previous?.installedAt || Date.now(),
      updatedAt: Date.now(),
      signatureKeyId: unpacked.keyId,
      signatureKeyLabel: unpacked.keyLabel,
      manifest,
    }
    await writeIndex(userDataDir, index)
    return { ...index.capabilities[manifest.id], installed: true }
  } finally {
    await rm(unpacked.dir, { recursive: true, force: true }).catch(() => {})
    await rm(trash, { recursive: true, force: true }).catch(() => {})
  }
}

/** 已装列表：以 index 为准，同时校验目录还在（被手工删掉的不冒充可用） */
export async function listCapabilities(userDataDir) {
  const index = await readIndex(userDataDir)
  const out = []
  for (const entry of Object.values(index.capabilities)) {
    if (!entry || typeof entry !== 'object') continue
    const activeVersion = String(entry.activeVersion || '')
    const dir = activeVersion ? capabilityDir(userDataDir, entry.id, activeVersion) : ''
    const present = dir ? Boolean(await stat(dir).catch(() => null)) : false
    out.push({
      id: entry.id,
      name: entry.name || entry.id,
      publisher: entry.publisher || '',
      description: entry.manifest?.description || '',
      activeVersion,
      versions: Array.isArray(entry.versions) ? entry.versions : [],
      installedAt: entry.installedAt || 0,
      updatedAt: entry.updatedAt || 0,
      signatureKeyId: entry.signatureKeyId || '',
      signatureKeyLabel: entry.signatureKeyLabel || '',
      dir,
      present,
      timeoutMs: entry.manifest?.timeoutMs ?? 120000,
      entry: entry.manifest?.entry || '',
      permissions: entry.manifest?.permissions || { fs: [], net: [], allowChildren: false },
    })
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt)
  return out
}

/** 卸载：清指针 + 目录进 trash，下次启动统一清理 */
export async function removeCapability(userDataDir, id) {
  const index = await readIndex(userDataDir)
  const entry = index.capabilities[id]
  if (!entry) throw new CapabilityError(`没有装过 ${id}`)
  const root = capabilitiesRoot(userDataDir)
  const stamp = Date.now()
  for (const version of Array.isArray(entry.versions) ? entry.versions : []) {
    const dir = capabilityDir(userDataDir, id, version)
    if (!(await stat(dir).catch(() => null))) continue
    await rename(dir, path.join(root, `.trash-${id}-${version}-${stamp}`)).catch(() => {})
  }
  delete index.capabilities[id]
  await writeIndex(userDataDir, index)
  // 父目录空了就一并删掉，避免留下 `<id>` 空壳
  await rmdir(path.join(root, id)).catch(() => {})
  return { id, removed: true }
}

/** 启动时清理：`.trash-*` 与超时的 `.staging-*` */
export async function cleanupCapabilityLeftovers(userDataDir, olderThanMs = 7 * 24 * 3600 * 1000) {
  const root = capabilitiesRoot(userDataDir)
  let entries = []
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return { removed: 0 }
  }
  const now = Date.now()
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const isTrash = entry.name.startsWith('.trash-')
    const isStaging = entry.name.startsWith('.staging-')
    if (!isTrash && !isStaging) continue
    const full = path.join(root, entry.name)
    const info = await stat(full).catch(() => null)
    if (!info) continue
    if (now - info.mtimeMs < olderThanMs) continue
    await rm(full, { recursive: true, force: true }).catch(() => {})
    removed += 1
  }
  return { removed }
}
