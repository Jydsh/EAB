/**
 * 电脑接管「看一眼」（computer action=observe）。
 *
 * 主模型不看图：聊天链路里 role:'tool' 的消息不能带图，本机跑的 35B 也是纯文本模型。
 * 所以截图在服务端一次性交给视觉模型转成「界面 + 元素 + 坐标 + 建议」的纯文本，
 * 主模型只读文本再决定下一步 axInvoke 还是坐标点击。
 *
 * 视觉模型跟着模型路由走，但不能只认一条路由：本地推理服务可能没编 vision encoder
 * （llama.cpp 会直接 400），路由绑错模型时整条接管链就断了。所以按
 * chat.vision → kb.ocr → 所有权能带 vision 的模型 依次试，谁先能读出字就用谁。
 */
import { callModel, type ChatMessage } from '../llm.js'
import { listModelCapabilities, resolveModelForPurpose } from '../model/model-registry.js'
import { listPluginModels } from '../plugin/plugin-models.js'
import type { Db } from '@eab/storage'

export interface DesktopObservation {
  /** 实际看图的模型，便于排查「同一个界面为什么描述不一样」。 */
  readonly modelId: string
  readonly modelName: string
  /** 结构化纯文本：界面 / 前台窗口 / 元素清单 / 建议。 */
  readonly text: string
  /** 截图实际像素尺寸，元素坐标以此为准。 */
  readonly width: number
  readonly height: number
  /** 前几个候选失败时的原因，成功时为空。 */
  readonly skipped?: readonly string[]
}

export interface DesktopObservationUnavailable {
  readonly unavailable: string
}

/** 一次最多试几个候选：每个最多 25s，串行太久会把用户等穿。 */
const MAX_VISION_CANDIDATES = 4
/** 单次视觉调用上限：超过就换下一个，别让「看一眼」变成等两分钟。 */
const VISION_TIMEOUT_MS = 25_000
/** 失败过的模型进冷却：本机没编 vision encoder 这类错误 10 分钟内不会自己好。 */
const VISION_COOLDOWN_MS = 10 * 60_000
const visionCooldown = new Map<string, number>()

function observeSystemPrompt(width: number, height: number): string {
  return [
    '你是 Windows 桌面界面观察器。输入是一张当前屏幕截图，输出是给自动化程序读的界面描述。',
    '严格按下面格式输出纯文本，不要 Markdown 代码块，不要额外解释：',
    '界面：<一句话说明这是什么界面、正在做什么>',
    '前台窗口：<标题栏文字；看不到就写“未知”>',
    `可交互元素（坐标为元素中心点，单位像素；画面 ${width}x${height}，原点在左上角）：`,
    '1. [类型] "可见文字" @ (x,y)',
    '…最多 24 条，按从上到下、从左到右排序，只写真的看得见的元素。',
    '建议：<下一步最可能要点哪里，一句话>',
    '规则：坐标必须落在画面范围内；被遮挡或看不清的不要编号；文字原样抄写不要翻译；不确定就不要写。',
  ].join('\n')
}

interface VisionCandidate {
  readonly id: string
  readonly name: string
}

function visionCandidates(db: Db, companyId: string, userId?: string): VisionCandidate[] {
  const out: VisionCandidate[] = []
  const seen = new Set<string>()
  const push = (model: { id?: string; name?: string } | null | undefined): void => {
    if (!model?.id || seen.has(model.id)) return
    seen.add(model.id)
    out.push({ id: model.id, name: String(model.name || model.id) })
  }
  push(resolveModelForPurpose(db, companyId, 'chat.vision'))
  push(resolveModelForPurpose(db, companyId, 'kb.ocr'))
  for (const model of listModelCapabilities(db, companyId)) {
    if (!Array.isArray(model.capabilities) || !model.capabilities.includes('vision')) continue
    push(model)
  }
  // 插件模型（Kilo / 本地网关）不在 models 表里，但同样是可调用候选；声明 vision 的排在后面兜底。
  try {
    for (const model of listPluginModels(companyId, userId)) {
      if (!Array.isArray(model.capabilities) || !model.capabilities.includes('vision')) continue
      push(model)
    }
  } catch {
    // 插件宿主没就绪时忽略，只用库里的模型。
  }
  return out
}

