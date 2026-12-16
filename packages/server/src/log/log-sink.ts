import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, copyFileSync, appendFileSync, chmodSync } from 'node:fs'
import { tmpdir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import { format } from 'node:util'
import type { ServerConfig } from '../config.js'
import { createLogArchiveUploader } from './log-archive.js'

export interface LogSink {
  /** 当前写入文件；尚未打开时为 null。 */
  currentFile(): string | null
  /** 写一行原始 JSON 日志；失败只降级到 stderr，不向调用方抛出。 */
  writeLine(line: string, options?: { mirror?: boolean }): Promise<void>
  flush(): Promise<void>
  /** 进程退出事件里同步落盘，不等待异步队列。 */
  flushSync?(): void
  close(): Promise<void>
}

export interface RotatingLogOptions {
  dir: string
  archiveDir?: string
  baseName?: string
  maxBytes?: number
  retentionDays?: number
  mirrorStdout?: boolean
  /** 终端镜像的最低级别（数值，warn=40）；不填等同于只镜像全部级别 */
  mirrorMinLevel?: number
  now?: () => Date
  /** 每条日志同步 append 到文件，进程被强杀时已写入的行不丢；默认 false。 */
  sync?: boolean
  /** 分片归档后上传到独立日志桶；失败保留本地文件，不影响继续写。 */
  archiveUploader?: (file: string, key: string) => Promise<void>
}

interface SinkState {
  stream: ReturnType<typeof createWriteStream> | null
  file: string | null
  bytes: number
  part: number
  date: string
  total: number
}

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024
const DEFAULT_RETENTION_DAYS = 14

/** pino / console bridge 的结构化级别数值 */
const LOG_LEVEL_NUMBERS: Record<string, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  off: Number.POSITIVE_INFINITY,
}

/**
 * 终端只镜像该级别及以上的日志：默认 warn。
 * 日志文件始终全量，终端静默不影响排障；EAB_LOG_MIRROR_LEVEL=info/debug 可临时放开。
 */
export function resolveMirrorMinLevel(config: { logMirrorLevel?: string }): number {
  const raw = String(config.logMirrorLevel ?? 'warn').trim().toLowerCase()
  return LOG_LEVEL_NUMBERS[raw] ?? LOG_LEVEL_NUMBERS.warn
}

function dayKey(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function fileFor(dir: string, baseName: string, day: string, part: number): string {
  return join(dir, `${baseName}-${day}${part > 0 ? `.${part}` : ''}.jsonl`)
}

function safeMkdir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true })
    return true
  } catch {
    return false
  }
}

function safeMove(from: string, to: string): void {
  try {
    mkdirSync(dirname(to), { recursive: true })
    renameSync(from, to)
  } catch {
    try {
      copyFileSync(from, to)
      unlinkSync(from)
    } catch {
      /* 归档失败不影响继续写新文件 */
    }
  }
}

/**
 * 进程内共享的 JSONL 日志文件：
 * - 按天 + 按大小分片，避免单文件无限增长；
 * - 分片后移入 archive 子目录，便于 Vector/Fluent Bit 只采集 archive；
 * - 按保留天数清理旧分片；
 * - 默认同时镜像到 stdout，保留现有容器/终端排障习惯。
 *
 * 写入串行化，分片时先关闭当前流再改名，避免 Windows 上文件被占用。
 */
export class RotatingFileLogSink implements LogSink {
  readonly dir: string
  readonly archiveDir: string
  readonly baseName: string
  readonly maxBytes: number
  readonly retentionDays: number
  readonly mirrorStdout: boolean
  readonly mirrorMinLevel: number
  readonly sync: boolean
  private readonly now: () => Date
  private readonly archiveUploader?: (file: string, key: string) => Promise<void>
  private state: SinkState
  private queue: Promise<void> = Promise.resolve()
  private pending = new Set<{ text: string }>()
  private closed = false
  private warned = false
  private uploadWarned = false
  private lastCleanupAt = 0

