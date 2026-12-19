/**
 * D278 语音唤醒：常驻采集 + 本地识别匹配助手名字。
 *
 * 只在用户显式开启「语音唤醒」时运行（隐藏窗口），规矩：
 * 1) 不闲聊：音量过了门限才开始攒帧，攒到一句就送去本地识别，识别不出名字就丢掉；
 * 2) 一次只认一句：命中后回报主进程，主进程会先收掉这个窗口再起语音输入，避免两个窗口抢麦克风；
 * 3) 麦克风打不开就立刻回报，不在后台空转。
 */
const api = window.eabWake || {}
const SAMPLE_RATE = 16000
const FRAME = 4096
const SPEECH_RMS = 0.012
const MIN_SPEECH_MS = 700
const MAX_SPEECH_MS = 3000
const SILENCE_MS = 420
const COOLDOWN_MS = 1500

let audioContext = null
let mediaStream = null
let processor = null
let names = ['eab']
let buffer = []
let speechMs = 0
let silenceMs = 0
let capturing = false
let sending = false
let lastHitAt = 0

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s，。、！？,.!?：:；;“”"'（）()【】\[\]-]/g, '')
}

function bufferMs() {
  return (buffer.reduce((sum, chunk) => sum + chunk.length, 0) / SAMPLE_RATE) * 1000
}

function floatToBase64(samples) {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)
  let binary = ''
  const step = 0x8000
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + step))
  }
  return btoa(binary)
}

function resetBuffer() {
  buffer = []
  speechMs = 0
  silenceMs = 0
  capturing = false
}

async function flush() {
  if (sending) return
  const chunks = buffer.slice()
  resetBuffer()
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  if (total / SAMPLE_RATE * 1000 < MIN_SPEECH_MS) return
  const merged = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  sending = true
  try {
    const result = await api.transcribe({ pcm: floatToBase64(merged), sampleRate: SAMPLE_RATE, samples: total })
    const text = normalize(result?.text)
    if (!text) return
    const hit = names.some((name) => name && text.includes(name))
    if (!hit) return
    if (Date.now() - lastHitAt < COOLDOWN_MS) return
    lastHitAt = Date.now()
    if (api.hit) api.hit({ text: String(result?.text || '').slice(0, 60) })
  } catch (error) {
    if (api.fail) api.fail({ message: String(error?.message || error), stage: 'transcribe' })
  } finally {
    sending = false
  }
}

function onAudio(event) {
  const input = event.inputBuffer.getChannelData(0)
  let sum = 0
  for (let index = 0; index < input.length; index += 1) sum += input[index] * input[index]
  const rms = Math.sqrt(sum / input.length)
  const ms = (input.length / SAMPLE_RATE) * 1000
  if (rms >= SPEECH_RMS) {
    capturing = true
    speechMs += ms
    silenceMs = 0
    buffer.push(new Float32Array(input))
    if (bufferMs() >= MAX_SPEECH_MS) void flush()
    return
  }
  if (!capturing) return
  buffer.push(new Float32Array(input))
  silenceMs += ms
  if (silenceMs >= SILENCE_MS) void flush()
  else if (bufferMs() >= MAX_SPEECH_MS) void flush()
}

async function start() {
  const config = await api.config().catch(() => ({}))
  const list = Array.isArray(config?.names) ? config.names : []
  const cleaned = list.map(normalize).filter(Boolean)
  if (cleaned.length) names = cleaned
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    })
    audioContext = new AudioContext({ sampleRate: SAMPLE_RATE })
    const source = audioContext.createMediaStreamSource(mediaStream)
    processor = audioContext.createScriptProcessor(FRAME, 1, 1)
    processor.onaudioprocess = onAudio
    const sink = audioContext.createGain()
    sink.gain.value = 0
    source.connect(processor)
    processor.connect(sink)
    sink.connect(audioContext.destination)
  } catch (error) {
    const name = String(error?.name || '')
    const message = name === 'NotAllowedError'
      ? '麦克风权限被拒绝，请在系统设置里允许 EAB 使用麦克风'
      : name === 'NotFoundError'
        ? '没有找到可用的麦克风'
        : String(error?.message || '麦克风打开失败')
    if (api.fail) api.fail({ message, stage: 'capture' })
  }
}

void start()
