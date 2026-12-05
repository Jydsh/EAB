/**
 * D15 跨应用语音输入悬浮窗。
 *
 * 这个页面只做三件事：占麦克风、把音量画成波形、把录到的音频交给主进程。
 * 转写与写进别的应用都在主进程做（主进程才有登录态和键鼠通道），
 * 这里不碰任何凭据，也不把音频写到磁盘。
 */

const api = window.eabVoice || {}
const hud = document.getElementById('hud')
const titleEl = document.getElementById('title')
const subEl = document.getElementById('sub')
const timerEl = document.getElementById('timer')
const bars = Array.from(document.querySelectorAll('#wave i'))

const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
]

let mediaStream = null
let recorder = null
let audioContext = null
let analyser = null
let rafId = 0
let timerId = 0
let startedAt = 0
let stopping = false
let generation = 0
// D18：本地识别走 16k PCM（sherpa-onnx 只吃裸采样），服务端识别仍走 webm。
// 两种模式由主进程在 start 时决定，这里不猜。
let captureMode = 'server'
let pcmChunks = []
let processor = null

function setState(state, title, sub) {
  hud.dataset.state = state
  if (typeof title === 'string') titleEl.textContent = title
  if (typeof sub === 'string') subEl.textContent = sub
}

function pickMime() {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return ''
  return MIME_CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type)) || ''
}

function stopTimer() {
  if (timerId) clearInterval(timerId)
  timerId = 0
}

function startTimer() {
  stopTimer()
  const tick = () => {
    const seconds = (Date.now() - startedAt) / 1000
    timerEl.textContent = `${seconds.toFixed(1)}s`
  }
  tick()
  timerId = setInterval(tick, 100)
}

function drawWave() {
  if (!analyser) return
  const data = new Uint8Array(analyser.fftSize)
  analyser.getByteTimeDomainData(data)
  let sum = 0
  for (const value of data) {
    const normalized = (value - 128) / 128
    sum += normalized * normalized
  }
  const rms = Math.sqrt(sum / data.length)
  // 人声 RMS 一般在 0.02–0.25，放大后映射到 4–22px，安静时留一点呼吸感
  const level = Math.min(1, Math.max(0, (rms - 0.008) * 7))
  bars.forEach((bar, index) => {
    const offset = Math.abs(index - (bars.length - 1) / 2) / ((bars.length - 1) / 2)
    const weight = 1 - offset * 0.55
    const idle = 3 + Math.sin(Date.now() / 220 + index) * 1.2
    bar.style.height = `${Math.round(4 + (idle + level * 18) * weight)}px`
  })
  rafId = requestAnimationFrame(drawWave)
}

async function releaseAudio() {
  stopTimer()
  if (rafId) cancelAnimationFrame(rafId)
  rafId = 0
  analyser = null
  if (processor) {
    try { processor.disconnect() } catch { /* 已断开 */ }
    processor.onaudioprocess = null
    processor = null
  }
  pcmChunks = []
  if (audioContext) {
    try { await audioContext.close() } catch { /* 已关闭 */ }
    audioContext = null
  }
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      try { track.stop() } catch { /* 已停止 */ }
    }
    mediaStream = null
  }
  recorder = null
}