  constructor(options: RotatingLogOptions) {
    this.dir = resolve(options.dir)
    this.archiveDir = resolve(options.archiveDir ?? join(this.dir, 'archive'))
    this.baseName = options.baseName ?? 'eab'
    this.maxBytes = options.maxBytes === undefined ? DEFAULT_MAX_BYTES : options.maxBytes
    this.retentionDays = options.retentionDays === undefined ? DEFAULT_RETENTION_DAYS : options.retentionDays
    this.mirrorStdout = options.mirrorStdout !== false
    this.mirrorMinLevel = options.mirrorMinLevel ?? Number.NEGATIVE_INFINITY
    this.sync = options.sync === true
    this.now = options.now ?? (() => new Date())
    this.archiveUploader = options.archiveUploader
    this.state = {
      stream: null,
      file: null,
      bytes: 0,
      part: 0,
      date: dayKey(this.now()),
      total: 0,
    }
  }

  currentFile(): string | null {
    return this.state.file
  }

  writeLine(line: string, options?: { mirror?: boolean }): Promise<void> {
    const text = line.endsWith('\n') ? line : `${line}\n`
    const mirror = options?.mirror !== false && this.mirrorAllowed(text)
    if (this.sync) {
      this.writeNowSync(text, mirror)
      return Promise.resolve()
    }
    const item = { text }
    this.pending.add(item)
    this.queue = this.queue
      .then(() => this.writeNow(item, mirror))
      .catch((error) => this.fail(error))
      .finally(() => {
        this.pending.delete(item)
      })
    return this.queue
  }

  /** 按行内 level 决定是否上终端；非 JSON 的裸文本（崩溃栈等）默认保留。 */
  private mirrorAllowed(text: string): boolean {
    if (this.mirrorMinLevel === Number.POSITIVE_INFINITY) return false
    if (this.mirrorMinLevel === Number.NEGATIVE_INFINITY) return true
    const matched = /"level":(\d+)/.exec(text)
    if (!matched) return true
    return Number(matched[1]) >= this.mirrorMinLevel
  }

  flush(): Promise<void> {
    return this.queue
  }

