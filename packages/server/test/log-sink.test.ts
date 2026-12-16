import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  LogSinkStream,
  RotatingFileLogSink,
  closeProcessLogSinks,
  getProcessLogSink,
  installConsoleLogBridge,
  uninstallConsoleLogBridge,
} from '../src/log/log-sink.js'
import type { ServerConfig } from '../src/config.js'

const dirs: string[] = []

afterEach(async () => {
  await closeProcessLogSinks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eab-log-sink-'))
  dirs.push(dir)
  return dir
}

describe('RotatingFileLogSink', () => {
  it('按大小分片并把旧分片移入 archive', async () => {
    const root = tempDir()
    const sink = new RotatingFileLogSink({
      dir: join(root, 'logs'),
      archiveDir: join(root, 'archive'),
      maxBytes: 30,
      retentionDays: 0,
      mirrorStdout: false,
      now: () => new Date('2026-12-02T10:00:00+08:00'),
    })
    await sink.writeLine('{"msg":"a"}')
    await sink.writeLine('{"msg":"b"}')
    await sink.writeLine('{"msg":"c"}')
    await sink.close()

    const archived = readFileSync(join(root, 'archive', '2026-12-02', 'eab-2026-12-02.jsonl'), 'utf8')
    expect(archived).toBe('{"msg":"a"}\n{"msg":"b"}\n')
    const current = readFileSync(join(root, 'logs', 'eab-2026-12-02.1.jsonl'), 'utf8')
    expect(current).toBe('{"msg":"c"}\n')
  })

  it('同步模式下 writeLine 返回前已落盘，强杀不丢已写入行', async () => {
    const root = tempDir()
    const sink = new RotatingFileLogSink({
      dir: join(root, 'logs'),
      retentionDays: 0,
      mirrorStdout: false,
      sync: true,
      maxBytes: 20,
      now: () => new Date('2026-12-02T10:00:00+08:00'),
    })
    void sink.writeLine('{"msg":"before-kill"}')
    const current = readFileSync(join(root, 'logs', 'eab-2026-12-02.jsonl'), 'utf8')
    expect(current).toBe('{"msg":"before-kill"}\n')
    await sink.writeLine('{"msg":"second"}')
    const archived = readFileSync(join(root, 'logs', 'archive', '2026-12-02', 'eab-2026-12-02.jsonl'), 'utf8')
    expect(archived).toBe('{"msg":"before-kill"}\n')
    expect(readFileSync(join(root, 'logs', 'eab-2026-12-02.1.jsonl'), 'utf8')).toBe('{"msg":"second"}\n')
    await sink.close()
  })

  it('按保留天数清掉旧分片，保留当前文件', async () => {
    const root = tempDir()
    const logDir = join(root, 'logs')
    mkdirSync(logDir, { recursive: true })
    const oldFile = join(logDir, 'eab-2025-01-01.jsonl')
    writeFileSync(oldFile, '{}\n')
    const old = new Date('2025-01-01T00:00:00Z')
    utimesSync(oldFile, old, old)

    const sink = new RotatingFileLogSink({
      dir: logDir,
      maxBytes: 0,
      retentionDays: 14,
      mirrorStdout: false,
      now: () => new Date('2026-12-02T10:00:00+08:00'),
    })
    await sink.writeLine('{"msg":"keep"}')
    await sink.close()

    expect(readdirSync(logDir)).toContain('eab-2026-12-02.jsonl')
    expect(readdirSync(logDir)).not.toContain('eab-2025-01-01.jsonl')
  })

  it('日志流 end 只解绑当前 Fastify 实例，不关闭进程共享 sink', async () => {
    const root = tempDir()
    const sink = new RotatingFileLogSink({
      dir: join(root, 'logs'),
      retentionDays: 0,
      mirrorStdout: false,
      now: () => new Date('2026-12-02T10:00:00+08:00'),
    })
    const stream = new LogSinkStream(sink)
    stream.write('{"msg":"first"}')
    await new Promise<void>((done) => stream.end(done))
    await sink.writeLine('{"msg":"second"}')
    await sink.close()

    const content = readFileSync(join(root, 'logs', 'eab-2026-12-02.jsonl'), 'utf8')
    expect(content).toContain('first')
    expect(content).toContain('second')
  })

  it('同进程同配置复用同一 sink', async () => {
    const root = tempDir()
    const config = {
      dbPath: join(root, 'eab.db'),
      logDir: join(root, 'logs'),
      logArchiveDir: join(root, 'archive'),
      logMaxFileBytes: 0,
      logRetentionDays: 0,
      logMirrorStdout: false,
    } as unknown as ServerConfig
    const first = getProcessLogSink(config)
    const second = getProcessLogSink(config)
    expect(first).toBe(second)
    await first.writeLine('{"msg":"shared"}')
  })

  it('分片归档后上传到独立日志桶', async () => {
    const root = tempDir()
    const uploaded: Array<{ key: string; content: string }> = []
    const sink = new RotatingFileLogSink({
      dir: join(root, 'logs'),
      archiveDir: join(root, 'archive'),
      maxBytes: 12,
      retentionDays: 0,
      mirrorStdout: false,
      now: () => new Date('2026-12-02T10:00:00+08:00'),
      archiveUploader: async (file, key) => {
        uploaded.push({ key, content: readFileSync(file, 'utf8') })
      },
    })
    await sink.writeLine('{"msg":"a"}')
    await sink.writeLine('{"msg":"b"}')
    await sink.writeLine('{"msg":"c"}')
    await sink.close()
    expect(uploaded[0]?.key).toBe('2026-12-02/eab-2026-12-02.jsonl')
    expect(uploaded[0]?.content).toContain('"a"')
  })

  it('终端只镜像 warning 及以上，info 仍完整落盘', async () => {
    const root = tempDir()
    const sink = new RotatingFileLogSink({
      dir: join(root, 'logs'),
      retentionDays: 0,
      mirrorStdout: true,
      mirrorMinLevel: 40,
      now: () => new Date('2026-12-02T10:00:00+08:00'),
    })
    const chunks: string[] = []
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    try {
      await sink.writeLine('{"level":30,"levelName":"info","msg":"detail-only-file"}')
      await sink.writeLine('{"level":40,"levelName":"warn","msg":"visible-alert"}')
      await sink.flush()
    } finally {
      spy.mockRestore()
    }
    await sink.close()

    const mirrored = chunks.join('')
    expect(mirrored).toContain('visible-alert')
    expect(mirrored).not.toContain('detail-only-file')
    const content = readFileSync(join(root, 'logs', 'eab-2026-12-02.jsonl'), 'utf8')
    expect(content).toContain('detail-only-file')
    expect(content).toContain('visible-alert')
  })

  it('控制台 info 不落终端，但仍补写 JSONL', async () => {
    const root = tempDir()
    const config = {
      dbPath: join(root, 'eab.db'),
      logDir: join(root, 'logs'),
      logArchiveDir: join(root, 'archive'),
      logMaxFileBytes: 0,
      logRetentionDays: 0,
      logMirrorStdout: false,
      logMirrorLevel: 'warn',
      logConsoleBridge: true,
    } as unknown as ServerConfig
    installConsoleLogBridge(config)
    const out: string[] = []
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      out.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    try {
      console.info('quiet-detail')
      console.warn('loud-alert')
      await getProcessLogSink(config).flush()
    } finally {
      outSpy.mockRestore()
      uninstallConsoleLogBridge()
    }

    // 终端侧不再出现 info 明细（vitest 会接管 console，这里只验证 bridge 不主动写 stdout）。
    expect(out.join('')).not.toContain('quiet-detail')
    const file = getProcessLogSink(config).currentFile()
    const content = readFileSync(file!, 'utf8')
    expect(content).toContain('quiet-detail')
    expect(content).toContain('loud-alert')
    expect(content).toContain('"levelName":"info"')
  })

  it('启动期 console 日志补写 JSONL，且不重复镜像 stdout', async () => {
    const root = tempDir()
    const config = {
      dbPath: join(root, 'eab.db'),
      logDir: join(root, 'logs'),
      logArchiveDir: join(root, 'archive'),
      logMaxFileBytes: 0,
      logRetentionDays: 0,
      logMirrorStdout: false,
      logConsoleBridge: true,
    } as unknown as ServerConfig
    installConsoleLogBridge(config)
    try {
      console.warn('bridge-test %s', 'ok')
      const sink = getProcessLogSink(config)
      await sink.flush()
      const file = sink.currentFile()
      expect(file).toBeTruthy()
      const content = readFileSync(file!, 'utf8')
      const line = JSON.parse(content.trim().split('\n').at(-1)!) as Record<string, unknown>
      expect(line.msg).toBe('bridge-test ok')
      expect(line.levelName).toBe('warn')
      expect(line.logger).toBe('console')
      expect(String(line.instance)).toContain(':')
    } finally {
      uninstallConsoleLogBridge()
    }
  })
})