async function beginCapture(mode = 'server') {
  const myGeneration = ++generation
  stopping = false
  captureMode = mode === 'local' ? 'local' : 'server'
  setState('recording', '听你说…', '再按一次快捷键结束并写入当前输入框')
  timerEl.textContent = '0.0s'
  try {
    if (api.ready) api.ready({ mime: captureMode === 'local' ? 'audio/pcm' : (pickMime() || 'default'), mode: captureMode })
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    })
    if (myGeneration !== generation) {
      await releaseAudio()
      return
    }
    // 本地识别要 16k 单声道裸采样：直接让 AudioContext 以 16k 建图，
    // 由 Chromium 完成重采样，省掉自己写重采样器。
    audioContext = captureMode === 'local'
      ? new AudioContext({ sampleRate: 16000 })
      : new AudioContext()
    const source = audioContext.createMediaStreamSource(mediaStream)
    analyser = audioContext.createAnalyser()
    analyser.fftSize = 512
    source.connect(analyser)
    // Chromium 只有在音频图接到 destination 时才会真正拉流；
    // 用 0 增益的 sink 接上去，既能拿到实时音量，又不会把麦克风回放出来。
    const sink = audioContext.createGain()
    sink.gain.value = 0
    analyser.connect(sink)
    sink.connect(audioContext.destination)
    rafId = requestAnimationFrame(drawWave)

    if (captureMode === 'local') {
      // ScriptProcessorNode 已废弃但仍在 Chromium 里可用，且不需要额外文件与 CSP 放行；
      // 这里只做「拷一份 16k 采样」，波形仍走 analyser。
      processor = audioContext.createScriptProcessor(4096, 1, 1)
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0)
        pcmChunks.push(new Float32Array(input))
      }
      source.connect(processor)
      const pcmSink = audioContext.createGain()
      pcmSink.gain.value = 0
      processor.connect(pcmSink)
      pcmSink.connect(audioContext.destination)
      startedAt = Date.now()
      startTimer()
      return
    }

    const mime = pickMime()
    recorder = new MediaRecorder(mediaStream, mime ? { mimeType: mime } : undefined)
    const chunks = []
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data)
    }
    recorder.onstop = async () => {
      const durationMs = Date.now() - startedAt
      const type = (recorder?.mimeType || mime || 'audio/webm').split(';')[0]
      await releaseAudio()
      if (myGeneration !== generation) return
      if (!chunks.length) {
        if (api.fail) api.fail({ message: '没录到声音，检查一下麦克风' })
        return
      }
      const blob = new Blob(chunks, { type })
      if (blob.size < 1200) {
        if (api.fail) api.fail({ message: '录音太短，按住说话时间稍长一点' })
        return
      }
      setState('thinking', '识别中…', `已录到 ${(durationMs / 1000).toFixed(1)} 秒声音`)
      try {
        const dataUrl = await blobToDataUrl(blob, type)
        if (myGeneration !== generation) return
        if (api.submit) api.submit({ dataUrl, durationMs, bytes: blob.size, mime: type })
      } catch (error) {
        if (api.fail) api.fail({ message: String(error?.message || '录音处理失败') })
      }
    }
    startedAt = Date.now()
    recorder.start(250)
    startTimer()
  } catch (error) {
    await releaseAudio()
    if (myGeneration !== generation) return
    const name = String(error?.name || '')
    const message = name === 'NotAllowedError'
      ? '麦克风权限被拒绝，请在系统设置里允许 EAB 使用麦克风'
      : name === 'NotFoundError'
        ? '没有找到可用的麦克风'
        : String(error?.message || '麦克风打开失败')
    if (api.fail) api.fail({ message })
  }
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

/** D18：本地识别收口——把 16k PCM 拼起来交给主进程，不落盘也不编码成 webm。 */
async function flushLocal() {
  const myGeneration = generation
  const durationMs = Date.now() - startedAt
  const chunks = pcmChunks.slice()
  pcmChunks = []
  if (processor) {
    try { processor.disconnect() } catch { /* 已断开 */ }
    processor.onaudioprocess = null
    processor = null
  }
  await releaseAudio()
  if (myGeneration !== generation) return
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  if (!total || durationMs < 300) {
    if (api.fail) api.fail({ message: '录音太短，按住说话时间稍长一点' })
    return
  }
  const merged = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  setState('thinking', '识别中…', `已录到 ${(durationMs / 1000).toFixed(1)} 秒声音`)
  try {
    const pcm = floatToBase64(merged)
    if (myGeneration !== generation) return
    if (api.submit) {
      api.submit({ pcm, sampleRate: 16000, samples: total, durationMs, bytes: total * 4, mime: 'audio/pcm' })
    }
  } catch (error) {
    if (api.fail) api.fail({ message: String(error?.message || '音频处理失败') })
  }
}

async function finishCapture() {
  if (stopping) return
  stopping = true
  if (captureMode === 'local') {
    await flushLocal()
    return
  }
  if (!recorder || recorder.state === 'inactive') {
    await releaseAudio()
    if (api.fail) api.fail({ message: '录音已经结束' })
    return
  }
  try {
    recorder.stop()
  } catch {
    await releaseAudio()
    if (api.fail) api.fail({ message: '结束录音失败' })
  }
}

async function cancelCapture() {
  generation += 1
  stopping = true
  if (recorder && recorder.state !== 'inactive') {
    try { recorder.stop() } catch { /* 已停止 */ }
  }
  await releaseAudio()
}

function blobToDataUrl(blob, type) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const raw = String(reader.result || '')
      // 去掉 codecs 等附加参数，服务端只认 audio/xxx
      resolve(raw.replace(/^data:audio\/[^;,]+(?:;[^;,]*)*;base64,/i, `data:${type};base64,`))
    }
    reader.onerror = () => reject(new Error('读取录音失败'))
    reader.readAsDataURL(blob)
  })
}

if (api.onCommand) {
  api.onCommand((command) => {
    const type = String(command?.type || '')
    if (type === 'start') {
      void beginCapture(String(command?.mode || 'server'))
      return
    }
    if (type === 'stop') {
      void finishCapture()
      return
    }
    if (type === 'cancel') {
      void cancelCapture()
      return
    }
    if (type === 'state') {
      setState(String(command.state || 'idle'), command.title, command.sub)
    }
  })
}

window.addEventListener('beforeunload', () => {
  void cancelCapture()
})
