/**
 * 流式 PCM 播报（`audio/pcm`，s16le、单声道）：边收边按时间轴排进 WebAudio。
 *
 * 为什么不用整段 mp3：上游 TTS 合成一句 40 字要 9–10 秒，但流式端点 300ms 就回第一块音频，
 * 首声时延几乎只剩网络 + 首块时间。
 *
 * 为什么要预缓冲：实测上游交付速度只有播放速度的 0.89–0.91 倍（见 D389 标定），
 * 一块到就开播会在整句里反复饿死、听起来一顿一顿。所以先攒够 `prebufferSec` 音频再起播，
 * 把这点缺口留成缓冲；`underruns` 记饿死次数，给上层做「下一句加深多少」的依据。
 */
export interface PcmPlayback {
  /** 从开始请求到第一块音频到手（毫秒）。 */
  firstChunkMs: number
  /** 从开始请求到真正出声（毫秒，含预缓冲等待）。 */
  firstSoundMs: number
  /** 排进时间轴的总时长（秒），等于所有采样数除以采样率。 */
  audioSec: number
  /** 播放追上交付、缓冲见底的次数（每次都会留出一小段静音）。 */
  underruns: number
  /** 所有 underrun 造成的静音总时长（毫秒）。 */
  gapMs: number
  /** `collect` 为真时返回整段采样（16 位单声道），供调用方缓存后重播。 */
  pcm: Int16Array | null
  /** 本轮创建的所有音源，停播时由调用方逐个 stop。 */
  sources: AudioBufferSourceNode[]
}

/** 上游比播放慢 10% 左右，预缓冲默认 0.5s：够覆盖一段 5 秒音频的缺口。 */
export const DEFAULT_PREBUFFER_SEC = 0.5