  /** 退出事件里只能同步写；把尚未完成的行直接 append 到当前分片。 */
  flushSync(): void {
    if (this.pending.size === 0) return
    const text = [...this.pending].map((item) => item.text).join('')
    this.pending.clear()
    const file = this.state.file ?? fileFor(this.dir, this.baseName, dayKey(this.now()), this.state.part)
    try {
      safeMkdir(dirname(file))
      appendFileSync(file, text)
    } catch {
      /* 退出阶段不再报错，避免覆盖原始退出原因 */
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.queue
    await this.closeStream()
  }

  private writeNowSync(text: string, mirror: boolean): void {
    if (mirror && this.mirrorStdout) {
      try {
        process.stdout.write(text)
      } catch {
        /* stdout 不可写时仍继续写文件 */
      }
    }
    if (this.closed) return
    try {
      const today = dayKey(this.now())
      if (this.state.date !== today) {
        this.state.date = today
        this.state.part = 0
        this.state.bytes = 0
        this.state.file = null
      } else if (
        this.maxBytes > 0 &&
        this.state.bytes > 0 &&
        this.state.bytes + Buffer.byteLength(text, 'utf8') > this.maxBytes
      ) {
        this.rotateSync()
      }
      if (!this.state.file) {
        const file = fileFor(this.dir, this.baseName, this.state.date, this.state.part)
        safeMkdir(dirname(file))
        if (process.platform !== 'win32') chmodSync(file, 0o600)
        this.state.file = file
        this.state.bytes = existsSync(file) ? statSync(file).size : 0
      }
      appendFileSync(this.state.file, text, { mode: 0o600 })
      this.state.bytes += Buffer.byteLength(text, 'utf8')
      this.state.total += 1
    } catch (error) {
      this.fail(error)
    }
  }

  /** 同步轮转：先移动文件，再异步上传；强杀时本地归档已经落盘。 */
  private rotateSync(): void {
    const oldFile = this.state.file
    const day = this.state.date
    const part = this.state.part
    if (oldFile && existsSync(oldFile)) {
      const name = `${this.baseName}-${day}${part > 0 ? `.${part}` : ''}.jsonl`
      const archived = join(this.archiveDir, day, name)
      safeMove(oldFile, archived)
      this.scheduleUpload(archived, `${day}/${name}`)
    }
    this.state.part += 1
    this.state.bytes = 0
    this.state.file = null
  }

  private scheduleUpload(file: string, key: string): void {
    if (!this.archiveUploader || !existsSync(file)) return
    void this.archiveUploader(file, key).catch((error) => {
      if (!this.uploadWarned) {
        this.uploadWarned = true
        this.warn(`日志归档上传失败，保留本地文件：${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  private async writeNow(item: { text: string }, mirror: boolean): Promise<void> {
    const text = item.text
    if (mirror && this.mirrorStdout) {
      try {
        process.stdout.write(text)
      } catch {
        /* stdout 不可写时仍继续写文件 */
      }
    }
    if (this.closed) return
    await this.ensureReady(text.length)
    const stream = this.state.stream
    if (!stream) return
    await new Promise<void>((done) => {
      if (stream.write(text)) {
        done()
        return
      }
      stream.once('drain', done)
      stream.once('error', () => done())
    })
    this.state.bytes += Buffer.byteLength(text, 'utf8')
    this.state.total += 1
  }

  private async ensureReady(incoming: number): Promise<void> {
    const today = dayKey(this.now())
    const needNewDay = this.state.date !== today
    const needRotate =
      this.maxBytes > 0 && this.state.bytes > 0 && this.state.bytes + incoming > this.maxBytes
    if (!needNewDay && !needRotate && this.state.stream) {
      await this.cleanupIfDue()
      return
    }
    if (needNewDay) {
      await this.closeStream()
      this.state.part = 0
      this.state.date = today
    } else if (needRotate) {
      await this.rotate()
    }
    await this.openStream()
    await this.cleanupIfDue()
  }

  private async openStream(): Promise<void> {
    if (this.state.stream) return
    if (!safeMkdir(this.dir)) {
      this.fail(new Error(`日志目录不可创建：${this.dir}`))
      return
    }
    const file = fileFor(this.dir, this.baseName, this.state.date, this.state.part)
    const bytes = existsSync(file) ? statSync(file).size : 0
    const stream = createWriteStream(file, { flags: 'a' })
    // 已存在的旧分片可能由更宽松的 umask 创建；打开时统一收紧到 0600。
    if (process.platform !== 'win32') chmodSync(file, 0o600)
    await new Promise<void>((resolve) => {
      const ready = () => {
        stream.off('open', ready)
        stream.off('error', failed)
        resolve()
      }
      const failed = (error: Error) => {
        stream.off('open', ready)
        stream.off('error', failed)
        this.fail(error)
        resolve()
      }
      stream.once('open', ready)
      stream.once('error', failed)
    })
    stream.on('error', (error) => {
      this.state.stream = null
      this.fail(error)
    })
    this.state.stream = stream
    this.state.file = file
    this.state.bytes = bytes
  }

  private async rotate(): Promise<void> {
    const oldFile = this.state.file
    const day = this.state.date
    const part = this.state.part
    await this.closeStream()
    if (oldFile && existsSync(oldFile)) {
      const name = `${this.baseName}-${day}${part > 0 ? `.${part}` : ''}.jsonl`
      const archived = join(this.archiveDir, day, name)
      safeMove(oldFile, archived)
      if (this.archiveUploader && existsSync(archived)) {
        try {
          await this.archiveUploader(archived, `${day}/${name}`)
        } catch (error) {
          if (!this.uploadWarned) {
            this.uploadWarned = true
            this.warn(`日志归档上传失败，保留本地文件：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    }
    this.state.part += 1
    this.state.bytes = 0
  }

  private async closeStream(): Promise<void> {
    const stream = this.state.stream
    this.state.stream = null
    this.state.file = null
    if (!stream) return
    await new Promise<void>((done) => {
      let settled = false
      let timer: NodeJS.Timeout | null = null
      const finish = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        done()
      }
      stream.end(finish)
      stream.once('error', finish)
      // 流已被外部销毁时 end 不会回调，给出上限兜底。
      timer = setTimeout(finish, 500)
      timer.unref?.()
    })
  }

  private cleanupIfDue(): Promise<void> {
    if (this.retentionDays <= 0) return Promise.resolve()
    const now = Date.now()
    if (now - this.lastCleanupAt < 60 * 60 * 1000) return Promise.resolve()
    this.lastCleanupAt = now
    const cutoff = now - this.retentionDays * 24 * 60 * 60 * 1000
    return this.cleanupDir(this.dir, cutoff).then(() => this.cleanupDir(this.archiveDir, cutoff))
  }

  private async cleanupDir(dir: string, cutoff: number): Promise<void> {
    if (!existsSync(dir)) return
    let entries: string[] = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.startsWith(`${this.baseName}-`) && entry.name.endsWith('.jsonl'))
        .map((entry) => join(dir, entry.name))
    } catch {
      return
    }
    for (const file of entries) {
      if (file === this.state.file) continue
      try {
        if (statSync(file).mtimeMs >= cutoff) continue
        unlinkSync(file)
      } catch {
        /* 单个文件清理失败不影响日志写入 */
      }
    }
  }

  private fail(error: unknown): void {
    if (!this.warned) {
      this.warned = true
      this.warn(`日志文件不可写，已降级为仅 stdout：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private warn(message: string): void {
    try {
      process.stderr.write(`[eab] ${message}\n`)
    } catch {
      /* 忽略 */
    }
  }
}

/** Fastify/pino 需要 Writable；end 只解绑本次写入，不关闭进程共享的 sink。 */
export class LogSinkStream extends Writable {
  constructor(private readonly sink: LogSink) {
    super({ highWaterMark: 1024 * 1024 })
  }

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const line = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    this.sink.writeLine(line).then(
      () => callback(),
      () => callback(),
    )
  }

  override _final(callback: (error?: Error | null) => void): void {
    // 进程可能还有第二个 Fastify 实例共用同一 sink，这里不能 close。
    this.sink
      .flush()
      .then(() => callback())
      .catch(() => callback())
  }
}

const processSinks = new Map<string, RotatingFileLogSink>()
/** 最近一次解析出的进程 sink；供只落盘、不上终端的调用方（如插件 info）使用。 */
let activeSink: RotatingFileLogSink | null = null

/**
 * 只写日志文件、不写 stdout 的结构化记录。
 * 插件自己的 info/debug 走这里：控制台插件的日志环形缓冲和 JSONL 都保留，终端不刷屏。
 */
export function appendLogLine(level: number, levelName: string, msg: string, logger = 'plugin'): void {
  const sink = activeSink
  if (!sink) return
  try {
    const line = JSON.stringify({
      level,
      levelName,
      time: new Date().toISOString(),
      msg,
      instance: resolveInstanceId(),
      role: 'server',
      logger,
      pid: process.pid,
      hostname: hostname(),
    })
    void sink.writeLine(line, { mirror: false })
  } catch {
    /* 结构化补写失败不影响插件本身 */
  }
}

/** 同一进程内（chat + console 两个 Fastify 实例）共用一个轮转 sink。 */
export function getProcessLogSink(config: ServerConfig): RotatingFileLogSink {
  const dir = resolveLogDir(config)
  const archiveDir = config.logArchiveDir?.trim() ? resolve(config.logArchiveDir) : join(dir, 'archive')
  const key = `${dir}|${archiveDir}|${config.logMaxFileBytes ?? DEFAULT_MAX_BYTES}|${config.logRetentionDays ?? DEFAULT_RETENTION_DAYS}|${config.logS3Bucket ?? ''}|${config.logS3Prefix ?? ''}`
  let sink = processSinks.get(key)
  if (!sink) {
    sink = new RotatingFileLogSink({
      dir,
      archiveDir,
      maxBytes: config.logMaxFileBytes,
      retentionDays: config.logRetentionDays,
      mirrorStdout: config.logMirrorStdout !== false,
      mirrorMinLevel: resolveMirrorMinLevel(config),
      sync: config.logSync !== false,
      archiveUploader: createLogArchiveUploader(config),
    })
    processSinks.set(key, sink)
    activeSink = sink
    // SIGINT/SIGTERM 由 main.shutdown 异步 flush；这里兜底进程 exit（含异常退出）。
    process.once('exit', () => sink?.flushSync())
  }
  return sink
}

export function processLogStream(config: ServerConfig): LogSinkStream {
  return new LogSinkStream(getProcessLogSink(config))
}

export function resolveLogDir(config: ServerConfig): string {
  if (config.logDir?.trim()) return resolve(config.logDir)
  const dbPath = config.dbPath ?? ''
  const isMemory =
    !dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:') || dbPath.includes('mode=memory')
  const base = config.dataDir ?? (isMemory ? join(tmpdir(), 'eab-logs', String(process.pid)) : dirname(dbPath))
  return join(resolve(base), 'logs')
}

export function closeProcessLogSinks(): Promise<void> {
  const sinks = [...processSinks.values()]
  processSinks.clear()
  return Promise.all(sinks.map((sink) => sink.close())).then(() => undefined)
}

export function resolveInstanceId(_config?: ServerConfig): string {
  return process.env.EAB_INSTANCE_ID?.trim() || `${hostname()}:${process.pid}`
}

const CONSOLE_LEVELS: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50 }
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
let consoleBridge: { original: Record<string, (...args: unknown[]) => void> } | null = null

/**
 * 启动期很多代码直接用 console.*，这些日志原本只进 stdout。
 * 这里在写 stdout 之后再补一行结构化 JSONL，pino/Fastify 日志仍然走自己的 stream。
 * 只安装一次；重复调用不会叠加包装。
 */
export function installConsoleLogBridge(config: ServerConfig, role = 'server'): void {
  if (config.logConsoleBridge === false || consoleBridge) return
  const sink = getProcessLogSink(config)
  const instance = resolveInstanceId(config)
  // 与文件镜像同一门槛：终端只留 warn/error，info/debug 仍完整进 JSONL。
  const stdoutMin = resolveMirrorMinLevel(config)
  const original: Record<string, (...args: unknown[]) => void> = {}
  for (const method of CONSOLE_METHODS) {
    const current = console[method].bind(console) as (...args: unknown[]) => void
    original[method] = current
    const levelName = method === 'log' ? 'info' : method
    const level = CONSOLE_LEVELS[levelName] ?? 30
    console[method] = (...args: unknown[]) => {
      if (level >= stdoutMin) current(...args)
      try {
        const msg = format(...args)
        const time = new Date().toISOString()
        const line = JSON.stringify({
          level,
          levelName,
          time,
          msg,
          instance,
          role,
          logger: 'console',
          pid: process.pid,
          hostname: hostname(),
        })
        void sink.writeLine(line, { mirror: false })
      } catch {
        /* 结构化补写失败不改变 console 行为 */
      }
    }
  }
  consoleBridge = { original }
}

/** 测试或进程内重载时恢复原始 console。 */
export function uninstallConsoleLogBridge(): void {
  if (!consoleBridge) return
  for (const method of CONSOLE_METHODS) {
    const restore = consoleBridge.original[method]
    if (restore) console[method] = restore as typeof console.log
  }
  consoleBridge = null
}
