/**
 * 桌面端「连续语音对话」状态机。
 *
 * 蓝本是服务端网页版（`packages/server/public/chat.js`）的 `state.voiceConversation` 那套：
 * 进入对话 → 自动聆听 → VAD 停顿自动断句 → 转写后自动发送 → 回答按句播报 →
 * 播报中开口即打断 → 回到聆听，循环往复，直到用户退出。
 *
 * 与网页版的差异只有两处，都是桌面端本来的形态决定的：
 * 1. 转写走桌面端的 client（同一个 `/api/chat/transcribe`），播报走桌面端已有的
 *    「服务端语音 / 系统朗读」两档，不另建 AudioWorklet 的 PCM 播放器；
 * 2. 说话与逐句切片仍按网页端口径（句末标点切句、600 字硬切），保证「边生成边播报」。
 *
 * 引擎本身不碰 React，也不碰 EAB 的收发逻辑：所有外部动作都从 deps 注入，
 * 这样它可以在真机上单独用探针驱动（devtools 里 `window.__eabVoiceConv`）。
 */

export type VoiceConvPhase = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'paused' | 'error'

export interface VoiceConvSnapshot {
  active: boolean
  phase: VoiceConvPhase
  title: string
  detail: string
}

export interface VoiceConvDeps {
  /** 服务端转写：入参是 data URL，返回识别文本；识别不出就抛错。 */
  transcribe: (dataUrl: string) => Promise<string>
  /** 播报一句话；resolve 表示这一句播完，reject（AbortError）表示被打断。 */
  speakSegment: (text: string) => Promise<void>
  /**
   * 预合成下一句（可选）：当前这句还在播的时候就把下一句送去合成，
   * 播完就能立刻开口，不用再等 1.5–3 秒的单槽合成。调用方负责按文本缓存结果。
   */
  prefetchSegment?: (text: string) => void
  /**
   * D385 播报分段上限（可选）：每次切句时读一次，改设置不用重建引擎。
   * 返回 40 左右就是短句优先，返回 600 就是整句优先。
   */
  segmentChars?: () => number
  /**
   * D386 首句专用上限（可选）：只作用于这一轮回答的第一段，
   * 后面各段仍按 `segmentChars`。用来做「首句短、之后整句」的混合档。
   */
  firstSegmentChars?: () => number
  /** 立刻停播（打断 / 退出时调用）。 */
  stopSpeaking: () => void
  /** 当前是否具备播报能力；没有就只显示文字，不再自动续听。 */
  canSpeak: () => boolean
  /** 自动发送一轮；resolve 表示这一轮结束（回答 done）。 */
  onSubmit: (text: string) => Promise<void>
  onStatus: (snapshot: VoiceConvSnapshot) => void
  /** 音量（0–1），每 90ms 一次；由界面直接写 CSS 变量，不进 React state。 */
  onLevel?: (level: number) => void
}

const TICK_MS = 90
const MAX_TURN_MS = 30_000
const NO_SPEECH_MS = 10_000
/** 开口后至少要说满 800ms 才允许按停顿断句，避免「嗯」一声就发出去。 */
const MIN_SPEECH_MS = 800
/** 停顿阈值：约 1.15 秒静音即断句（网页端口径）。 */
const MIN_SILENCE_MS = 1_150

const SPEECH_HEADROOM = 0.016
const FLOOR_THRESHOLD = 0.012

const SENTENCE_END = /[。！？!?；;\n]/
const SECONDARY_BREAK = /[，,、：:—–（(）)]/
const MAX_SPEECH_CHARS = 600
/** 单段播报上限：超过就按次级标点再切，避免一整句长句合成完才有第一声 */
export const MAX_SEGMENT_CHARS = 40
/** D385「整句优先」模式的上限：等于不额外切段，只保留 600 字硬切。 */
export const SEGMENT_CHARS_SENTENCE = MAX_SPEECH_CHARS

/** D386「首句短」的首段上限：比 40 更短，开口更快，但只在有停顿可切时才生效（见下）。 */
export const SEGMENT_CHARS_FIRST = 24

/**
 * D395：首段的真正上限，压到 12 字。
 * 预缓冲深度是被首段长度反推出来的（`字数 × 0.028 + 0.2`），24 字要等 0.87 秒才敢开口，
 * 12 字只要 0.54 秒，而 12 字合成出来约 2.4 秒音频，远长于缓冲，也不存在「句尾见底」。
 */
