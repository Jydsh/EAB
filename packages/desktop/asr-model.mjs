/**
 * D18 端侧离线语音：模型获取与本地存放
 *
 * 为什么单独一个文件：模型是 74MB 的外部资产，不能进安装包（否则包体 108MB→180MB），
 * 也不该由渲染进程碰。这里只做「下载 → 校验 → 原子落盘 → 查询」四件事，供主进程调用。
 *
 * 三条硬约束：
 * 1) 只认固定 URL + 固定 SHA256，校验不过直接删文件，不做「跳过校验」开关；
 * 2) 落盘走 `.staging-<ts>` 再 rename，任何一步失败都不留半套模型；
 * 3) 解包用系统自带 tar.exe（Windows 10 1803+ 的 bsdtar 支持 bzip2），不引第三方解压库。
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

// 解包只用纯 JS：Windows 自带的 bsdtar 在这台机器上没有 bzip2 后端，
// 依赖系统工具会在客户机上随机失败。
const require = createRequire(import.meta.url)
const unbzip2 = require('unbzip2-stream')
const tar = require('tar-stream')

export const ASR_MODEL_ID = 'paraformer-zh-small'
export const ASR_MODEL_LABEL = '中文离线识别（Paraformer 小模型）'
export const ASR_MODEL_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2'
// 下载完成后由构建期实测填入，运行期只认这个值。
export const ASR_MODEL_SHA256 = 'da92b3db5218c5be53aad53e57d1b6e63e7fc98a0e054fbdd6dbe18e9c6b1450'
export const ASR_MODEL_BYTES = 77920048
const ARCHIVE_NAME = 'paraformer-zh-small.tar.bz2'
const INNER_DIR = 'sherpa-onnx-paraformer-zh-small-2024-03-09'

export function asrModelsRoot(userDataDir) {
  return path.join(userDataDir, 'asr-models')
}

export function asrModelDir(userDataDir) {
  return path.join(asrModelsRoot(userDataDir), ASR_MODEL_ID)
}

async function fileSize(target) {
  try {
    const info = await stat(target)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

/**
 * 模型是否可用：必须有 paraformer 主模型与 tokens。
 * 返回的结构直接给设置页与自检用。
 */
export async function asrModelStatus(userDataDir) {
  const dir = asrModelDir(userDataDir)
  let files = []
  try {
    files = await readdir(dir)
  } catch {
    files = []
  }
  const hasModel = files.some((name) => /\.onnx$/i.test(name))
  const hasTokens = files.includes('tokens.txt')
  let sizeBytes = 0
  if (hasModel) {
    for (const name of files) sizeBytes += await fileSize(path.join(dir, name))
  }
  const file = files.find((name) => /\.onnx$/i.test(name)) || ''
  return {
    id: ASR_MODEL_ID,
    label: ASR_MODEL_LABEL,
    present: Boolean(hasModel && hasTokens),
    dir,
    model: file ? path.join(dir, file) : '',
    tokens: hasTokens ? path.join(dir, 'tokens.txt') : '',
    sizeBytes,
  }
}

async function sha256OfFile(target) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(target), hash)
  return hash.digest('hex')
}

async function downloadTo(target, onProgress, resumeFrom = 0) {
  await mkdir(path.dirname(target), { recursive: true })
  const headers = resumeFrom > 0 ? { range: `bytes=${resumeFrom}-` } : undefined
  const response = await fetch(ASR_MODEL_URL, { redirect: 'follow', headers })
  if (response.status === 416) {
    // 断点位置等于文件末尾：归档已完整，交给调用方校验
    return resumeFrom
  }
  if (!response.ok || !response.body) {
    throw new Error(`下载失败：服务器返回 ${response.status}`)
  }
  // 服务端不支持 Range 会回 200 全量，这时必须从头写，不能追加
  const appending = resumeFrom > 0 && response.status === 206
  const length = Number(response.headers.get('content-length') || 0)
  const total = appending ? resumeFrom + length : length
  const sink = createWriteStream(target, appending ? { flags: 'a' } : {})
  let received = appending ? resumeFrom : 0
  let lastTick = 0
  const source = Readable.fromWeb(response.body)
  source.on('data', (chunk) => {
    received += chunk.length
    const now = Date.now()
    if (now - lastTick < 200) return
    lastTick = now
    onProgress?.({ received, total, phase: 'download' })
  })
  await pipeline(source, sink)
  onProgress?.({ received, total: total || received, phase: 'download' })
  return received
}

