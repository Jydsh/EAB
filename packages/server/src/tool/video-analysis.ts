/**
 * 视频理解最小管线（AGT-19 / `video.analyze`）。
 *
 * 不把视频直接塞给模型：先用 ffmpeg 探测时长与音轨，抽取有限关键帧，
 * 音轨走 `asr.default` 转写，关键帧走 `chat.vision` 描述，最后用 `chat.default` 汇总。
 * 首版只做同步分析，限制时长和帧数；长视频队列、逐帧 OCR、视频生成不在本文件范围。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { EC, EabError } from '@eab/domain'
import type { Db } from '@eab/storage'
import { callModel, callTranscription, type ChatMessage, type LlmContentPart } from '../llm.js'
import { resolveModelForPurpose, type ModelCapabilityRecord } from '../model/model-registry.js'

const MAX_VIDEO_BYTES = 50 * 1024 * 1024
const MAX_DURATION_SEC = 600
const MAX_FRAMES = 8
const FRAME_WIDTH = 640
const MAX_TOKENS_VISION = 1800
const MAX_TOKENS_SUMMARY = 1400

export interface VideoAnalysisFrame {
  readonly index: number
  readonly timeSec: number
}

export interface VideoAnalysisResult {
  readonly fileName: string
  readonly mime: string
  readonly sizeBytes: number
  readonly durationSec: number
  readonly width: number | null
  readonly height: number | null
  readonly hasAudio: boolean
  readonly frames: readonly VideoAnalysisFrame[]
  readonly visualDescription: string
  readonly transcript: string
  readonly summary: string
  readonly modelKeys: {
    readonly vision?: string
    readonly asr?: string
    readonly summary?: string
  }
  readonly truncated: boolean
  readonly notes: readonly string[]
}

interface ProbeResult {
  readonly durationSec: number
  readonly width: number | null
  readonly height: number | null
  readonly hasAudio: boolean
}

interface RunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

function ffmpegPath(): string {
  if (typeof ffmpegStatic !== 'string' || !ffmpegStatic || !existsSync(ffmpegStatic)) {
    throw new EabError(EC.INTERNAL, '视频分析组件不可用：缺少 ffmpeg', {
      hint: '确认 packages/server 已安装 ffmpeg-static，或重新执行 pnpm install',
    })
  }
  return ffmpegStatic
}

function runFfmpeg(args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpegPath(),
      args,
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new EabError(EC.INTERNAL, '视频分析组件不可用：ffmpeg 无法执行'))
          return
        }
        const code = error ? Number((error as NodeJS.ErrnoException & { code?: unknown }).code) || 1 : 0
        resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') })
      },
    )
  })
}

function parseDuration(text: string): number | null {
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  if (![hours, minutes, seconds].every(Number.isFinite)) return null
  return hours * 3600 + minutes * 60 + seconds
}

function parseDimensions(text: string): { width: number | null; height: number | null } {
  const lines = text.split(/\r?\n/).filter((line) => /Stream #.*Video:/.test(line))
  for (const line of lines) {
    const match = /(\d{2,5})x(\d{2,5})/.exec(line)
    if (match) return { width: Number(match[1]), height: Number(match[2]) }
  }
  return { width: null, height: null }
}

async function probeVideo(inputPath: string): Promise<ProbeResult> {
  // `ffmpeg -i` 对有效文件仍会以 1 退出；这里只读 stderr 的元数据，不要求退出码为 0。
  const result = await runFfmpeg(['-hide_banner', '-i', inputPath], 20_000)
  const durationSec = parseDuration(result.stderr)
  if (!durationSec || durationSec <= 0) {
    throw new EabError(EC.VALIDATION, '无法识别视频时长，请确认文件是完整的 MP4/MOV/WebM', {
      details: result.stderr.slice(-600),
    })
  }
  if (!/Stream #.*Video:/.test(result.stderr)) {
    throw new EabError(EC.VALIDATION, '文件里没有视频画面，无法做视频理解')
  }
  const { width, height } = parseDimensions(result.stderr)
  return {
    durationSec,
    width,
    height,
    hasAudio: /Stream #.*Audio:/.test(result.stderr),
  }
}

async function extractFrames(inputPath: string, workDir: string, durationSec: number): Promise<string[]> {
  const frameDir = join(workDir, 'frames')
  mkdirSync(frameDir, { recursive: true })
  const interval = Math.max(1, Math.min(30, Math.floor(durationSec / MAX_FRAMES) || 1))
  const output = join(frameDir, 'frame-%03d.jpg')
  const result = await runFfmpeg(
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      inputPath,
      '-vf',
      `fps=1/${interval},scale=${FRAME_WIDTH}:-2`,
      '-frames:v',
      String(MAX_FRAMES),
      '-q:v',
      '3',
      output,
    ],
    90_000,
  )
  if (result.code !== 0) {
    throw new EabError(EC.UPSTREAM, '视频抽帧失败', { details: result.stderr.slice(-600) })
  }
  try {
    return readdirSync(frameDir)
      .filter((name) => name.endsWith('.jpg'))
      .sort()
      .map((name) => join(frameDir, name))
  } catch {
    return []
  }
}

async function extractAudio(inputPath: string, workDir: string, durationSec: number): Promise<Buffer | null> {
  const audioPath = join(workDir, 'audio.wav')
  const result = await runFfmpeg(
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-t',
      String(Math.min(MAX_DURATION_SEC, Math.ceil(durationSec))),
      '-c:a',
      'pcm_s16le',
      audioPath,
    ],
    90_000,
  )
  if (result.code !== 0 || !existsSync(audioPath)) return null
  const buffer = readFileSync(audioPath)
  return buffer.byteLength > 1024 ? buffer : null
}

function modelSupportsVision(model: ModelCapabilityRecord): boolean {
  const capabilities = model.capabilities.map((item) => item.toLowerCase())
  return capabilities.includes('vision') || capabilities.includes('multimodal') || capabilities.includes('video')
}

function visionModel(db: Db, companyId: string): ModelCapabilityRecord | null {
  const routed = resolveModelForPurpose(db, companyId, 'chat.vision')
  if (routed && modelSupportsVision(routed)) return routed
  const fallback = resolveModelForPurpose(db, companyId, 'chat.default')
  return fallback && modelSupportsVision(fallback) ? fallback : null
}

function textOf(value: string | null | undefined): string {
  return String(value ?? '').trim()
}

async function describeFrames(
  db: Db,
  dbPath: string,
  companyId: string,
  model: ModelCapabilityRecord,
  frames: readonly string[],
  durationSec: number,
  userPrompt: string,
): Promise<string> {
  const parts: LlmContentPart[] = [
    {
      type: 'text',
      text:
        `这是从一段 ${durationSec.toFixed(1)} 秒视频里按时间顺序抽取的 ${frames.length} 张关键帧。` +
        '请只根据画面描述：场景、人物/物体、动作、文字和镜头变化；按“第1帧、第2帧……”顺序输出，' +
        '不要补画面里看不到的因果，也不要输出 JSON。' +
        (userPrompt ? `\n用户特别关注：${userPrompt}` : ''),
    },
  ]
  for (const [index, frame] of frames.entries()) {
    parts.push({ type: 'text', text: `第 ${index + 1} 帧：` })
    parts.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${readFileSync(frame).toString('base64')}` } })
  }
  const messages: ChatMessage[] = [
    { role: 'system', content: '你是严谨的视频画面观察员，只描述可见内容，不推测身份、地点和未出现的剧情。' },
    { role: 'user', content: parts },
  ]
  const result = await callModel(db, dbPath, companyId, model.id, messages, MAX_TOKENS_VISION, {
    timeoutMs: 120_000,
    disableThinking: true,
  })
  return textOf(result?.text)
}

async function summarize(
  db: Db,
  dbPath: string,
  companyId: string,
  model: ModelCapabilityRecord | null,
  fileName: string,
  durationSec: number,
  visualDescription: string,
  transcript: string,
  userPrompt: string,
): Promise<string> {
  const fallback = [
    `视频「${fileName}」约 ${durationSec.toFixed(1)} 秒。`,
    visualDescription ? `画面：${visualDescription}` : '',
    transcript ? `音轨：${transcript}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  if (!model) return fallback
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: '你是视频内容分析员。只基于给出的关键帧描述和音轨转写做汇总，不补未出现的事实；先给结论，再给要点。',
    },
    {
      role: 'user',
      content:
        `视频文件：${fileName}\n时长：${durationSec.toFixed(1)} 秒\n` +
        `用户关注：${userPrompt || '整体内容'}\n\n` +
        `【关键帧描述】\n${visualDescription || '（没有可用的画面描述）'}\n\n` +
        `【音轨转写】\n${transcript || '（没有音轨或未配置转写模型）'}`,
    },
  ]
  const result = await callModel(db, dbPath, companyId, model.id, messages, MAX_TOKENS_SUMMARY, {
    timeoutMs: 120_000,
    disableThinking: true,
  })
  return textOf(result?.text) || fallback
}

/**
 * 分析一段视频 buffer。调用方负责把结果落盘/返回；本函数只做计算，临时目录在 finally 清理。
 */