export const SEGMENT_CHARS_OPENER = 12

/**
 * D389：流式档的段长上限。上游交付速度只有播放速度的 0.9 倍左右，一段音频越长，
 * 尾巴上攒下的缺口就越多——按预缓冲 0.5s、缺口 10% 反算，一段最多撑约 30 字。
 */
export const SEGMENT_CHARS_STREAM = 32

/** 把外部传进来的分段上限夹到合理区间，挡住 0、NaN 之类的脏值。 */
export function clampSegmentChars(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return MAX_SEGMENT_CHARS
  return Math.min(MAX_SPEECH_CHARS, Math.max(8, Math.floor(n)))
}

/** 播报前的清洗：代码块、表格、链接、HTML、反引号、标题/引用/列表符、强调符都不念。 */
export function cleanSpeechSegment(raw: string): string {
  let text = String(raw || '')
  text = text.replace(/```[\s\S]*?```/g, ' ')
  text = text.replace(/`([^`]*)`/g, '$1')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/<[^>]+>/g, ' ')
  text = text.replace(/^\s*\|.*\|\s*$/gm, ' ')
  text = text.replace(/^\s*#{1,6}\s*/gm, '')
  text = text.replace(/^\s*>\s*/gm, '')
  text = text.replace(/^\s*[-*+]\s+/gm, '')
  text = text.replace(/^\s*\d+[.、)]\s+/gm, '')
  text = text.replace(/[*_~]/g, '')
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 把过长的播报片段按次级停顿再切一刀：只在逗号、顿号、冒号、破折号、括号处切，
 * 找不到就近硬切，保证每段都不超过 `limit` 字。长句因此能更早开口。
 * `restLimit` 是「第一刀之后」的上限：混合档用 24/40 切第一段、剩下按 600 不再细分。
 * 第一刀优先在停顿处切：`limit` 窗口里找不到次级停顿，就把窗口放宽到 `restLimit` 再找一次；
 * 整句都没有停顿才退回按 `limit` 硬切 —— 既避免把词切在中间，也不让无标点的长句一直不开口。
 */
export function splitLongSpeechSegment(
  text: string,
  limit = MAX_SEGMENT_CHARS,
  restLimit = limit,
): string[] {
  const source = String(text || '')
  if (!source) return []
  if (source.length <= limit) return [source]
  const parts: string[] = []
  let rest = source
  let current = limit
  while (rest.length > current) {
    let cut = -1
    let window = current
    for (;;) {
      // D395：下限从 4 提到 6。首段压到 12 字以后，若窗口里第一个停顿在第 3、4 个字上，
      // 切出来的「嗯，好的」这种就是独立一声，听感碎；宁可并到第 6 个字之后再切。
      const floor = Math.max(6, Math.floor(Math.min(window, rest.length) / 3))
      for (let index = Math.min(window, rest.length - 1); index >= floor; index -= 1) {
        if (SECONDARY_BREAK.test(rest[index])) {
          cut = index + 1
          break
        }
      }
      if (cut >= 0) break
      if (parts.length === 0 && restLimit > window) {
        window = restLimit
        continue
      }
      break
    }
    if (cut < 0) cut = current
    const piece = cleanSpeechSegment(rest.slice(0, cut))
    if (piece) parts.push(piece)
    rest = rest.slice(cut)
    current = restLimit
  }
  const tail = cleanSpeechSegment(rest)
  if (tail) parts.push(tail)
  return parts
}

/**
 * 从增量文本里取出可以立刻播报的完整句子：只在句末标点或换行处切，
 * 超 600 字硬切，最后剩下没说完的留在 pending 里等下一次增量。
 * 切出来的句子超过 `limit` 会再按次级停顿细分。
 */
export function takeSpeechSentences(
  buffer: string,
  limit = MAX_SEGMENT_CHARS,
  restLimit = limit,
): { ready: string[]; rest: string } {
  const ready: string[] = []
  const segmentLimit = clampSegmentChars(limit)
  const restSegmentLimit = clampSegmentChars(restLimit)
  let cursor = 0
  for (let index = 0; index < buffer.length; index += 1) {
    const char = buffer[index]
    if (!SENTENCE_END.test(char)) continue
    const piece = buffer.slice(cursor, index + 1)
    cursor = index + 1
    const cleaned = cleanSpeechSegment(piece)
    if (cleaned) {
      // 只在队列还没段的时候用短上限，已经能出过声就按 rest 上限（混合档）。
      const firstForSentence = ready.length === 0 ? segmentLimit : restSegmentLimit
      ready.push(...splitLongSpeechSegment(cleaned, firstForSentence, restSegmentLimit))
    }
  }
  let rest = buffer.slice(cursor)
  while (rest.length > MAX_SPEECH_CHARS) {
    const cleaned = cleanSpeechSegment(rest.slice(0, MAX_SPEECH_CHARS))
    if (cleaned) ready.push(...splitLongSpeechSegment(cleaned, segmentLimit, restSegmentLimit))
    rest = rest.slice(MAX_SPEECH_CHARS)
  }
  return { ready, rest }
}

function pickRecorderMime(): string {
  const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
  const supported = (window as unknown as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder
  for (const type of preferred) {
    if (supported?.isTypeSupported?.(type)) return type
  }
  return ''
}

function readBlobDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('读取录音失败'))
    reader.readAsDataURL(blob)
  })
}

export interface VoiceConversation {
  start: (options?: { command?: string }) => Promise<void>
  exit: (options?: { silent?: boolean }) => void
  /** 「结束这句」：立刻收声并按已有音频发送。 */
  finishTurn: () => void
  /** 「打断播报」/「继续聆听」：立刻回到聆听。 */
  interrupt: () => void
  /** 回答流式增量。 */
  feed: (delta: string) => void
  /** 回答结束（done）。 */
  endReply: (fullText?: string) => void
  isActive: () => boolean
  snapshot: () => VoiceConvSnapshot
}

export function createVoiceConversation(deps: VoiceConvDeps): VoiceConversation {
  let active = false
  let phase: VoiceConvPhase = 'idle'
  let title = ''
  let detail = ''
  let generation = 0

  // 麦克风与录音
  let stream: MediaStream | null = null
  let recorder: MediaRecorder | null = null
  let chunks: Blob[] = []
  let stopReason = ''
  let transcribing = false
  let resumeTimer = 0
  let maxTimer = 0

  // VAD
  let vadContext: AudioContext | null = null
  let vadTimer = 0
  let vadAnalyser: AnalyserNode | null = null
  let vadData: Uint8Array<ArrayBuffer> | null = null
  let speechStarted = false
  let speechMs = 0
  let silenceMs = 0
  let speechFrames = 0
  let calibrating = false
  let calibrationUntil = 0
  let calibrationSamples: number[] = []
  let threshold = FLOOR_THRESHOLD
  let turnStartedAt = 0

  // 播报队列
  let pending = ''
  let queue: string[] = []
  let textComplete = true
  let speakingToken = 0
  let pumping = false
  let speakerStarted = false
  /** 这一轮回答已经排进队列的段数：0 表示还没出声，用来决定首句是否走短段。 */
  let pushedThisTurn = 0
  // 预合成窗口：与 queue 下标对齐记录「这句已经送出去了」，避免 feed 反复重推同一句
  const PREFETCH_WINDOW = 2
  let prefetchCovered: string[] = []

  // 打断监听
  let bargeStream: MediaStream | null = null
  let bargeContext: AudioContext | null = null
  let bargeTimer = 0
  let bargeAnalyser: AnalyserNode | null = null
  let bargeData: Uint8Array<ArrayBuffer> | null = null
  let bargeCalibrating = false
  let bargeCalibrationUntil = 0
  let bargeSamples: number[] = []
  let bargeThreshold = 0.014
  let bargeFrames = 0

  // 本轮是否还在等回答
  let replying = false

  // D380：打断判定用的那路麦可以直接交接给下一轮录音，省掉一次 getUserMedia
  // （约 200–600ms）与 140ms 的排空延迟，用户开口后那半句不会被切掉头部。
  let handoffStream: MediaStream | null = null

  /** 真机取证用的计数：每轮几段、多少字、最后一段播了多久、被打断几次、接管了几次麦、段与段之间空档多久。 */
  const stats = { turns: 0, segments: 0, chars: 0, lastMs: 0, aborted: 0, barges: 0, handovers: 0, gaps: [] as number[], segmentMs: [] as number[], prefetches: 0 }

  function emit(nextPhase: VoiceConvPhase, nextTitle: string, nextDetail = '') {
    phase = nextPhase
    title = nextTitle
    detail = nextDetail
    deps.onStatus({ active, phase, title, detail })
  }

  function snapshot(): VoiceConvSnapshot {
    return { active, phase, title, detail }
  }

  function clearResumeTimer() {
    if (resumeTimer) window.clearTimeout(resumeTimer)
    resumeTimer = 0
  }

  function stopTracks(target: MediaStream | null) {
    for (const track of target?.getTracks?.() || []) {
      try { track.stop() } catch { /* 已经停掉 */ }
    }
  }

  function stopVad() {
    if (vadTimer) window.clearInterval(vadTimer)
    vadTimer = 0
    vadAnalyser = null
    vadData = null
    speechFrames = 0
    const context = vadContext
    vadContext = null
    if (context) void context.close().catch(() => undefined)
  }

  function stopBargeIn() {
    if (bargeTimer) window.clearInterval(bargeTimer)
    bargeTimer = 0
    bargeAnalyser = null
    bargeData = null
    bargeFrames = 0
    stopTracks(bargeStream)
    bargeStream = null
    const context = bargeContext
    bargeContext = null
    if (context) void context.close().catch(() => undefined)
  }

  function resetRecorder() {
    if (maxTimer) window.clearInterval(maxTimer)
    maxTimer = 0
    stopVad()
    stopTracks(stream)
    stream = null
    chunks = []
    recorder = null
  }

  /** 把打断监听这路麦摘下来留着给下一轮用：停掉定时器和分析器，但轨道不关。 */
  function takeBargeStream() {
    if (bargeTimer) window.clearInterval(bargeTimer)
    bargeTimer = 0
    bargeAnalyser = null
    bargeData = null
    bargeFrames = 0
    bargeCalibrating = false
    const context = bargeContext
    bargeContext = null
    if (context) void context.close().catch(() => undefined)
    const taken = bargeStream
    bargeStream = null
    if (!taken || !taken.active) {
      stopTracks(taken)
      return null
    }
    return taken
  }

  function scheduleListen(delay: number, force = false) {
    clearResumeTimer()
    resumeTimer = window.setTimeout(() => {
      resumeTimer = 0
      void listen(force)
    }, delay)
  }

  /** 拿到麦之后的一整套开录动作：建录音器、挂 VAD、起单轮超时。打断交接也走这里。 */
  function beginTurn(localStream: MediaStream, localGeneration: number): boolean {
    if (recorder || !active) return false
    stream = localStream
    const mime = pickRecorderMime()
    try {
      recorder = new MediaRecorder(localStream, mime ? { mimeType: mime } : undefined)
    } catch {
      resetRecorder()
      emit('error', '这台机器无法启动录音', '检查麦克风后点「继续聆听」')
      return false
    }
    chunks = []
    stopReason = ''
    turnStartedAt = Date.now()
    speechStarted = false
    speechMs = 0
    silenceMs = 0
    speechFrames = 0
    calibrating = true
    calibrationUntil = turnStartedAt + 650
    calibrationSamples = []
    threshold = FLOOR_THRESHOLD
    recorder.ondataavailable = (event) => {
      if (event.data?.size) chunks.push(event.data)
    }
    recorder.onstop = () => {
      const collected = chunks.slice()
      const type = recorder?.mimeType || 'audio/webm'
      const reason = stopReason
      resetRecorder()
      if (!active) return
      if (reason === 'no-speech' || !collected.length) {
        emit('listening', '没有听到声音', '再说一遍，或点「退出」结束语音对话')
        scheduleListen(500)
        return
      }
      void transcribeTurn(new Blob(collected, { type }), localGeneration)
    }
    recorder.start()
    emit('listening', '正在聆听', '直接说话，停顿约 1 秒后自动发送')
    startVad(localStream, localGeneration)
    maxTimer = window.setInterval(() => {
      if (!recorder) return
      if (Date.now() - turnStartedAt >= MAX_TURN_MS) stopTurn('max')
    }, 1_000)
    return true
  }

  async function listen(force = false) {
    if (!active) return
    if (recorder || transcribing) return
    if (!force && replying) {
      emit('thinking', '回答还在生成', '回答播报结束后会自动继续聆听')
      return
    }
    const localGeneration = generation
    // D380：打断那一刻摘下来的那路麦直接接着录，不再重开一次。
    let localStream: MediaStream | null = handoffStream
    handoffStream = null
    if (localStream && !localStream.active) {
      stopTracks(localStream)
      localStream = null
    }
    // 先亮相再拿麦：getUserMedia 有几百毫秒到一两秒的等待，界面不能在这段时间里没有反馈。
    if (!localStream) emit('listening', '正在聆听', '直接说话，停顿约 1 秒后自动发送')
    try {
      if (!localStream) {
        localStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
      }
    } catch {
      emit('error', '没有拿到麦克风权限', '在系统设置里允许麦克风后点「继续聆听」')
      return
    }
    if (!active || localGeneration !== generation) {
      stopTracks(localStream)
      return
    }
    beginTurn(localStream, localGeneration)
  }

  function startVad(localStream: MediaStream, localGeneration: number) {
    stopVad()
    const ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!ctor) return
    try {
      vadContext = new ctor()
      const source = vadContext.createMediaStreamSource(localStream)
      vadAnalyser = vadContext.createAnalyser()
      vadAnalyser.fftSize = 1024
      vadAnalyser.smoothingTimeConstant = 0.45
      source.connect(vadAnalyser)
      vadData = new Uint8Array(new ArrayBuffer(vadAnalyser.fftSize))
      void vadContext.resume().catch(() => undefined)
    } catch {
      stopVad()
      return
    }
    vadTimer = window.setInterval(() => {
      if (!active || localGeneration !== generation) return
      if (!vadAnalyser || !vadData) return
      vadAnalyser.getByteTimeDomainData(vadData)
      let sum = 0
      for (const value of vadData) {
        const centered = (value - 128) / 128
        sum += centered * centered
      }
      const rms = Math.sqrt(sum / vadData.length)
      deps.onLevel?.(Math.min(1, rms * 6))
      const now = Date.now()
      if (calibrating) {
        calibrationSamples.push(rms)
        if (now >= calibrationUntil || calibrationSamples.length >= 8) {
          const total = calibrationSamples.reduce((acc, value) => acc + value, 0)
          const average = total / Math.max(1, calibrationSamples.length)
          threshold = Math.max(0.01, Math.min(0.06, average * 2.6))
          calibrating = false
        }
        return
      }
      if (!speechStarted) {
        if (rms > threshold && rms > SPEECH_HEADROOM) speechFrames += 1
        else speechFrames = 0
        if (speechFrames >= 3) {
          speechStarted = true
          speechMs = 240
          silenceMs = 0
          emit('listening', '听到了，请继续', '说完后停顿约 1 秒自动发送')
        } else if (now - turnStartedAt >= NO_SPEECH_MS) {
          stopTurn('no-speech')
        }
        return
      }
      speechMs += TICK_MS
      if (rms > Math.max(FLOOR_THRESHOLD, threshold * 0.72)) silenceMs = 0
      else silenceMs += TICK_MS
      if (speechMs >= MIN_SPEECH_MS && silenceMs >= MIN_SILENCE_MS) stopTurn('silence')
    }, TICK_MS)
  }

  function stopTurn(reason: string) {
    clearResumeTimer()
    stopReason = reason
    if (!recorder) {
      resetRecorder()
      return
    }
    try {
      recorder.stop()
    } catch {
      resetRecorder()
    }
  }

  async function transcribeTurn(blob: Blob, localGeneration: number) {
    if (!active || localGeneration !== generation) return
    if (blob.size < 600) {
      emit('listening', '没有听清', '再说一遍，停顿后自动发送')
      scheduleListen(400)
      return
    }
    transcribing = true
    emit('transcribing', '正在识别语音', '识别完成后直接发送')
    try {
      const raw = await readBlobDataUrl(blob)
      // MediaRecorder 的 mime 带 codecs 参数，收敛成基础类型再交给服务端。
      const baseType = (blob.type || 'audio/webm').split(';')[0].toLowerCase()
      const dataUrl = raw.replace(/^data:(audio\/[^;,]+)(?:;[^;,]*)*;base64,/i, `data:${baseType};base64,`)
      const text = (await deps.transcribe(dataUrl)).trim()
      if (!active || localGeneration !== generation) return
      if (!text) throw new Error('没有识别出文字，再说一遍')
      emit('thinking', '正在思考回答', `已识别：「${text.length > 26 ? `${text.slice(0, 26)}…` : text}」`)
      if (!deps.canSpeak()) {
        emit('thinking', '正在思考回答', '没有配置语音合成，这一轮只显示文字')
      }
      replying = true
      stats.turns += 1
      textComplete = false
      pending = ''
      queue = []
      prefetchCovered = []
      pushedThisTurn = 0
      speakerStarted = false
      speakingToken += 1
      try {
        await deps.onSubmit(text)
      } catch (error) {
        if (!active || localGeneration !== generation) return
        emit('error', '发送失败', (error as Error)?.message || '点「继续聆听」重试')
        replying = false
        return
      }
      replying = false
      maybeFinishSpeaking()
    } catch (error) {
      transcribing = false
      if (!active || localGeneration !== generation) return
      emit('error', '语音识别失败', (error as Error)?.message || '再说一遍，或退出语音对话')
      return
    } finally {
      transcribing = false
    }
  }

  /**
   * 把队列里的下几句提前送去合成：当前句还在播，合成与播放并行，播完就能立刻接上。
   * 窗口按 `PREFETCH_WINDOW` 提前量取，服务端合成槽只有一路，多提一句是为了扛住网络抖动与长句。
   */
  function prefetchNext() {
    if (!deps.prefetchSegment) return
    const window = Math.min(PREFETCH_WINDOW, queue.length)
    for (let i = 0; i < window; i += 1) {
      const text = queue[i]
      if (!text || prefetchCovered[i] === text) continue
      prefetchCovered[i] = text
      stats.prefetches += 1
      try {
        deps.prefetchSegment(text)
      } catch {
        prefetchCovered[i] = ''
      }
    }
    if (prefetchCovered.length > queue.length) prefetchCovered.length = queue.length
  }

  /** 每次切句都重新读一次口径：设置页改「播报分段」后不用重建引擎。 */
  function currentSegmentChars(first = false): number {
    let getter = deps.segmentChars
    if (first && deps.firstSegmentChars) getter = deps.firstSegmentChars
    let value: number | undefined
    try {
      value = getter?.()
    } catch {
      value = undefined
    }
    return clampSegmentChars(value ?? MAX_SEGMENT_CHARS)
  }

  function feed(delta: string) {
    if (!active || !delta) return
    if (!deps.canSpeak()) return
    pending += delta
    const firstNow = pushedThisTurn === 0
    const { ready, rest } = takeSpeechSentences(
      pending,
      currentSegmentChars(firstNow),
      currentSegmentChars(false),
    )
    pending = rest
    if (ready.length) {
      queue.push(...ready)
      pushedThisTurn += ready.length
    }
    if (queue.length) {
      if (!speakerStarted) {
        speakerStarted = true
        emit('speaking', '正在生成回答', '第一句说完就开始播报')
      }
      // 已经有一句在播时，新到的一句立刻预合成，不等播完再排队。
      if (pumping) prefetchNext()
      void pump()
    }
  }

  function endReply(fullText?: string) {
    if (!active) return
    const text = String(fullText || '')
    if (!deps.canSpeak()) {
      textComplete = true
      if (!replying) emit('paused', '回答已完成', '没有语音合成，回答只显示文字')
      return
    }
    // 有整段文本时用它把流式期间可能漏掉的尾巴补齐。
    if (text) {
      const firstNow = pushedThisTurn === 0
      const tail = takeSpeechSentences(
        pending + '\n',
        currentSegmentChars(firstNow),
        currentSegmentChars(false),
      )
      pending = ''
      if (tail.ready.length) {
        queue.push(...tail.ready)
        pushedThisTurn += tail.ready.length
      }
    } else if (pending.trim()) {
      const firstNow = pushedThisTurn === 0
      const parts = splitLongSpeechSegment(
        cleanSpeechSegment(pending),
        currentSegmentChars(firstNow),
        currentSegmentChars(false),
      )
      queue.push(...parts)
      pushedThisTurn += parts.length
      pending = ''
    }
    textComplete = true
    if (queue.length) {
      if (!speakerStarted) {
        speakerStarted = true
        emit('speaking', '正在播报回答', '开口说话可随时打断')
      }
      prefetchNext()
      void pump()
    }
    maybeFinishSpeaking()
  }

  async function pump() {
    if (pumping) return
    pumping = true
    const token = speakingToken
    try {
      let lastEndAt = 0
      while (active && token === speakingToken && queue.length) {
        const segment = queue.shift()
        if (prefetchCovered.length) prefetchCovered.shift()
        if (!segment) continue
        if (!speakerStarted) {
          speakerStarted = true
          emit('speaking', '正在播报回答', '开口说话可随时打断')
        }
        startBargeIn()
        const startedAt = Date.now()
        if (lastEndAt) stats.gaps.push(startedAt - lastEndAt)
        // 先让当前这段去合成（服务端只有一路合成槽，谁先请求谁先拿槽），
        // 再预合成后面几句，避免预合成把当前这段挤到队列后面。
        const speaking = deps.speakSegment(segment)
        prefetchNext()
        try {
          await speaking
          stats.segments += 1
          stats.chars += segment.length
          stats.lastMs = Date.now() - startedAt
          stats.segmentMs.push(stats.lastMs)
          if (stats.segmentMs.length > 12) stats.segmentMs.shift()
          lastEndAt = Date.now()
          if (stats.gaps.length > 8) stats.gaps.shift()
        } catch (error) {
          if ((error as Error)?.name === 'AbortError') {
            stats.aborted += 1
            return
          }
          throw error
        }
      }
    } catch (error) {
      if (!active || (error as Error)?.name === 'AbortError') return
      stopBargeIn()
      speakingToken += 1
      queue = []
      prefetchCovered = []
      pushedThisTurn = 0
      emit('paused', '播报失败', (error as Error)?.message || '文字回答已保留')
      return
    } finally {
      pumping = false
      maybeFinishSpeaking()
    }
  }

  function maybeFinishSpeaking() {
    if (!active) return
    if (queue.length || pumping) return
    if (!textComplete) return
    if (replying) return
    stopBargeIn()
    speakingToken += 1
    if (!deps.canSpeak()) {
      emit('paused', '回答已完成', '没有语音合成，回答只显示文字')
      return
    }
    emit('listening', '回答播报完毕', '继续说话即可开始下一轮')
    scheduleListen(260)
  }

  /** 播报期间单独开一路麦做打断检测：音频层回声消除 + 连续 4 帧（约 360ms）判定开口。 */
  function startBargeIn() {
    if (bargeTimer || bargeStream) return
    const localGeneration = generation
    void (async () => {
      try {
        const localStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
        if (!active || localGeneration !== generation || phase !== 'speaking') {
          stopTracks(localStream)
          return
        }
        bargeStream = localStream
        const ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        if (!ctor) return
        bargeContext = new ctor()
        const source = bargeContext.createMediaStreamSource(localStream)
        bargeAnalyser = bargeContext.createAnalyser()
        bargeAnalyser.fftSize = 1024
        bargeAnalyser.smoothingTimeConstant = 0.4
        source.connect(bargeAnalyser)
        bargeData = new Uint8Array(new ArrayBuffer(bargeAnalyser.fftSize))
        void bargeContext.resume().catch(() => undefined)
        bargeCalibrating = true
        bargeCalibrationUntil = Date.now() + 350
        bargeSamples = []
        bargeThreshold = 0.014
        bargeFrames = 0
        bargeTimer = window.setInterval(() => {
          if (!active || !bargeAnalyser || !bargeData) return
          bargeAnalyser.getByteTimeDomainData(bargeData)
          let sum = 0
          for (const value of bargeData) {
            const centered = (value - 128) / 128
            sum += centered * centered
          }
          const rms = Math.sqrt(sum / bargeData.length)
          const now = Date.now()
          if (bargeCalibrating) {
            bargeSamples.push(rms)
            if (now >= bargeCalibrationUntil || bargeSamples.length >= 6) {
              const total = bargeSamples.reduce((acc, value) => acc + value, 0)
              const average = total / Math.max(1, bargeSamples.length)
              bargeThreshold = Math.max(0.014, Math.min(0.06, average * 2.5))
              bargeCalibrating = false
            }
            return
          }
          if (rms > bargeThreshold && rms > 0.012) bargeFrames += 1
          else bargeFrames = 0
          if (bargeFrames >= 4) {
            // D380：不再先 stopBargeIn——那会把麦关掉；交给 barge() 自己摘下来接着录。
            barge()
          }
        }, TICK_MS)
      } catch {
        /* 拿不到第二路麦就不做打断，播完自然续听 */
      }
    })()
  }

  function barge() {
    speakingToken += 1
    stats.barges += 1
    queue = []
    prefetchCovered = []
    pushedThisTurn = 0
    pending = ''
    textComplete = true
    // 打断这一路麦不关：摘下来直接给下一轮，用户从这一刻起说的话全在录音里，
    // 不再等「停播 → 关麦 → 重开麦 → 140ms 排空」这一段（原来会切掉开头约 0.4–0.8 秒）。
    const adopted = takeBargeStream()
    deps.stopSpeaking()
    emit('listening', '检测到你说话，已停止播报', '继续说，停顿约 1 秒自动发送')
    if (adopted && active) {
      stats.handovers += 1
      if (beginTurn(adopted, generation)) return
      // 录音器起不来就退回常规续听（重新开麦）
      stopTracks(adopted)
    }
    scheduleListen(0, true)
  }

  function interrupt() {
    if (!active) return
    speakingToken += 1
    queue = []
    prefetchCovered = []
    pushedThisTurn = 0
    pending = ''
    deps.stopSpeaking()
    // 手动点「打断播报」不算开口：监听那路麦照旧交接着用，不必重开一次。
    const adopted = takeBargeStream()
    emit('listening', '已打断播报', '直接说话，停顿约 1 秒后自动发送')
    if (adopted && active) {
      stats.handovers += 1
      if (beginTurn(adopted, generation)) return
      stopTracks(adopted)
    }
    scheduleListen(180, true)
  }

  function finishTurn() {
    if (!active) return
    stopTurn('manual')
  }

  async function start(options: { command?: string } = {}) {
    if (active) {
      exit()
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      emit('error', '这台机器没有可用的麦克风', '检查系统麦克风后重试')
      return
    }
    active = true
    generation += 1
    transcribing = false
    replying = false
    pending = ''
    queue = []
    prefetchCovered = []
    pushedThisTurn = 0
    textComplete = true
    speakerStarted = false
    deps.stopSpeaking()
    const command = (options.command || '').trim()
    if (command) {
      emit('thinking', '正在思考回答', `已识别：「${command.length > 26 ? `${command.slice(0, 26)}…` : command}」`)
      replying = true
      stats.turns += 1
      textComplete = false
      try {
        await deps.onSubmit(command)
      } catch (error) {
        emit('error', '发送失败', (error as Error)?.message || '点「继续聆听」重试')
        replying = false
        return
      }
      replying = false
      maybeFinishSpeaking()
      return
    }
    await listen(true)
  }

  function exit(options: { silent?: boolean } = {}) {
    if (!active) return
    active = false
    generation += 1
    speakingToken += 1
    clearResumeTimer()
    queue = []
    prefetchCovered = []
    pushedThisTurn = 0
    pending = ''
    replying = false
    transcribing = false
    deps.stopSpeaking()
    stopBargeIn()
    stopTracks(handoffStream)
    handoffStream = null
    stopTurn('cancel')
    resetRecorder()
    phase = 'idle'
    title = ''
    detail = ''
    deps.onStatus({ active, phase, title, detail })
    if (!options.silent) deps.onLevel?.(0)
  }

  const api: VoiceConversation = {
    start,
    exit,
    finishTurn,
    interrupt,
    feed,
    endReply,
    isActive: () => active,
    snapshot,
  }

  if (typeof window !== 'undefined') {
    (window as unknown as { __eabVoiceConv?: unknown }).__eabVoiceConv = {
      snapshot,
      stats: () => ({ ...stats }),
      feed,
      endReply,
      interrupt,
      exit: () => exit(),
      start: (command?: string) => void start({ command }),
    }
  }

  return api
}