export async function playPcmStream(input: {
  body: ReadableStream<Uint8Array>
  sampleRate: number
  context: AudioContext
  /** 起播前先攒够的音频时长（秒）。 */
  prebufferSec?: number
  /** 是否把整段采样收下来（重播缓存用）。 */
  collect?: boolean
  /** 调用方持有的音源数组：每创建一块就塞进去，这样打断时能立刻 stop 掉所有已排队的块。 */
  sources?: AudioBufferSourceNode[]
  /** 播报令牌是否已失效（用户打断）。 */
  isCancelled?: () => boolean
  /**
   * D395 软打断：取消后排布停止、继续把流读完（不抛 AbortError）。
   * 上游 TTS 是单路合成，客户端断开它也不会停；既然它要白忙一遍，不如把音频收下来进缓存，
   * 下次重说这句就能直接命中。
   */
  drainOnCancel?: boolean
}): Promise<PcmPlayback> {
  const { body, sampleRate, context, isCancelled } = input
  const drainOnCancel = input.drainOnCancel === true
  const prebufferSec = Math.max(0, input.prebufferSec ?? DEFAULT_PREBUFFER_SEC)
  const reader = body.getReader()
  const sources: AudioBufferSourceNode[] = input.sources ?? []
  const startedAt = nowMs()
  /** 还没到起播门槛时先攒着的音频（按采样数量，避免自己算秒）。 */
  let pendingSamples = 0
  let pendingChunks: Uint8Array[] = []
  let started = false
  let cursor = 0
  let audioSec = 0
  let carry: Uint8Array | null = null
  let firstChunkMs: number | null = null
  let firstSoundMs: number | null = null
  let underruns = 0
  let gapMs = 0
  const collect = input.collect === true
  const collected: Int16Array[] = []
  let collectedSamples = 0

  const decode = (bytes: Uint8Array): Int16Array | null => {
    const samples = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
    return samples.length ? samples : null
  }

  const schedule = (samples: Int16Array) => {
    if (collect) {
      collected.push(samples)
      collectedSamples += samples.length
    }
    const buffer = context.createBuffer(1, samples.length, sampleRate)
    const channel = buffer.getChannelData(0)
    for (let index = 0; index < samples.length; index += 1) channel[index] = samples[index] / 32768
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(context.destination)
    // 第一块留一点余量，否则排到 currentTime 之前会被吞掉；之后严格接在上一块结束点。
    let at = Math.max(cursor, context.currentTime + 0.03)
    if (started && cursor > 0 && at > cursor + 0.005) {
      // 交付慢了、播放已经追到缓冲末端：这一段只能留静音补上，记下来给上层调预缓冲。
      underruns += 1
      gapMs += (at - cursor) * 1000
    }
    if (!started) {
      started = true
      firstSoundMs = nowMs() - startedAt
    }
    source.start(at)
    cursor = at + buffer.duration
    audioSec += buffer.duration
    sources.push(source)
  }

  /** 到达起播门槛（或流已结束）后把攒着的块一次排进去，之后来一块排一块。 */
  const flushPending = () => {
    const chunks = pendingChunks
    pendingChunks = []
    pendingSamples = 0
    for (const bytes of chunks) {
      const samples = decode(bytes)
      if (samples) schedule(samples)
    }
  }

  const feed = (chunk: Uint8Array) => {
    let bytes = chunk
    if (carry) {
      const merged = new Uint8Array(carry.length + bytes.length)
      merged.set(carry)
      merged.set(bytes, carry.length)
      bytes = merged
      carry = null
    }
    // 16 位采样，chunk 边界可能把一个采样劈成两半，剩下那半个字节带到下一块，避免采样错位。
    if (bytes.length % 2 === 1) {
      carry = bytes.slice(bytes.length - 1)
      bytes = bytes.subarray(0, bytes.length - 1)
    }
    if (!bytes.length) return
    if (started) {
      const samples = decode(bytes)
      if (samples) schedule(samples)
      return
    }
    pendingChunks.push(bytes)
    pendingSamples += bytes.length / 2
    if (pendingSamples / sampleRate >= prebufferSec) flushPending()
  }

  try {
    /** 软打断后进入「只收不放」状态：不再排布、不再出声，但把剩下的音频收完整。 */
    let draining = false
    for (;;) {
      if (!draining && isCancelled?.()) {
        if (drainOnCancel) draining = true
        else throw abortError()
      }
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.length) continue
      if (firstChunkMs === null) firstChunkMs = nowMs() - startedAt
      if (draining) {
        if (!collect) continue
        // 只收不放时仍要按 16 位边界对齐，否则缓存下来的 PCM 会串位。
        let bytes = value
        if (carry) {
          const merged = new Uint8Array(carry.length + bytes.length)
          merged.set(carry)
          merged.set(bytes, carry.length)
          bytes = merged
          carry = null
        }
        if (bytes.length % 2 === 1) {
          carry = bytes.slice(bytes.length - 1)
          bytes = bytes.subarray(0, bytes.length - 1)
        }
        const samples = decode(bytes)
        if (samples) {
          collected.push(samples)
          collectedSamples += samples.length
        }
        continue
      }
      feed(value)
    }
    // 整句都没攒够门槛（短句、或上游最后一块很晚）也要把攒着的排进去，否则这句就不出声了。
    if (!draining && !started && pendingChunks.length) flushPending()
    // 收完流还要等排进时间轴的音频播完；轮询而非一次性定时器，是为了随时能被打断。
    while (!draining && context.currentTime < cursor) {
      if (isCancelled?.()) {
        if (drainOnCancel) {
          draining = true
          break
        }
        throw abortError()
      }
      await sleep(40)
    }
  } finally {
    if (!drainOnCancel) void reader.cancel().catch(() => undefined)
  }

  return {
    firstChunkMs: firstChunkMs ?? nowMs() - startedAt,
    firstSoundMs: firstSoundMs ?? nowMs() - startedAt,
    audioSec,
    underruns,
    gapMs: Math.round(gapMs),
    pcm: collect && collectedSamples > 0 ? concatSamples(collected, collectedSamples) : null,
    sources,
  }
}

/** 把缓存下来的整段采样包成一条「一次到齐」的流，重播时直接走同一条排布逻辑，首声只剩 local 的几十毫秒。 */
export function pcmStreamFromSamples(pcm: Int16Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength))
      controller.close()
    },
  })
}

function concatSamples(parts: Int16Array[], total: number): Int16Array {
  const merged = new Int16Array(total)
  let offset = 0
  for (const part of parts) {
    merged.set(part, offset)
    offset += part.length
  }
  return merged
}

function abortError(): Error {
  const error = new Error('已停止朗读')
  error.name = 'AbortError'
  return error
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
