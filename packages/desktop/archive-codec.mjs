/**
 * 纯 Node 的 zip / tar / tar.gz 读写。
 *
 * 之前压缩解压靠 Windows 自带的 `tar.exe`，在中文机器上没问题，但换到英文
 * Windows（代码页 1252）时参数与输出里的中文会被转成 `?`，打包直接失败。
 * 压缩包本身就是文件格式，没有必须借系统工具的理由：这里自己拼 zip 中央目录、
 * 自己读 tar 头，名字按 UTF-8 原样走，跟控制台代码页彻底脱钩。
 */
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { deflateRawSync, gunzipSync, gzipSync, inflateRawSync } from 'node:zlib'

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024

/* ---------------- 公共 ---------------- */

export class ArchiveCodecError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ArchiveCodecError'
  }
}

function failArchive(message) {
  throw new ArchiveCodecError(message)
}

function formatOfPath(target) {
  const lower = String(target ?? '').toLowerCase()
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.tar')) return 'tar'
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz'
  return ''
}

export function archiveFormatOfPath(target) {
  return formatOfPath(target)
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function dosStamp(ms) {
  const d = new Date(Number(ms) || Date.now())
  const year = Math.max(1980, d.getFullYear())
  return {
    time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((Math.floor(d.getSeconds() / 2)) & 31),
    date: (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31),
  }
}

/** 递归收集要打进包里的一层根：目录进来后子项都带 `<名字>/…` 前缀。 */
function collectEntries(source) {
  const entries = []
  const info = statSync(source)
  const rootName = basename(source)
  if (info.isDirectory()) {
    const walk = (dirAbs, relPrefix) => {
      const items = readdirSync(dirAbs, { withFileTypes: true })
      for (const item of items) {
        const full = join(dirAbs, item.name)
        const rel = `${relPrefix}/${item.name}`
        if (item.isDirectory()) {
          entries.push({ name: rel, dir: true, absPath: full, size: 0, mtimeMs: 0 })
          walk(full, rel)
          continue
        }
        if (!item.isFile()) continue
        const st = lstatSync(full)
        entries.push({ name: rel, dir: false, absPath: full, size: st.size, mtimeMs: st.mtimeMs })
      }
    }
    walk(source, rootName)
    // 空目录也得有自己的一条，否则解压回来会少一层。
    if (!entries.length) entries.push({ name: rootName, dir: true, absPath: source, size: 0, mtimeMs: 0 })
    return entries
  }
  entries.push({ name: rootName, dir: false, absPath: source, size: info.size, mtimeMs: info.mtimeMs })
  return entries
}

/* ---------------- zip 写 ---------------- */

function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const cleanName = entry.name.replace(/\\/g, '/').replace(/\/+$/, '')
    const zipName = entry.dir ? `${cleanName}/` : cleanName
    const nameBytes = Buffer.from(zipName, 'utf8')
    const stamp = dosStamp(entry.mtimeMs)
    let payload = Buffer.alloc(0)
    let method = 0
    let crc = 0
    let uncompressed = 0
    if (!entry.dir) {
      const raw = readFileSync(entry.absPath)
      uncompressed = raw.length
      crc = crc32(raw)
      const deflated = deflateRawSync(raw, { level: 9 })
      // 压不小就直接存，别为了"压缩"把包变大。
      if (deflated.length < raw.length) {
        payload = deflated
        method = 8
      } else {
        payload = raw
      }
    }
    const flags = 0x0800 // 名字是 UTF-8
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(stamp.time, 10)
    local.writeUInt16LE(stamp.date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(uncompressed, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(stamp.time, 12)
    central.writeUInt16LE(stamp.date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(uncompressed, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(entry.dir ? 0x10 : 0, 38)
    central.writeUInt32LE(offset, 42)

    locals.push(local, nameBytes, payload)
    centrals.push(central, nameBytes)
    offset += local.length + nameBytes.length + payload.length
  }
  const cdBuffer = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, cdBuffer, eocd])
}

/* ---------------- zip 读 ---------------- */

function readZipEntries(buffer) {
  let eocd = -1
  const limit = Math.max(0, buffer.length - 22)
  for (let i = limit; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) failArchive('这个 zip 的目录区读不到（文件可能被截断）')
  const count = buffer.readUInt16LE(eocd + 10)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdOffset === 0xffffffff) failArchive('暂不支持 zip64 格式，请用普通 zip 重新打包')
  const out = []
  let at = cdOffset
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) failArchive('zip 目录区损坏，解析失败')
    const flags = buffer.readUInt16LE(at + 8)
    const method = buffer.readUInt16LE(at + 10)
    const crc = buffer.readUInt32LE(at + 16)
    const csize = buffer.readUInt32LE(at + 20)
    const usize = buffer.readUInt32LE(at + 24)
    const nameLen = buffer.readUInt16LE(at + 28)
    const extraLen = buffer.readUInt16LE(at + 30)
    const commentLen = buffer.readUInt16LE(at + 32)
    const localOffset = buffer.readUInt32LE(at + 42)
    const rawName = buffer.subarray(at + 46, at + 46 + nameLen)
    const name = decodeZipName(rawName, flags)
    out.push({ name, method, flags, crc, csize, usize, localOffset })
    at += 46 + nameLen + extraLen + commentLen
    if (flags & 0x0001) failArchive('压缩包有密码，暂不支持带密码的 zip')
  }
  return out
}

