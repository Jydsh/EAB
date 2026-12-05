/**
 * D18 端侧离线语音：识别宿主进程
 *
 * 为什么单独开进程：sherpa-onnx 是原生插件，模型常驻吃内存、加载要 1–2 秒。
 * 放进主进程会让「启动慢」和「崩溃带崩整个应用」两件事同时成立。
 *
 * 协议：stdin 一行一个 JSON，stdout 一行一个 JSON，不写别的输出。
 *   → {"id":"1","pcm":"<base64 Float32LE 16k 单声道>"}
 *   ← {"id":"1","text":"识别结果","ms":320}
 *   ← {"id":"1","error":"原因"}
 * 也支持 `--wav <path>` 一次性识别，供命令行自检与验收。
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(path.join(here, 'asr-host.mjs'))

function parseArgs(argv) {
  const out = { model: '', tokens: '', idleMs: 300_000, wav: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    const next = argv[i + 1]
    if (key === '--model') { out.model = String(next || ''); i += 1 }
    else if (key === '--tokens') { out.tokens = String(next || ''); i += 1 }
    else if (key === '--idle-ms') { out.idleMs = Number(next || out.idleMs); i += 1 }
    else if (key === '--wav') { out.wav = String(next || ''); i += 1 }
  }
  return out
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function pcmFromBase64(text) {
  const buffer = Buffer.from(String(text || ''), 'base64')
  const usable = buffer.length - (buffer.length % 4)
  if (!usable) return new Float32Array(0)
  // Buffer 来自 Node 的池，byteOffset 不一定 4 字节对齐；拷一份再建 Float32Array。
  const copy = new Uint8Array(usable)
  copy.set(buffer.subarray(0, usable))
  return new Float32Array(copy.buffer, 0, usable / 4)
}

/**
 * 自己解 WAV：sherpa 自带的 readWave 走 napi 外部内存，
 * 在 ELECTRON_RUN_AS_NODE 下会抛 "External buffers are not allowed"。
 * 这里只认 PCM16 / Float32，够自检用例用了。
 */
function readWavFile(target) {
  const buffer = readFileSync(target)
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是合法的 WAV 文件')
  }
  let offset = 12
  let fmt = null
  let data = null
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      data = { start: body, length: Math.max(0, Math.min(size, buffer.length - body)) }
      break
    }
    offset = body + size + (size % 2)
  }
  if (!fmt || !data) throw new Error('WAV 缺少 fmt 或 data 段')
  const { channels, sampleRate, bits, format } = fmt
  if (channels < 1) throw new Error('WAV 声道数异常')
  const isFloat = format === 3 && bits === 32
  const isPcm16 = format === 1 && bits === 16
  if (!isFloat && !isPcm16) throw new Error(`不支持的 WAV 格式：format ${format} / ${bits} bit`)
  const bytesPerSample = bits / 8
  const frames = Math.floor(data.length / (bytesPerSample * channels))
  const samples = new Float32Array(frames)
  for (let i = 0; i < frames; i += 1) {
    let sum = 0
    for (let c = 0; c < channels; c += 1) {
      const at = data.start + (i * channels + c) * bytesPerSample
      sum += isFloat ? buffer.readFloatLE(at) : buffer.readInt16LE(at) / 32768
    }
    samples[i] = sum / channels
  }
  if (sampleRate === 16000) return { sampleRate, samples }
  // 线性插值重采样到 16k，自检用例不是 16k 也不至于直接失败
  const ratio = 16000 / sampleRate
  const targetLength = Math.max(1, Math.round(frames * ratio))
  const resampled = new Float32Array(targetLength)
  for (let i = 0; i < targetLength; i += 1) {
    const at = i / ratio
    const left = Math.floor(at)
    const right = Math.min(frames - 1, left + 1)
    const weight = at - left
    resampled[i] = samples[left] * (1 - weight) + samples[right] * weight
  }
  return { sampleRate: 16000, samples: resampled }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.model || !args.tokens) {
    emit({ id: 'boot', error: '缺少 --model 或 --tokens' })
    process.exit(2)
  }

  let sherpa
  try {
    sherpa = require('sherpa-onnx-node')
  } catch (error) {
    emit({ id: 'boot', error: `加载 sherpa-onnx 失败：${String(error?.message || error)}` })
    process.exit(3)
  }

  let recognizer
  try {
    recognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        paraformer: { model: args.model },
        tokens: args.tokens,
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
    })
  } catch (error) {
    emit({ id: 'boot', error: `加载模型失败：${String(error?.message || error)}` })
    process.exit(4)
  }

  const recognize = (samples, sampleRate) => {
    const stream = recognizer.createStream()
    stream.acceptWaveform({ sampleRate, samples })
    recognizer.decode(stream)
    const result = recognizer.getResult(stream)
    return String(result?.text || '').trim()
  }

  // 一次性模式：跑完就退，给自检用
  if (args.wav) {
    try {
      const wave = readWavFile(args.wav)
      const startedAt = Date.now()
      const text = recognize(wave.samples, wave.sampleRate)
      emit({ id: 'wav', text, ms: Date.now() - startedAt })
      process.exit(0)
    } catch (error) {
      emit({ id: 'wav', error: String(error?.message || error) })
      process.exit(5)
    }
  }

  emit({ id: 'boot', ok: true, pid: process.pid, sherpa: String(sherpa.version || '') })

  let idleTimer = null
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    // 长时间不说话的宿主自己退出，别让几十兆模型一直挂在内存里
    idleTimer = setTimeout(() => process.exit(0), Math.max(30_000, args.idleMs))
    idleTimer.unref?.()
  }
  resetIdle()

  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
      if (!line) continue
      resetIdle()
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      const id = String(message?.id ?? '')
      try {
        const startedAt = Date.now()
        let text = ''
        if (message?.wav) {
          const wave = readWavFile(String(message.wav))
          text = recognize(wave.samples, wave.sampleRate)
        } else {
          const samples = pcmFromBase64(message?.pcm)
          if (!samples.length) throw new Error('没有收到音频数据')
          text = recognize(samples, 16000)
        }
        emit({ id, text, ms: Date.now() - startedAt })
      } catch (error) {
        emit({ id, error: String(error?.message || error) })
      }
    }
  })
  process.stdin.on('end', () => process.exit(0))
  process.on('SIGTERM', () => process.exit(0))
}

main()
