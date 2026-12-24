/**
 * 语音双工（§284）：一条 WebSocket 同时承载「边听边说」。
 *
 * 为什么要有这条通道：
 * 之前通话是「自动轮次」—— 用户说完、停了，才开始转写、发消息、等回答、合成、朗读，
 * 一轮只走一个方向。豆包那种电话是两个方向叠在一起：它在说话时麦克风也开着，
 * 用户一开口它就立刻闭嘴改听。HTTP 一问一答做不到，所以这里开一条长连接。
 *
 * 上行（浏览器 → 服务端）
 *   - 二进制帧：PCM，s16le / 16 kHz / 单声道，任意长度
 *   - 文本帧：{"t":"listen","on":true|false} / {"t":"say","id":"s1","text":"..."} / {"t":"abort","id":"s1"}
 *
 * 下行（服务端 → 浏览器）
 *   - {"t":"ready", asr, tts, sampleRate}            握手完成，带两边模型名
 *   - {"t":"vad", speaking}                          开口/收口
 *   - {"t":"barge"}                                  你在说话，我已经把声音停了（可插话）
 *   - {"t":"asr.partial", text, seq}                 这句到目前为止听到的（整句替换，不是追加）
 *   - {"t":"asr.final", text, seq}                   这句定稿，可以发出去
 *   - {"t":"tts.start", id, sampleRate} / 二进制 PCM / {"t":"tts.end", id, aborted}
 *   - {"t":"error", message}
 *
 * 关于「流式 ASR」的能力边界：模型接入里的 asr 端点是一次性 multipart（OpenAI /audio/transcriptions），
 * 没有 partial 通道。所以这里是服务端做准流式：说话期间每 ~1.1s 拿「这一段到现在」的音频跑一次转写，
 * 结果当作 partial 整句下发；静音 720ms 定稿。首字延迟由分段长度决定，不是逐字上屏。
 */
import type { FastifyInstance } from 'fastify'
import type { WebSocket } from 'ws'
import { EC, EabError, SC, scopeAllows } from '@eab/domain'
import type { ServerDeps } from '../deps.js'
import { resolveActor, type RequestActor } from '../auth/session.js'
import { callSpeechStream, callTranscription } from '../llm.js'
import { resolveModelForPurpose } from '../model/model-registry.js'
import { resolveVoiceProfile } from '../voice/voice-profile.js'
import { ensureVoiceAnchor } from '../voice/voice-anchor.js'
import { relationalStoreFor } from '../backends/relational-store.js'
import { speakableReply } from '../voice/voice-text.js'

/** 上行采样率；前端把 48k 盒式平均到 16k 再发，省一半带宽也够识别 */
const IN_RATE = 16_000
/** 开口 / 收口阈值（RMS，s16 归一化到 -1..1）。手机外放时底噪比耳机高，两档分开 */
const VAD_ON = 0.014
const VAD_OFF = 0.009
/** 说完多久算一句 */
const SILENCE_MS = 600
/** 一句最长：再长就强制定稿，免得一直说下去没有反馈 */
const MAX_SEG_MS = 15_000
/** 太短的段不送转写（咳一声、碰一下麦克风） */
const MIN_SEG_MS = 320
/** partial 间隔：越短越像实时，但每跑一次都是一次 ASR 调用 */
const PARTIAL_MS = 650
/** partial 只重跑最近这么长的音频：长句时转写耗时不会随句子变长而变慢 */
const PARTIAL_WINDOW_MS = 6_000
/**
 * §291 视频帧上限。通话里推的是"抓一张 jpeg"，不是视频流：
 * 720 长的 jpeg 正常 60~200KB，留到 1.2MB 足够容下噪声大的画面。
 */
const MAX_VIDEO_BYTES = 1_200_000

interface ActionableFrame {
  t?: string
  on?: boolean
  id?: string
  text?: string
  /** §291 视频帧：jpeg 的 base64，跟着一条文本帧上来 */
  mime?: string
  data?: string
}

interface TtsJob {
  id: string
  cancelled: boolean
}

function rmsOf(pcm: Buffer): number {
  const n = Math.floor(pcm.byteLength / 2)
  if (!n) return 0
  let sum = 0
  // 抽样就够判断音量：整块平方和在 8k 样本上有明显开销，而 VAD 只要量级
  const step = n > 512 ? 4 : 1
  let picked = 0
  for (let i = 0; i < n; i += step) {
    const v = pcm.readInt16LE(i * 2) / 32768
    sum += v * v
    picked += 1
  }
  return Math.sqrt(sum / Math.max(1, picked))
}