function decodeZipName(bytes, flags) {
  if (flags & 0x0800) return bytes.toString('utf8')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // 老 zip 用本机代码页写名字；中文机器上多半是 GBK。
    try {
      return new TextDecoder('gbk').decode(bytes)
    } catch {
      return bytes.toString('latin1')
    }
  }
}

function zipEntryData(buffer, entry) {
  const at = entry.localOffset
  if (buffer.readUInt32LE(at) !== 0x04034b50) failArchive(`zip 条目头损坏：${entry.name}`)
  const nameLen = buffer.readUInt16LE(at + 26)
  const extraLen = buffer.readUInt16LE(at + 28)
  const start = at + 30 + nameLen + extraLen
  const payload = buffer.subarray(start, start + entry.csize)
  if (entry.method === 0) {
    return Buffer.from(payload)
  }
  if (entry.method === 8) {
    const raw = inflateRawSync(payload)
    return raw
  }
  failArchive(`zip 条目用了不支持的压缩方式（method ${entry.method}）：${entry.name}`)
}

/* ---------------- tar 写 ---------------- */

function octal(value, width) {
  const text = Math.max(0, Math.floor(Number(value) || 0)).toString(8)
  return text.padStart(width - 1, '0').slice(-(width - 1)) + ' '
}

function buildTar(entries) {
  const blocks = []
  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, '/')
    const header = Buffer.alloc(512)
    const nameBytes = Buffer.from(name, 'utf8')
    const needsPrefix = nameBytes.length > 100
    if (needsPrefix) {
      // ustar 允许 name(100) + prefix(155)；再长就明确拒绝，不写坏包。
      const split = name.length - 100
      const prefix = Buffer.from(name.slice(0, split), 'utf8')
      const rest = Buffer.from(name.slice(split), 'utf8')
      if (prefix.length > 155 || rest.length > 100) failArchive(`路径太长，无法写进 tar：${name}`)
      prefix.copy(header, 345, 0, prefix.length)
      rest.copy(header, 0, 0, rest.length)
    } else {
      nameBytes.copy(header, 0, 0, nameBytes.length)
    }
    const mode = entry.dir ? '0000755 ' : '0000644 '
    header.write(mode, 100, 8, 'ascii')
    header.write(octal(0, 8), 108, 8, 'ascii')
    header.write(octal(0, 8), 116, 8, 'ascii')
    header.write(octal(entry.size, 12), 124, 12, 'ascii')
    header.write(octal(Math.floor((entry.mtimeMs || Date.now()) / 1000), 12), 136, 12, 'ascii')
    header.write(entry.dir ? '5' : '0', 156, 1, 'ascii')
    header.write('ustar', 257, 5, 'ascii')
    header.write('00', 263, 2, 'ascii')
    header.write('eab', 265, 32, 'ascii')
    header.write('eab', 297, 32, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]
    const chk = sum.toString(8).padStart(6, '0')
    header.write(chk, 148, 6, 'ascii')
    header.write('\0', 154, 1, 'ascii')
    header.write(' ', 155, 1, 'ascii')
    blocks.push(header)
    if (!entry.dir) {
      const raw = readFileSync(entry.absPath)
      blocks.push(raw)
      const pad = (512 - (raw.length % 512)) % 512
      if (pad) blocks.push(Buffer.alloc(pad))
    }
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

