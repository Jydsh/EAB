import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import ffmpegStatic from 'ffmpeg-static'
import { migrate, openDatabase, type Db } from '@eab/storage'
import { analyzeVideoBuffer, renderVideoReport } from '../src/tool/video-analysis.js'

const dirs: string[] = []
const dbs: Db[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sampleVideo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eab-video-sample-'))
  dirs.push(dir)
  const path = join(dir, 'sample.mp4')
  if (typeof ffmpegStatic !== 'string') throw new Error('ffmpeg-static 没有返回路径')
  execFileSync(
    ffmpegStatic,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=10',
      '-pix_fmt',
      'yuv420p',
      path,
    ],
    { windowsHide: true, timeout: 30_000 },
  )
  return path
}

function makeDb(): Db {
  const db = openDatabase({ path: ':memory:' })
  dbs.push(db)
  migrate(db)
  const now = Date.now()
  db.prepare('INSERT INTO companies (id, name, slug, status, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('c1', '测试公司', 'video-analysis', 'active', now)
  db.prepare(
    `INSERT INTO model_providers (id, company_id, kind, name, base_url, created_at, updated_at)
     VALUES ('p1', 'c1', 'demo', '演示供应商', NULL, ?, ?)`,
  ).run(now, now)
  db.prepare(
    `INSERT INTO models
       (id, company_id, provider_id, name, model_key, tags, capabilities, endpoint_kind, priority, enabled, created_at, updated_at)
     VALUES ('m1', 'c1', 'p1', '演示视觉', 'demo-vision', '["chat"]', '["vision", "multimodal"]', 'chat', 10, 1, ?, ?)`,
  ).run(now, now)
  return db
}

describe('视频理解最小管线', () => {
  it('从合成视频探测时长、抽帧，并在没有音轨时给出降级说明', async () => {
    const path = sampleVideo()
    const decoded = readFileSync(path)
    const db = makeDb()
    const result = await analyzeVideoBuffer(db, ':memory:', 'c1', {
      buffer: decoded,
      fileName: 'sample.mp4',
      mime: 'video/mp4',
    })
    expect(result.durationSec).toBeGreaterThan(1.5)
    expect(result.width).toBe(320)
    expect(result.height).toBe(240)
    expect(result.hasAudio).toBe(false)
    expect(result.frames.length).toBeGreaterThan(0)
    expect(result.notes.join(' ')).toContain('没有音轨')
    expect(result.summary).toContain('sample.mp4')
    const report = renderVideoReport(result)
    expect(report).toContain('## 抽帧时间点')
    expect(report).toContain('第 1 帧')
  }, 60_000)
})