/** 裸 PCM → WAV，交给转写端点（它要一个能自己认格式的文件） */
function pcmToWav(pcm: Buffer, rate = IN_RATE): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.byteLength, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.byteLength, 40)
  return Buffer.concat([header, pcm])
}

export function registerVoiceDuplexRoutes(app: FastifyInstance, deps: ServerDeps): void {
  app.get('/api/voice/duplex', {
    websocket: true,
    /**
     * 浏览器的 WebSocket 加不了自定义头，手机页面又是从本地壳（capacitor://localhost）
     * 连用户那台服务，Cookie 也带不过去。所以允许把会话挂在 `?token=` 上，
     * 进来先补成标准 `Authorization: Bearer`，之后身份判断仍走原来那一条路。
     */
    preValidation: async (req) => {
      if (typeof req.headers.authorization === 'string' && req.headers.authorization) return
      const query = (req.query ?? {}) as Record<string, string | undefined>
      const token = typeof query.token === 'string' ? query.token.trim() : ''
      if (token) req.headers.authorization = `Bearer ${token}`
    },
  }, (socket: WebSocket, req) => {
    let closed = false
    const send = (payload: unknown) => {
      if (closed) return
      try {
        socket.send(JSON.stringify(payload))
      } catch { /* 已经断开：下面 close 会收尾 */ }
    }
    const sendAudio = (chunk: Buffer) => {
      if (closed) return
      try {
        socket.send(chunk, { binary: true })
      } catch { /* ignore */ }
    }

    // 握手阶段就把身份与模型敲定：连上来才发现没权限，比连上再一句句报错好定位
    let actor: RequestActor | null = null
    try {
      const resolved = resolveActor(deps.db, deps.config, req, deps.companyId)
      if (!scopeAllows(resolved.subject.scopes, SC.CHAT_USE)) {
        throw new EabError(EC.SCOPE_DENIED, '当前身份没有对话权限（chat:use）')
      }
      actor = resolved
    } catch (err) {
      send({ t: 'error', message: err instanceof EabError ? err.message : '没有权限使用语音通话' })
      closed = true
      try { socket.close(4401, 'unauthorized') } catch { /* ignore */ }
      return
    }
    if (!actor) return

    const companyId = actor.subject.companyId
    const personId = actor.person.id
    const asrModel = resolveModelForPurpose(deps.db, companyId, 'asr.default')
    const ttsModel = resolveModelForPurpose(deps.db, companyId, 'tts.default')
    if (!asrModel || !ttsModel) {
      send({
        t: 'error',
        message: !asrModel ? '还没有配置语音转写模型' : '还没有配置语音合成模型',
      })
      closed = true
      try { socket.close(4400, 'no-voice-model') } catch { /* ignore */ }
      return
    }
    send({
      t: 'ready',
      asr: { id: asrModel.id, name: asrModel.name },
      tts: { id: ttsModel.id, name: ttsModel.name },
      sampleRate: IN_RATE,
      // §291 这条通道收不收画面：前端靠它决定要不要摆摄像头那颗
      video: true,
    })

    // ── 说话状态 ──
    let listening = true
    let speaking = false
    let silentMs = 0
    let seg: Buffer[] = []
    let segBytes = 0
    let lastPartialMs = 0
    let partialPending = 0
    let partialSeq = 0
    let finalSeq = 0
    /** 段的版本号：定稿一次就加一。慢一步回来的 partial 靠它认出自己已经过期 */
    let segId = 0
    /** 转写串行：同一时刻只跑一个，后到的排队。否则用户一句长话会把端点打满 */
    let asrChain: Promise<void> = Promise.resolve()
    let ttsJob: TtsJob | null = null
    /** 音色与朗读锚点只算一次：首次可能要真合成一段参考音频，几秒 */
    let voiceProfile: { voice?: string; instructions?: string; seed?: number } | null = null
    let voiceAnchor: Awaited<ReturnType<typeof ensureVoiceAnchor>> | null = null
    /**
     * §291 这条连接上最近一帧画面。只留一帧：通话是"此刻你举给我看的东西"，
     * 攒多了没有意义，也不该把用户画面留在进程里。
     */
    let lastVideo: { at: number; bytes: number } | null = null
    let videoSeq = 0

    const segMs = () => Math.round((segBytes / 2 / IN_RATE) * 1000)
    const clearSeg = () => {
      seg = []
      segBytes = 0
      lastPartialMs = 0
    }
    const segPcm = () => Buffer.concat(seg, segBytes)

    /** 半句只送最近这段音频；切点落在最安静的一帧上，别把字切两半 */
    const tailWindow = (pcm: Buffer, ms: number): Buffer => {
      const bytes = Math.round((IN_RATE * ms) / 1000) * 2
      if (pcm.byteLength <= bytes) return pcm
      const frame = Math.round(IN_RATE / 50) * 2 // 20ms
      const limit = Math.round((IN_RATE * 400) / 1000) * 2 // 起点前后 400ms 内找
      const want = pcm.byteLength - bytes
      const from = Math.max(0, want - limit)
      const to = Math.min(pcm.byteLength - frame, want + limit)
      let best = want
      let bestRms = Number.POSITIVE_INFINITY
      for (let at = from; at <= to; at += frame) {
        const r = rmsOf(pcm.subarray(at, at + frame))
        if (r < bestRms) { bestRms = r; best = at }
      }
      return pcm.subarray(best)
    }

    const transcribe = async (pcm: Buffer): Promise<string> => {
      const result = await callTranscription(deps.db, deps.config.dbPath, companyId, asrModel.id, {
        buffer: pcmToWav(pcm),
        mime: 'audio/wav',
        fileName: 'duplex.wav',
      })
      return String(result.text || '').trim()
    }

    const runFinal = () => {
      const pcm = segPcm()
      clearSeg()
      segId += 1
      if (pcm.byteLength / 2 < (IN_RATE * MIN_SEG_MS) / 1000) return
      asrChain = asrChain.then(async () => {
        try {
          const text = await transcribe(pcm)
          if (!text) return
          finalSeq += 1
          partialSeq = 0
          send({ t: 'asr.final', text, seq: finalSeq })
        } catch (err) {
          send({ t: 'error', message: err instanceof Error ? err.message : '转写失败' })
        }
      })
    }

    const runPartial = () => {
      const whole = segPcm()
      if (whole.byteLength / 2 < (IN_RATE * MIN_SEG_MS) / 1000) { partialPending = 0; return }
      // 长句只跑尾窗：转写耗时跟句子长度脱钩，半句节奏也就稳了
      const pcm = tailWindow(whole, PARTIAL_WINDOW_MS)
      const stamp = segId
      asrChain = asrChain.then(async () => {
        // 慢一步回来的半句，如果这一段已经定稿（人已经说完了），就别再顶上去了
        if (stamp !== segId) return
        try {
          const text = await transcribe(pcm)
          if (!text || stamp !== segId) return
          partialSeq += 1
          send({ t: 'asr.partial', text, seq: partialSeq })
        } catch { /* 半句失败不打扰用户，等 final 再说 */ } finally {
          partialPending = 0
        }
      })
    }

    /** 用户开口：立刻闭麦（停朗读 + 取消正在合成的那一句）。这就是「能插话」 */
    const bargeIn = () => {
      if (!ttsJob) return
      ttsJob.cancelled = true
      ttsJob = null
      send({ t: 'barge' })
    }

    const speak = async (id: string, text: string) => {
      const body = speakableReply(text, 4_000)
      if (!body) return
      // 上一句还在合成：直接作废，别两句叠在一起
      if (ttsJob) ttsJob.cancelled = true
      const job: TtsJob = { id, cancelled: false }
      ttsJob = job
      try {
        if (!voiceProfile || !voiceAnchor) {
          const profile = await resolveVoiceProfile(relationalStoreFor(deps.db), companyId, personId)
          voiceProfile = { voice: profile.voice, instructions: profile.instructions, seed: profile.seed }
          voiceAnchor = await ensureVoiceAnchor(deps.db, deps.config.dbPath, companyId, personId, ttsModel.id, profile)
        }
        const stream = await callSpeechStream(deps.db, deps.config.dbPath, companyId, ttsModel.id, body, {
          voice: voiceProfile.voice,
          instructions: voiceProfile.instructions,
          seed: voiceProfile.seed,
          anchor: voiceAnchor,
        })
        if (job.cancelled) {
          try { await stream.body.cancel() } catch { /* ignore */ }
          return
        }
        send({ t: 'tts.start', id, sampleRate: stream.sampleRate, mime: stream.mime })
        const reader = stream.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (job.cancelled) {
            try { await reader.cancel() } catch { /* ignore */ }
            break
          }
          if (value && value.byteLength) sendAudio(Buffer.from(value))
        }
        send({ t: 'tts.end', id, aborted: job.cancelled })
      } catch (err) {
        if (!job.cancelled) send({ t: 'error', message: err instanceof Error ? err.message : '合成失败' })
      } finally {
        if (ttsJob === job) ttsJob = null
      }
    }

    const onAudio = (chunk: Buffer) => {
      if (!listening || closed) return
      const rms = rmsOf(chunk)
      const wasSpeaking = speaking
      if (!speaking && rms >= VAD_ON) {
        speaking = true
        silentMs = 0
        bargeIn()
        send({ t: 'vad', speaking: true })
      } else if (speaking && rms < VAD_OFF) {
        silentMs += (chunk.byteLength / 2 / IN_RATE) * 1000
        if (silentMs >= SILENCE_MS) {
          speaking = false
          send({ t: 'vad', speaking: false })
          runFinal()
          return
        }
      } else if (speaking) {
        silentMs = 0
      }
      // 只在开口期间攒音频；收口之后那段尾巴已经并进 final 了
      if (speaking || wasSpeaking) {
        seg.push(chunk)
        segBytes += chunk.byteLength
        if (segBytes / 2 / IN_RATE * 1000 >= MAX_SEG_MS) {
          speaking = false
          send({ t: 'vad', speaking: false })
          runFinal()
          return
        }
        // partial 的节奏按「这段已经有多少音频」算，不按墙钟：
        // 手机上行是一帧一帧到的，网络抖动或后台唤醒时会一口气补上来几十帧，
        // 用墙钟判断会让这些补上来的帧永远凑不满间隔，一句长话反而一个半句都看不到。
        if (speaking && partialPending === 0 && segMs() >= MIN_SEG_MS && segMs() - lastPartialMs >= PARTIAL_MS) {
          lastPartialMs = segMs()
          partialPending = 1
          runPartial()
        }
      }
    }

    socket.on('message', (raw: Buffer, isBinary: boolean) => {
      if (closed) return
      // 二进制就是音频；文本是控制帧
      if (isBinary) {
        if (raw.byteLength > 2) onAudio(Buffer.from(raw))
        return
      }
      let frame: ActionableFrame
      try {
        frame = JSON.parse(String(raw)) as ActionableFrame
      } catch {
        return
      }
      if (frame.t === 'listen') {
        listening = frame.on !== false
        if (!listening) {
          speaking = false
          silentMs = 0
          clearSeg()
          segId += 1
          send({ t: 'vad', speaking: false })
        }
        return
      }
      if (frame.t === 'abort') {
        if (ttsJob) ttsJob.cancelled = true
        return
      }
      /* §291 画面走文本帧（base64 jpeg），不混进裸 PCM 二进制里：
         二进制那条路只有音频一种含义，硬塞 tag 会打断所有老客户端的解码。 */
      if (frame.t === 'video') {
        const data = typeof frame.data === 'string' ? frame.data : ''
        if (!data) return
        const buf = Buffer.from(data, 'base64')
        if (!buf.byteLength) return
        if (buf.byteLength > MAX_VIDEO_BYTES) {
          send({ t: 'error', message: '画面超过上限，压小一点再发' })
          return
        }
        // 只接 JPEG：SOI 是 FFD8，其余格式一律当发错，别把乱码存下来
        if (buf[0] !== 0xff || buf[1] !== 0xd8) {
          send({ t: 'error', message: '画面不是 jpeg' })
          return
        }
        videoSeq += 1
        lastVideo = { at: Date.now(), bytes: buf.byteLength }
        send({ t: 'video.ok', seq: videoSeq, bytes: buf.byteLength })
        return
      }
      // 客户端想知道这头到底收到没有（挂断前核对一次，别只在页面上猜）
      if (frame.t === 'video.state') {
        send({
          t: 'video.state',
          has: Boolean(lastVideo),
          seq: videoSeq,
          bytes: lastVideo?.bytes || 0,
          ageMs: lastVideo ? Date.now() - lastVideo.at : 0,
        })
        return
      }
      if (frame.t === 'say' && frame.text) {
        void speak(String(frame.id || `s${Date.now()}`), String(frame.text))
      }
    })

    socket.on('close', () => {
      closed = true
      if (ttsJob) ttsJob.cancelled = true
      clearSeg()
    })
    socket.on('error', () => {
      closed = true
      if (ttsJob) ttsJob.cancelled = true
    })
  })
}