export async function observeDesktopScreenshot(
  db: Db,
  dbPath: string,
  companyId: string,
  png: Buffer,
  options: { width: number; height: number; userId?: string },
): Promise<DesktopObservation | DesktopObservationUnavailable> {
  const candidates = visionCandidates(db, companyId, options.userId)
  const now = Date.now()
  const usable = candidates.filter((model) => (visionCooldown.get(model.id) ?? 0) <= now)
  if (usable.length === 0) {
    return {
      unavailable: candidates.length === 0
        ? '没有配置能看图的模型（模型路由 chat.vision / kb.ocr 都为空，也没有任何模型声明 vision 能力）。'
        : '能看图的模型刚刚都读不出图，正在冷却（10 分钟内不再重试）。',
    }
  }
  const width = Math.max(1, Math.round(options.width || 0))
  const height = Math.max(1, Math.round(options.height || 0))
  const messages: ChatMessage[] = [
    { role: 'system', content: observeSystemPrompt(width, height) },
    {
      role: 'user',
      content: [
        { type: 'text', text: '请描述这张 Windows 桌面截图，按约定格式输出。' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
      ],
    },
  ]
  const skipped: string[] = []
  for (const model of usable.slice(0, MAX_VISION_CANDIDATES)) {
    try {
      const result = await callModel(db, dbPath, companyId, model.id, messages, 1400, {
        timeoutMs: VISION_TIMEOUT_MS,
      })
      const text = String(result?.text || '').trim()
      if (!text) {
        skipped.push(`${model.name}：没有返回内容`)
        continue
      }
      return {
        modelId: model.id,
        modelName: model.name,
        text,
        width,
        height,
        ...(skipped.length ? { skipped } : {}),
      }
    } catch (err) {
      // 常见原因：本地 llama.cpp 没编 vision encoder（HTTP 400）、上游限流、超时。换下一个模型继续。
      const reason = String((err as Error)?.message || err).slice(0, 160)
      skipped.push(`${model.name}：${reason}`)
      visionCooldown.set(model.id, Date.now() + VISION_COOLDOWN_MS)
    }
  }
  return {
    unavailable:
      '能看图的模型这次都没读出来（已退回系统控件树）：'
      + skipped.join('；').slice(0, 400),
  }
}

/** axSnapshot 返回的元素（只声明用到的字段，桌面端多给的字段一律忽略）。 */
export interface UiSnapshotElement {
  readonly ref?: string
  readonly type?: string
  readonly name?: string
  readonly value?: unknown
  readonly focusable?: boolean
  readonly patterns?: string
  readonly className?: string
  readonly bounds?: {
    readonly x?: number
    readonly y?: number
    readonly width?: number
    readonly height?: number
  } | null
}

export interface UiSnapshotPayload {
  readonly title?: string
  readonly count?: number
  readonly truncated?: boolean
  readonly elements?: readonly UiSnapshotElement[]
}

function clip(text: string, max: number): string {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

// 正文类内容保留换行（段落结构对读文档有用），只压掉行内多余空白。
function clipBody(text: string, max: number): string {
  const trimmed = text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim()
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

/**
 * 把 axSnapshot 的元素树压成主模型能直接读的紧凑文本。
 *
 * 视觉模型不可用时这是 observe 的兜底：UIA 不依赖任何模型能力，
 * 只靠辅助功能树就能拿到「有哪些控件、叫什么、中心点在哪」，模型照着 ref 点即可。
 */
export function renderUiSnapshotText(
  payload: UiSnapshotPayload,
  limit = 60,
): { text: string; interactive: number; labels: number } {
  const elements = Array.isArray(payload.elements) ? payload.elements : []
  const title = clip(String(payload.title || ''), 80)
  const interactive: string[] = []
  const labels: string[] = []
  for (const element of elements) {
    const ref = String(element?.ref || '').trim()
    if (!ref) continue
    const type = clip(String(element?.type || ''), 24) || '控件'
    const infoText = String(element?.name || '')
    // 编辑区/文档区的正文常常整段挂在 name 上（Win11 记事本就是这样），这类元素不能按 40 字截断。
    const editLike = /^(Document|Edit|Text)$/.test(type)
      || /^(Edit|RichEdit|RICHEDIT\d|Scintilla)/i.test(String(element?.className || ''))
      || infoText.length > 200
    const name = editLike ? clipBody(infoText, 400) : clip(infoText, 40)
    const value = element?.value === null || element?.value === undefined
      ? ''
      : editLike
        ? clipBody(String(element.value), 400)
        : clip(String(element.value), 60)
    const bounds = element?.bounds
    const width = Number(bounds?.width) || 0
    const height = Number(bounds?.height) || 0
    const at = width > 0 && height > 0
      ? ` @ (${Math.round((Number(bounds?.x) || 0) + width / 2)},${Math.round((Number(bounds?.y) || 0) + height / 2)})`
      : ''
    if (!name && !value && !at) continue
    const label = name ? `“${name}”` : '（无名称）'
    const valueText = value ? ` = ${value}` : ''
    const focusable = element?.focusable === true
    const action = focusable || String(element?.patterns || '').length > 0
    if (action) {
      interactive.push(`${ref} [${type}] ${label}${valueText}${at}`)
    } else if (name || value) {
      labels.push(`${ref} [${type}] ${label}${valueText}`)
    }
    if (interactive.length + labels.length >= limit * 2) break
  }
  const lines: string[] = []
  lines.push(`界面：${title || '当前前台窗口'}`)
  const total = Number(payload.count) || elements.length
  lines.push(`元素：读到 ${total} 个${payload.truncated ? '（已截断，只列前一部分）' : ''}`)
  if (interactive.length) {
    lines.push('可交互元素（知道名字可先用 axFind 精确定位；ref 也可直接传给 axInvoke / axSetValue / axFocus；坐标为元素中心点）：')
    for (const line of interactive.slice(0, limit)) lines.push(`- ${line}`)
  }
  if (labels.length) {
    lines.push('界面上的文字/内容：')
    for (const line of labels.slice(0, limit)) lines.push(`- ${line}`)
  }
  if (!interactive.length && labels.length) {
    // 自绘或 UIA 不完整的窗口（记事本、部分自研客户端）没有任何可点控件，只能走键盘。
    lines.push('这个窗口没有可点的控件：内容直接读上面的文字，输入用 action=type（可带 target 指定窗口），不要用坐标盲点。')
  }
  if (!interactive.length && !labels.length) {
    lines.push('这个窗口没有暴露可读的控件。换用 windows 列出窗口，或让用户把目标窗口切到前台。')
  }
  return { text: lines.join('\n'), interactive: interactive.length, labels: labels.length }
}