function extractTarBz2(archive, destDir) {
  return new Promise((resolve, reject) => {
    const extract = tar.extract()
    extract.on('entry', (header, stream, next) => {
      const rel = String(header.name || '').replace(/\\/g, '/').replace(/^\/+/, '')
      if (!rel || rel.split('/').includes('..')) {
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
        stream.resume()
        stream.on('end', next)
        return
      }
      mkdirSync(path.dirname(target), { recursive: true })
      const sink = createWriteStream(target)
      sink.on('error', reject)
      sink.on('finish', next)
      stream.pipe(sink)
    })
    extract.on('finish', resolve)
    extract.on('error', reject)
    pipeline(createReadStream(archive), unbzip2(), extract).catch(reject)
  })
}

/**
 * 下载并安装模型。全程可重复调用：已有可用模型直接返回。
 * onProgress 收到 {phase: 'download'|'verify'|'extract', received, total}。
 */
export async function ensureAsrModel(userDataDir, options = {}) {
  const { onProgress, force = false } = options
  const root = asrModelsRoot(userDataDir)
  const target = asrModelDir(userDataDir)
  const current = await asrModelStatus(userDataDir)
  if (current.present && !force) return { ...current, installed: false }

  if (ASR_MODEL_SHA256 === 'PLACEHOLDER') {
    throw new Error('离线语音模型未配置校验值，当前构建不能下载')
  }

  await mkdir(root, { recursive: true })
  const archive = path.join(root, ARCHIVE_NAME)
  let archiveSize = await fileSize(archive)
  if (archiveSize > ASR_MODEL_BYTES) {
    // 超过目标体积说明归档损坏，只能重下
    await rm(archive, { force: true })
    archiveSize = 0
  }
  if (archiveSize !== ASR_MODEL_BYTES) {
    // 上次没下完（断网、退出应用）就从断点续传，74MB 不用每次从头来
    archiveSize = await downloadTo(archive, onProgress, archiveSize)
  }
  const finalSize = await fileSize(archive)
  if (finalSize !== ASR_MODEL_BYTES) {
    throw new Error(`下载不完整：${Math.round(finalSize / 1048576)}MB / ${Math.round(ASR_MODEL_BYTES / 1048576)}MB`)
  }
  archiveSize = finalSize
  return installArchive(userDataDir, archive, { onProgress, deleteArchive: true })
}

/**
 * 导入本地模型包：给下不动 GitHub 的机器用（自己用代理下好，或者同事拷一份）。
 * 校验仍只认官方 SHA256，校验不过直接报错；用户选的这个文件一律不动。
 */
export async function importAsrModel(userDataDir, archivePath, options = {}) {
  const { onProgress } = options
  const file = String(archivePath || '').trim()
  if (!file) throw new Error('没有选择模型包')
  const size = await fileSize(file)
  if (!size) throw new Error('选中的文件是空的或不存在')
  if (ASR_MODEL_SHA256 === 'PLACEHOLDER') {
    throw new Error('离线语音模型未配置校验值，当前构建不能导入')
  }
  return installArchive(userDataDir, file, { onProgress, deleteArchive: false })
}

async function installArchive(userDataDir, archive, options = {}) {
  const { onProgress, deleteArchive = false } = options
  const root = asrModelsRoot(userDataDir)
  const target = asrModelDir(userDataDir)
  await mkdir(root, { recursive: true })
  const archiveSize = await fileSize(archive)

  onProgress?.({ phase: 'verify', received: archiveSize, total: ASR_MODEL_BYTES || archiveSize })
  const digest = await sha256OfFile(archive)
  if (digest.toLowerCase() !== ASR_MODEL_SHA256.toLowerCase()) {
    if (deleteArchive) await rm(archive, { force: true })
    throw new Error('不是官方离线语音模型包（校验不一致）')
  }

  onProgress?.({ phase: 'extract', received: archiveSize, total: archiveSize })
  const staging = path.join(root, `.staging-${Date.now()}`)
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  try {
    await extractTarBz2(archive, staging)
    const inner = path.join(staging, INNER_DIR)
    const innerExists = await stat(inner).then((info) => info.isDirectory()).catch(() => false)
    const source = innerExists ? inner : staging
    await rm(target, { recursive: true, force: true })
    await rename(source, target)
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    if (deleteArchive) await rm(archive, { force: true }).catch(() => {})
  }

  const installed = await asrModelStatus(userDataDir)
  if (!installed.present) throw new Error('模型解包后不完整')
  return { ...installed, installed: true }
}

export async function removeAsrModel(userDataDir) {
  await rm(asrModelDir(userDataDir), { recursive: true, force: true })
  return asrModelStatus(userDataDir)
}
