/**
 * 电脑记忆（D361）：把 Agent 见过的画面按时间落盘，之后可以按时间段回捞。
 *
 * 只负责「存 / 剪 / 查」三件事，不依赖 Electron，方便单测：
 *   - 存：一帧一个 JPEG，落在 <dir>/<YYYYMMDD>/<HHMMSS>_<seq>.jpg；
 *   - 剪：保留期 24 小时、总量上限 2GB，超了先丢最旧；
 *   - 查：按时间段 + 前台窗口标题过滤，返回条目（文件由调用方读成 base64）。
 * 索引是 index.jsonl（一行一条），损坏行跳过不抛错 —— 磁盘目录被用户手动动过也不能把主进程带崩。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_RETENTION_MS = DAY_MS
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024
const INDEX_NAME = 'index.jsonl'

function pad(value, width = 2) {
  return String(value).padStart(width, '0')
}

function dayKey(ts) {
  const date = new Date(ts)
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

function timeKey(ts) {
  const date = new Date(ts)
  return `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

export function createComputerMemory(options = {}) {
  const dir = String(options.dir || '').trim()
  const retentionMs = Number(options.retentionMs) > 0 ? Number(options.retentionMs) : DEFAULT_RETENTION_MS
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_MAX_BYTES
  const log = typeof options.log === 'function' ? options.log : () => {}
  /** 索引里每条：{ id, ts, file, bytes, sessionId, title, pid, width, height, source, print } */
  let entries = []
  let seq = 0
  let brokenLines = 0
  let totalBytes = 0
  let loaded = false
  let loadedMtime = 0
  let loadedSize = 0

  function indexPath() {
    return path.join(dir, INDEX_NAME)
  }

  function reload() {
    entries = []
    brokenLines = 0
    totalBytes = 0
    loaded = true
    if (!dir || !existsSync(dir)) return
    const file = indexPath()
    if (!existsSync(file)) return
    let text = ''
    try {
      const info = statSync(file)
      loadedMtime = info.mtimeMs
      loadedSize = info.size
      text = readFileSync(file, 'utf8')
    } catch {
      loadedMtime = 0
      loadedSize = 0
      return
    }
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const entry = JSON.parse(trimmed)
        if (!entry || typeof entry.file !== 'string' || !Number.isFinite(Number(entry.ts))) {
          brokenLines += 1
          continue
        }
        entries.push(entry)
        totalBytes += Number(entry.bytes) || 0
      } catch {
        brokenLines += 1
      }
    }
    entries.sort((a, b) => a.ts - b.ts)
  }

  /** 索引文件被外部动过（损坏、清空、用户手删）就重载：坏行跳过，查询照样能返回。 */
  function ensureLoaded() {
    if (!loaded) {
      reload()
      return
    }
    if (!dir) return
    try {
      const file = indexPath()
      if (!existsSync(file)) {
        if (entries.length || totalBytes) reload()
        return
      }
      const info = statSync(file)
      if (info.mtimeMs !== loadedMtime || info.size !== loadedSize) reload()
    } catch {
      // 读不到状态就沿用内存里的索引，不影响回捞
    }
  }

  function rewriteIndex() {
    if (!dir) return
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(indexPath(), entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length ? '\n' : ''), { encoding: 'utf8' })
    } catch (error) {
      log('warn', ['[memory] 索引写回失败', String(error?.message || error)])
    }
  }

  function dropEntry(entry) {
    totalBytes -= Number(entry.bytes) || 0
    if (entry.file) {
      try {
        unlinkSync(path.join(dir, entry.file))
      } catch {
        // 文件可能已被用户删掉，索引照样要跟着丢
      }
    }
  }

  /**
   * 保留期 + 总量双闸门。保留期是逐条过的，不只看队头：
   * 索引里时间戳理论上递增，但换过机器时钟、或用户手动挪过目录，都会出现夹在中间的旧帧。
   */
  function prune(now = Date.now()) {
    ensureLoaded()
    let dropped = 0
    const floor = now - retentionMs
    const kept = []
    for (const entry of entries) {
      if (entry.ts < floor) {
        dropEntry(entry)
        dropped += 1
      } else {
        kept.push(entry)
      }
    }
    entries = kept
    while (entries.length > 0 && totalBytes > maxBytes) {
      dropEntry(entries.shift())
      dropped += 1
    }
    if (dropped > 0) {
      rewriteIndex()
      log('info', ['[memory] 淘汰', String(dropped) + ' 帧', '剩 ' + String(entries.length) + ' 帧 / ' + String(Math.round(totalBytes / 1024)) + 'KB'])
    }
    return dropped
  }

  /**
   * 写一帧。buffer 已经是 JPEG 字节，模块不碰图像库。
   * 同一会话、同一指纹、间隔小于 minGapMs 的重复帧直接跳过 —— 静态屏幕不该把磁盘写满。
   */
  function record(input = {}) {
    if (!dir) return { ok: false, reason: 'no-dir' }
    ensureLoaded()
    const ts = Number(input.ts) || Date.now()
    const buffer = input.buffer
    if (!buffer || !buffer.length) return { ok: false, reason: 'empty' }
    const minGapMs = Number(input.minGapMs) || 0
    if (minGapMs > 0 && input.print) {
      const last = entries[entries.length - 1]
      if (last && last.print === input.print && last.sessionId === input.sessionId && ts - last.ts < minGapMs) {
        return { ok: true, skipped: true, entry: last }
      }
    }
    const sub = dayKey(ts)
    const dayDir = path.join(dir, sub)
    try {
      mkdirSync(dayDir, { recursive: true })
    } catch (error) {
      return { ok: false, reason: String(error?.message || error) }
    }
    seq += 1
    const name = `${timeKey(ts)}_${pad(seq, 3)}.jpg`
    const relFile = path.join(sub, name)
    try {
      writeFileSync(path.join(dir, relFile), buffer)
    } catch (error) {
      return { ok: false, reason: String(error?.message || error) }
    }
    const entry = {
      id: `${Math.floor(ts / 1000)}-${seq}`,
      ts,
      file: relFile.split(path.sep).join('/'),
      bytes: buffer.length,
      sessionId: String(input.sessionId || ''),
      title: String(input.windowTitle || '').slice(0, 160),
      pid: Number(input.pid) || 0,
      width: Number(input.width) || 0,
      height: Number(input.height) || 0,
      source: String(input.source || 'capture'),
      print: input.print ? String(input.print).slice(0, 64) : '',
    }
    const prev = entries[entries.length - 1]
    entries.push(entry)
    // 时钟回拨时新帧会插到中间：保持按时间有序，淘汰才真的从最旧开始
    if (prev && prev.ts > entry.ts) entries.sort((a, b) => a.ts - b.ts)
    totalBytes += entry.bytes
    try {
      writeFileSync(indexPath(), JSON.stringify(entry) + '\n', { encoding: 'utf8', flag: 'a' })
    } catch (error) {
      log('warn', ['[memory] 索引追加失败', String(error?.message || error)])
    }
    prune(ts)
    return { ok: true, entry }
  }

  function query(input = {}) {
    ensureLoaded()
    const fromTs = Number(input.fromTs) || 0
    const toTs = Number(input.toTs) || 0
    const limit = Math.max(1, Math.min(12, Number(input.limit) || 4))
    const title = String(input.windowTitle || '').trim().toLowerCase()
    const sessionId = String(input.sessionId || '').trim()
    const list = entries.filter((entry) => {
      if (fromTs && entry.ts < fromTs) return false
      if (toTs && entry.ts > toTs) return false
      if (sessionId && entry.sessionId && entry.sessionId !== sessionId) return false
      if (title && !String(entry.title || '').toLowerCase().includes(title)) return false
      return true
    })
    // 回捞的语义是「刚才那个窗口」，所以从新往旧取
    list.sort((a, b) => b.ts - a.ts)
    return { entries: list.slice(0, limit), matched: list.length, brokenLines }
  }

  function stats() {
    ensureLoaded()
    return {
      ok: true,
      dir,
      count: entries.length,
      bytes: totalBytes,
      oldestTs: entries.length ? entries[0].ts : 0,
      newestTs: entries.length ? entries[entries.length - 1].ts : 0,
      retentionMs,
      maxBytes,
      brokenLines,
    }
  }

  function clear() {
    if (dir && existsSync(dir)) {
      try {
        for (const item of readdirSync(dir)) {
          if (item === INDEX_NAME) continue
          rmSync(path.join(dir, item), { recursive: true, force: true })
        }
        rmSync(indexPath(), { force: true })
      } catch (error) {
        return { ok: false, reason: String(error?.message || error) }
      }
    }
    entries = []
    totalBytes = 0
    brokenLines = 0
    loadedMtime = 0
    loadedSize = 0
    loaded = true
    return { ok: true }
  }

  /** 读一帧的字节；文件被删或读不了就返回空，让调用方降级成「这条记录已失效」。 */
  function readBytes(entry) {
    if (!entry || !entry.file) return null
    const full = path.join(dir, entry.file)
    try {
      if (!statSync(full).isFile()) return null
      return readFileSync(full)
    } catch {
      return null
    }
  }

  function forgetMissed(entry) {
    ensureLoaded()
    const index = entries.findIndex((item) => item.id === entry.id)
    if (index < 0) return false
    dropEntry(entries[index])
    entries.splice(index, 1)
    rewriteIndex()
    return true
  }

  return { record, query, stats, prune, clear, readBytes, forgetMissed, reload, indexPath, dir }
}