/* ---------------- tar 读 ---------------- */

function tarNumber(header, offset, width) {
  const raw = header.subarray(offset, offset + width).toString('ascii').replace(/\0.*$/, '').trim()
  if (!raw) return 0
  return parseInt(raw.replace(/[^0-7]/g, ''), 8) || 0
}

/** pax 扩展头：内容是「长度 key=值\n」一串记录，path 覆盖下一条条目的名字。 */
function parsePaxRecords(data) {
  const records = {}
  let at = 0
  while (at < data.length) {
    const space = data.indexOf(0x20, at)
    if (space < 0) break
    const len = Number(data.subarray(at, space).toString('ascii'))
    if (!Number.isFinite(len) || len <= 0) break
    const body = data.subarray(space + 1, at + len).toString('utf8').replace(/\n$/, '')
    const eq = body.indexOf('=')
    if (eq > 0) records[body.slice(0, eq)] = body.slice(eq + 1)
    at += len
  }
  return records
}

function readTarEntries(buffer) {
  const out = []
  let at = 0
  let longName = ''
  let pending = {}
  while (at + 512 <= buffer.length) {
    const header = buffer.subarray(at, at + 512)
    if (header.every((byte) => byte === 0)) break
    const headerSize = tarNumber(header, 124, 12)
    const type = String.fromCharCode(header[156] || 0x30)
    const namePart = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 345 + 155).toString('utf8').replace(/\0.*$/, '')
    const name = longName || pending.path || (prefix ? `${prefix}/${namePart}` : namePart)
    const dataStart = at + 512
    const size = pending.size !== undefined ? Number(pending.size) : headerSize
    const dataLen = Math.min(size, Math.max(0, buffer.length - dataStart))
    const pad = (512 - (size % 512)) % 512
    if (type === 'L') {
      longName = buffer.subarray(dataStart, dataStart + dataLen).toString('utf8').replace(/\0.*$/, '')
      at = dataStart + size + pad
      continue
    }
    if (type === 'x') {
      pending = parsePaxRecords(buffer.subarray(dataStart, dataStart + dataLen))
      at = dataStart + size + pad
      continue
    }
    if (type === 'g') {
      at = dataStart + size + pad
      continue
    }
    pending = {}
    longName = ''
    const isDir = type === '5' || name.endsWith('/')
    out.push({ name, dir: isDir, size: isDir ? 0 : size, dataStart, dataLen })
    at = dataStart + headerSize + (512 - (headerSize % 512)) % 512
  }
  if (at > buffer.length) failArchive('tar 结构不完整（文件可能被截断）')
  return out
}

/* ---------------- 对外 ---------------- */

/** 打包：把源文件/文件夹写成 zip / tar / tar.gz 的 Buffer。 */
export function buildArchiveBuffer(source, format) {
  const entries = collectEntries(source)
  const normalized = format || formatOfPath(source)
  if (normalized === 'zip') return buildZip(entries)
  if (normalized === 'tar') return buildTar(entries)
  if (normalized === 'tar.gz') return gzipSync(buildTar(entries), { level: 9 })
  failArchive('压缩包扩展名必须是 .zip / .tar / .tar.gz')
}