export async function analyzeVideoBuffer(
  db: Db,
  dbPath: string,
  companyId: string,
  input: { buffer: Buffer; fileName: string; mime?: string | null; prompt?: string | null },
): Promise<VideoAnalysisResult> {
  if (!input.buffer.byteLength) throw new EabError(EC.VALIDATION, '视频内容为空')
  if (input.buffer.byteLength > MAX_VIDEO_BYTES) {
    throw new EabError(EC.VALIDATION, `视频超过 ${Math.round(MAX_VIDEO_BYTES / 1024 / 1024)}MB 上限`)
  }
  const fileName = basename(input.fileName || 'video.mp4')
  const mime = String(input.mime || 'video/mp4')
  const prompt = textOf(input.prompt)
  const workDir = mkdtempSync(join(tmpdir(), 'eab-video-'))
  const inputPath = join(workDir, `input-${Date.now()}${videoExtension(fileName, mime)}`)
  const notes: string[] = []
  try {
    writeFileSync(inputPath, input.buffer)
    const probe = await probeVideo(inputPath)
    const truncated = probe.durationSec > MAX_DURATION_SEC
    if (truncated) notes.push(`视频超过 ${MAX_DURATION_SEC} 秒，音轨只分析前 ${MAX_DURATION_SEC} 秒`)

    const frameFiles = await extractFrames(inputPath, workDir, probe.durationSec)
    if (!frameFiles.length) throw new EabError(EC.UPSTREAM, '视频没有抽到可用关键帧')
    const interval = Math.max(1, Math.min(30, Math.floor(probe.durationSec / MAX_FRAMES) || 1))
    const frames = frameFiles.map((_, index) => ({
      index: index + 1,
      timeSec: Math.min(probe.durationSec, index * interval),
    }))

    const vision = visionModel(db, companyId)
    if (!vision) {
      throw new EabError(EC.VALIDATION, '还没有可用的图片 / 多模态模型，无法描述视频画面', {
        hint: '请在控制台模型页把「图片 / 多模态」用途路由到支持 vision 的模型',
      })
    }
    const visualDescription = await describeFrames(
      db,
      dbPath,
      companyId,
      vision,
      frameFiles,
      probe.durationSec,
      prompt,
    )

    let transcript = ''
    let asrKey: string | undefined
    if (probe.hasAudio) {
      const asr = resolveModelForPurpose(db, companyId, 'asr.default')
      if (!asr) {
        notes.push('检测到音轨，但没有配置语音转写模型，已跳过音轨内容')
      } else {
        const audio = await extractAudio(inputPath, workDir, probe.durationSec)
        if (!audio) {
          notes.push('音轨抽取为空，已跳过转写')
        } else {
          const transcribed = await callTranscription(db, dbPath, companyId, asr.id, {
            buffer: audio,
            mime: 'audio/wav',
            fileName: 'audio.wav',
          })
          transcript = textOf(transcribed.text)
          asrKey = transcribed.modelKey
        }
      }
    } else {
      notes.push('视频没有音轨')
    }

    const summaryModel = resolveModelForPurpose(db, companyId, 'chat.default') ?? vision
    const summary = await summarize(
      db,
      dbPath,
      companyId,
      summaryModel,
      fileName,
      probe.durationSec,
      visualDescription,
      transcript,
      prompt,
    )

    return {
      fileName,
      mime,
      sizeBytes: input.buffer.byteLength,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      hasAudio: probe.hasAudio,
      frames,
      visualDescription,
      transcript,
      summary,
      modelKeys: {
        vision: vision.modelKey,
        ...(asrKey ? { asr: asrKey } : {}),
        ...(summaryModel ? { summary: summaryModel.modelKey } : {}),
      },
      truncated,
      notes,
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

function videoExtension(fileName: string, mime: string): string {
  const ext = /\.(mp4|mov|webm|mkv|avi)$/i.exec(fileName)?.[0]
  if (ext) return ext.toLowerCase()
  if (mime === 'video/quicktime') return '.mov'
  if (mime === 'video/webm') return '.webm'
  if (mime === 'video/x-matroska') return '.mkv'
  return '.mp4'
}

/** 把分析结果渲染成可保存、可回看的 Markdown 报告。 */
export function renderVideoReport(result: VideoAnalysisResult): string {
  const sizeMb = (result.sizeBytes / 1024 / 1024).toFixed(1)
  const resolution = result.width && result.height ? `${result.width}×${result.height}` : '未知'
  const frameLines = result.frames.map((frame) => `- 第 ${frame.index} 帧：约 ${frame.timeSec.toFixed(1)} 秒`).join('\n')
  const noteLines = result.notes.length ? `\n## 说明\n\n${result.notes.map((note) => `- ${note}`).join('\n')}\n` : ''
  return [
    `# 视频分析报告：${result.fileName}`,
    '',
    `- 文件大小：${sizeMb} MB`,
    `- 时长：${result.durationSec.toFixed(1)} 秒`,
    `- 分辨率：${resolution}`,
    `- 音轨：${result.hasAudio ? '有' : '无'}`,
    `- 关键帧：${result.frames.length} 张`,
    '',
    '## 汇总',
    '',
    result.summary || '（模型没有返回汇总）',
    '',
    '## 音轨转写',
    '',
    result.transcript || '（没有音轨或未配置转写模型）',
    '',
    '## 画面描述',
    '',
    result.visualDescription || '（模型没有返回画面描述）',
    '',
    '## 抽帧时间点',
    '',
    frameLines || '（没有抽到关键帧）',
    noteLines,
  ].join('\n')
}