/** 读压缩包：返回条目清单（名字统一成 `/` 分隔，目录带尾缀）。 */
export function readArchiveEntries(buffer, format) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (data.length > MAX_ARCHIVE_BYTES) failArchive('压缩包过大，暂不支持在线处理（上限 512 MB）')
  if (format === 'zip') {
    return readZipEntries(data).map((entry) => ({
      name: entry.name.replace(/\\/g, '/'),
      dir: entry.name.endsWith('/') || entry.name.endsWith('\\'),
      // 目录条目的 name 不带尾缀时补一个，方便解压侧统一判断。
      size: entry.usize,
    }))
  }
  if (format === 'tar' || format === 'tar.gz') {
    const raw = format === 'tar.gz' ? gunzipSync(data) : data
    return readTarEntries(raw).map((entry) => ({
      name: entry.name.replace(/\\/g, '/'),
      dir: entry.dir,
      size: entry.size,
    }))
  }
  failArchive('解压只支持 .zip / .tar / .tar.gz')
}

/**
 * 解压：逐条写盘。`onFile(entryAbsPath)` 在写每个文件之前调用，用来登记撤回快照。
 * 目录条目先建，文件条目按清单顺序写，写之前再校验一次是否落在目标目录内。
 */
export function extractArchive(buffer, format, destDir, hooks = {}) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  const ensureWithin = (relName) => {
    const clean = relName.replace(/\\/g, '/').replace(/^\/+/, '')
    const target = join(destDir, ...clean.split('/'))
    const relFromDest = relativePath(destDir, target)
    if (relFromDest.startsWith('..') || relFromDest.includes(':')) {
      failArchive(`压缩包条目会写到目标目录外：${relName}`)
    }
    return target
  }
  const written = []
  if (format === 'zip') {
    const entries = readZipEntries(data)
    for (const entry of entries) {
      const name = entry.name.replace(/\\/g, '/')
      const target = ensureWithin(name)
      if (entry.name.endsWith('/') || entry.name.endsWith('\\')) {
        mkdirSync(target, { recursive: true })
        continue
      }
      mkdirSync(dirname(target), { recursive: true })
      hooks.onFile?.(target)
      writeFileSync(target, zipEntryData(data, entry))
      written.push(name)
    }
    return written
  }
  if (format === 'tar' || format === 'tar.gz') {
    const raw = format === 'tar.gz' ? gunzipSync(data) : data
    for (const entry of readTarEntries(raw)) {
      const target = ensureWithin(entry.name)
      if (entry.dir) {
        mkdirSync(target, { recursive: true })
        continue
      }
      mkdirSync(dirname(target), { recursive: true })
      hooks.onFile?.(target)
      writeFileSync(target, raw.subarray(entry.dataStart, entry.dataStart + entry.dataLen))
      written.push(entry.name)
    }
    return written
  }
  failArchive('解压只支持 .zip / .tar / .tar.gz')
}

/** 写压缩包：先写到同目录的 ASCII 临时名，成功后再改名成中文名。 */
export function writeArchiveFile(source, target, format) {
  const buffer = buildArchiveBuffer(source, format)
  const tmp = join(dirname(target), `.eab-archive-${process.pid}-${Date.now().toString(36)}.tmp`)
  writeFileSync(tmp, buffer)
  return { buffer, tmp, size: buffer.length }
}

/** 读压缩包文件（简单校验大小，避免把超大包读进内存）。 */
export function readArchiveFile(path) {
  const info = statSync(path)
  if (!info.isFile()) failArchive('只能解压文件，不能解压文件夹')
  if (info.size > MAX_ARCHIVE_BYTES) failArchive('压缩包过大，暂不支持在线处理（上限 512 MB）')
  let fd = null
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(info.size)
    let read = 0
    while (read < info.size) {
      const chunk = readSync(fd, buffer, read, info.size - read, read)
      if (!chunk) break
      read += chunk
    }
    return buffer.subarray(0, read)
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function relativePath(from, to) {
  return relative(from, to)
}

