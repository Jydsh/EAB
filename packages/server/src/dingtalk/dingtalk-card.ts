/**
 * 钉钉 AI 卡片流。
 *
 * 和 dsh-im 的钉钉会话保持一致：一条回复只创建一个卡片实例，
 * 先投递「正在思考…」，之后按增量节流把同一张卡片的 msgContent
 * 持续替换成最新进度，最后 isFinalize 收口成完整回答。
 *
 * 卡片模板使用 dsh-im 的共享模板，不需要给每个机器人单独建模板。
 * 该模板的 msgContent 是钉钉原生流式组件，客户端会在流式正文末尾自带
 * 转圈加载动效；这是私聊回复默认走这条链路的原因（A2UI 卡没有这个 widget）。
 * 任何一步失败都只返回 false，由调用方回退到普通文字消息或 A2UI 卡，保证机器人仍可用。
 */
import { randomUUID } from 'node:crypto'
import { chartCatalogForChannel } from '@eab/domain'
import { getBackendRuntime } from '../backends/runtime.js'
import { parseDingTalkChartPartials, parseDingTalkChartRenders, type DingTalkA2UIChart } from './dingtalk-chart.js'

const DINGTALK_API = 'https://api.dingtalk.com'
const DINGTALK_CHART_HINT = chartCatalogForChannel('dingtalk').map((item) => item.name).join('、')
const AI_CARD_TEMPLATE_ID = '02fcf2f4-5e02-4a85-b672-46d1f715543e.schema'
/**
 * 流式刷新策略：
 * - 两次请求之间至少隔 UPDATE_INTERVAL_MS，避免钉钉接口被高频调用；
 * - 新增正文不足 MIN_UPDATE_CHARS 时先攒着，最长等 MAX_UPDATE_WAIT_MS 再发；
 * - 这三个值都可用环境变量回退/调整，效果不好时不用改代码。
 */
const DEFAULT_UPDATE_INTERVAL_MS = 150
const DEFAULT_MIN_UPDATE_CHARS = 15
const DEFAULT_MAX_UPDATE_WAIT_MS = 300

function envNonNegativeInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

const UPDATE_INTERVAL_MS = envNonNegativeInt('EAB_DINGTALK_STREAM_INTERVAL_MS', DEFAULT_UPDATE_INTERVAL_MS)
const MIN_UPDATE_CHARS = envNonNegativeInt('EAB_DINGTALK_STREAM_MIN_CHARS', DEFAULT_MIN_UPDATE_CHARS)
const MAX_UPDATE_WAIT_MS = envNonNegativeInt('EAB_DINGTALK_STREAM_MAX_WAIT_MS', DEFAULT_MAX_UPDATE_WAIT_MS)
const A2UI_DELTA_UPDATES = process.env.EAB_DINGTALK_A2UI_DELTA !== '0'
const REQUEST_TIMEOUT_MS = 15_000
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000

const tokenCache = new Map<string, { token: string; expiresAt: number }>()
const tokenRequests = new Map<string, Promise<string>>()
const SHARED_TOKEN_KEY_PREFIX = 'dingtalk:access-token:'

class DingTalkHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code = '',
    readonly errorMsg = '',
  ) {
    super(message)
    this.name = 'DingTalkHttpError'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function nonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 流式 chunk 可能在 emoji/生僻字代理对中间切开，临时留下孤立代理字符；
 * JSON.stringify 会把它写成 \ud83d 这类转义，部分服务端会以 Unicode 非法
 * 直接返回 param.invalid。卡片侧统一剔除孤立代理，等下一帧补齐。
 */
function sanitizeLoneSurrogates(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '',
  )
}

function parseBody(text: string): Record<string, unknown> {
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function requestJson(
  url: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: options.method ?? 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.token ? { 'x-acs-dingtalk-access-token': options.token } : {}),
    },
    body: JSON.stringify(options.body ?? {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const text = await response.text().catch(() => '')
  const body = parseBody(text)
  const code = nonEmpty(body.code)
  const errorMsg = nonEmpty(body.errorMsg)
  const bodyMessage = nonEmpty(body.message)
  // 钉钉 A2UI 的 400 通常只给 code=param.invalid，真正非法字段/消息在
  // 动态 errorMsg 里；旧实现只取 message/code，导致现场只剩一句“参数非法”。
  const reason = [errorMsg, bodyMessage].find((value) => value && value !== code) || ''
  const detail = reason || code || text.slice(0, 200) || '未知错误'
  if (!response.ok) {
    throw new DingTalkHttpError(
      `钉钉卡片接口 HTTP ${response.status}：${code && code !== detail ? `${code}：${detail}` : detail}`,
      response.status,
      code,
      errorMsg,
    )
  }
  if (body.success === false) {
    throw new Error(`钉钉卡片接口拒绝了请求：${code && code !== detail ? `${code}：${detail}` : detail}`)
  }
  return body
}

export async function dingTalkAccessToken(appId: string, appSecret: string): Promise<string> {
  const cached = tokenCache.get(appId)
  if (cached && cached.expiresAt > Date.now()) return cached.token

  const shared = getBackendRuntime()?.cache
  if (shared) {
    try {
      const remote = await shared.get<{ token: string; expiresAt: number }>(`${SHARED_TOKEN_KEY_PREFIX}${appId}`)
      if (remote && remote.expiresAt > Date.now()) {
        tokenCache.set(appId, remote)
        return remote.token
      }
    } catch {
      // 缓存读失败不影响拿新 token
    }
  }

  const inFlight = tokenRequests.get(appId)
  if (inFlight) return inFlight

  const request = (async () => {
    const body = await requestJson(`${DINGTALK_API}/v1.0/oauth2/accessToken`, {
      body: { appKey: appId, appSecret },
    })
    const token = nonEmpty(body.accessToken)
    if (!token) throw new Error('钉钉没有返回 accessToken')
    const expireIn = Number(body.expireIn ?? body.expiresIn)
    const expiresInMs = Number.isFinite(expireIn) && expireIn > 0 ? expireIn * 1000 : 7_200_000
    const record = {
      token,
      expiresAt: Date.now() + Math.max(60_000, expiresInMs - TOKEN_REFRESH_MARGIN_MS),
    }
    tokenCache.set(appId, record)
    if (shared) {
      const ttl = Math.max(1, Math.floor((record.expiresAt - Date.now()) / 1000))
      try {
        await shared.set(`${SHARED_TOKEN_KEY_PREFIX}${appId}`, record, ttl)
      } catch {
        // 缓存写失败不影响本轮回复
      }
    }
    return token
  })()
  tokenRequests.set(appId, request)
  try {
    return await request
  } finally {
    tokenRequests.delete(appId)
  }
}

/** 钉钉卡片的正文区在手机上约为 330px；超过这个宽度的表格会被裁掉。 */
const MAX_MARKDOWN_TABLE_WIDTH = 330

function tableTextWidth(value: string): number {
  let units = 0
  // 粗略按“中文 2 个字符宽、英文/数字 1 个字符宽”估算，宁可提前转列表，也不要让手机端裁列。
  for (const char of value.replace(/<[^>]*>/g, '')) {
    units += /[\u3000-\u9fff\uff00-\uffef]/.test(char) ? 2 : 1
  }
  return units
}

function markdownTableWidth(header: string[], rows: string[][]): number {
  const columns = Math.max(header.length, ...rows.map((row) => row.length))
  let units = 0
  for (let column = 0; column < columns; column += 1) {
    const cells = [header[column] ?? '', ...rows.map((row) => row[column] ?? '')]
    units += Math.max(...cells.map(tableTextWidth))
  }
  return units * 8.5 + columns * 24
}

/** 只把“手机宽度放不下”的表格拆成竖排列表；短表格继续保留 Markdown 表格。 */
export function flattenMarkdownTables(value: string): string {
  const lines = String(value ?? '').replace(/\r\n?/g, '\n').split('\n')
  const output: string[] = []
  let inFence = false
  let index = 0

  const cellsOf = (line: string): string[] =>
    line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())

  const isSeparator = (cells: string[]): boolean =>
    cells.length >= 2 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, '')))

  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      output.push(line)
      index += 1
      continue
    }
    if (inFence) {
      output.push(line)
      index += 1
      continue
    }

    const header = cellsOf(line)
    const separator = lines[index + 1] ? cellsOf(lines[index + 1] ?? '') : []
    if (header.length >= 2 && line.includes('|') && isSeparator(separator)) {
      const rows: string[][] = []
      let rowIndex = index + 2
      while (rowIndex < lines.length && (lines[rowIndex] ?? '').includes('|')) {
        const row = cellsOf(lines[rowIndex] ?? '')
        if (row.length < 2 || isSeparator(row)) break
        rows.push(row)
        rowIndex += 1
      }

      if (markdownTableWidth(header, rows) <= MAX_MARKDOWN_TABLE_WIDTH) {
        output.push(...lines.slice(index, rowIndex))
        index = rowIndex
        continue
      }

      output.push(`**${header[0] || '列表'}**`)
      for (const row of rows) {
        const tail = row
          .slice(1)
          .map((cell, cellIndex) => {
            const label = header[cellIndex + 1]
            return label ? `${label}：${cell}` : cell
          })
          .filter(Boolean)
        output.push(`- ${row[0] || ''}${tail.length > 0 ? ` · ${tail.join(' · ')}` : ''}`)
      }
      index = rowIndex
      continue
    }

    output.push(line)
    index += 1
  }

  return output.join('\n')
}

/** 每行之间补 <br>，让钉钉卡片按聊天文本的换行习惯渲染。 */
export function normalizeCardMarkdown(value: string): string {
  const text = flattenMarkdownTables(String(value ?? ''))
  const lines = text.split('\n')
  let inCodeBlock = false
  return lines
    .map((line, index) => {
      const fenced = /^\s{0,3}```/.test(line)
      const currentInCodeBlock = inCodeBlock
      if (fenced) inCodeBlock = !inCodeBlock
      if (index === lines.length - 1) return line
      if (currentInCodeBlock || fenced || inCodeBlock || !line || !lines[index + 1]) return `${line}\n`
      if (/^\s{0,3}(?:[-*+] |\d+[.)] |#{1,6} |\||> )/.test(lines[index + 1])) return `${line}\n`
      return `${line}<br>`
    })
    .join('')
}

function cardData(
  text: string,
  flowStatus: '2' | '3' | '5',
  conversationSummary?: string,
): Record<string, unknown> {
  const cardParamMap: Record<string, string> = {
    flowStatus,
    msgContent: normalizeCardMarkdown(text),
    staticMsgContent: '',
    sys_full_json_obj: JSON.stringify({ order: ['msgContent'] }),
    config: JSON.stringify({ autoLayout: true }),
  }
  // 旧模板的会话列表摘要只能在发送时通过这个特殊 key 写入；
  // 收口时再带上回答正文，外层摘要就会从用户问题切成机器人回复。
  if (conversationSummary) {
    const summary = dingTalkConversationSummary(conversationSummary)
    cardParamMap.sys_lastMessageI18n = JSON.stringify({ zh_CN: summary, en_US: summary })
  }
  return { cardParamMap }
}

export interface DingTalkToolRecord {
  id: string
  name: string
  toolId?: string
  args?: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  summary?: string
  durationMs?: number
}

export interface DingTalkCardProgress {
  answer: string
  reasoning: string
  tool: string
  thinkingDone?: boolean
  /** 本次回复已经调用过的工具；旧模板卡用它保持“工具调用中”状态，避免工具结束后又跳回“思考中”。 */
  tools?: string[]
  toolDetails?: DingTalkToolRecord[]
}

function previewLine(text: string, maxLength = 120): string {
  const lines = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const first = lines[0] ?? ''
  if (!first) return ''
  // 首行已经是完整句子就不再并下一行；只有短碎片才并上下一句。
  const completeSentence = /[。！？!?]$/.test(first)
  const normalized = !completeSentence && first.length < 24 && lines[1] ? `${first} ${lines[1]}` : first
  if (normalized.length <= maxLength) return normalized
  // 按 Unicode 码点截断，避免从代理对中间切开后给钉钉传非法字符。
  return `${Array.from(normalized.slice(0, maxLength * 2)).slice(0, maxLength).join('')}…`
}

/**
 * 流式思考预览取最新一段：长段落没有换行时，首行摘要会一直停在开头，
 * 看起来像思考卡住了。这里与网页 livePreview 保持一致，思考结束后再收回首行摘要。
 */
function livePreviewLine(text: string, maxLength = 96): string {
  const normalized = sanitizeLoneSurrogates(String(text ?? ''))
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) return ''
  if (normalized.length <= maxLength) return normalized
  // 先裁到尾部两倍窗口，再按码点取最后 N 个，防止 slice 切在 emoji 代理对中间。
  const tail = normalized.slice(-maxLength * 2)
  return `…${Array.from(tail).slice(-maxLength).join('').trimStart()}`
}

function thinkingDuration(ms: number | undefined): string {
  const seconds = Math.max(0.1, (Number(ms) || 0) / 1000)
  return `${seconds.toFixed(1)}s`
}

function compactDuration(ms: number | undefined): string {
  if (!ms || ms < 0) return ''
  return ms < 1000 ? `${Math.max(1, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`
}

function formatDuration(ms: number | undefined): string {
  const value = compactDuration(ms)
  return value ? ` · ${value}` : ''
}

function richThinkingTitle(thinkingDone: boolean, thinkingMs?: number): string {
  // 与网页端保持一致：思考入口带 ✦，工具入口带圆点；图标必须进入数据字符串，
  // 否则真机上又变成没有前缀的纯文字。
  if (!thinkingDone) return '✦ 思考中'
  return thinkingMs && thinkingMs > 0 ? `✦ 已思考 ${thinkingDuration(thinkingMs)}` : '✦ 思考'
}

/**
 * 思考与工具合成一行入口：钉钉上它们本来就是同一条过程链。
 * 思考还在跑时只报“思考中”；工具在跑时补一句当前状态；收口后给“已思考 X · N 个工具”。
 */
function richProcessTitle(opts: {
  thinkingDone: boolean
  thinkingMs?: number
  hasThinking: boolean
  hasTools: boolean
  toolRunning: boolean
  toolCount: number
}): string {
  const parts: string[] = []
  if (!opts.thinkingDone) {
    parts.push('✦ 思考中')
  } else if (opts.hasThinking) {
    parts.push(richThinkingTitle(true, opts.thinkingMs))
  }
  if (opts.hasTools) {
    parts.push(opts.toolRunning
      ? '工具调用中'
      : `${Math.max(1, opts.toolCount)} 个工具`)
  }
  if (parts.length === 0) return '✦ 思考'
  if (!opts.hasThinking && opts.hasTools) return `• ${parts.join(' · ')}`
  return parts.join(' · ')
}

/**
 * 收起态只允许一行：图标、标题和首句摘要进入同一个 Text 的数据。
 * 右侧箭头由独立的 Text 组件承载，避免 maxLine=1 省略预览时把箭头一起吃掉。
 */
function richPanelHeader(title: string, preview: string): string {
  return `${title}${preview ? ` · ${preview}` : ''}`
}

function compactValue(value: unknown, maxLength = 360): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (!text) return ''
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

function truncateUtf8(text: string, maxBytes: number): string {
  let result = ''
  let used = 0
  for (const char of text) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (used + bytes > maxBytes) break
    result += char
    used += bytes
  }
  return result
}

/**
 * 单段正文/思考只保留钉钉一次 update 能承载的体量。
 * 触发场景是模型偶发输出数 MB 的思维链或大表格，整条 updateDataModel
 * 会超过 256 KiB 被统一报 param.invalid；截断后仍保留开头和明确提示。
 */
function capCardText(text: string, maxBytes = CARD_TEXT_MAX_BYTES): string {
  const raw = sanitizeLoneSurrogates(String(text ?? ''))
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw
  const suffixBytes = Buffer.byteLength(CARD_TEXT_TRUNCATED, 'utf8')
  return `${truncateUtf8(raw, Math.max(0, maxBytes - suffixBytes)).trimEnd()}${CARD_TEXT_TRUNCATED}`
}

function a2uiMessagePath(message: string): string {
  try {
    const parsed = JSON.parse(message) as {
      updateDataModel?: { path?: unknown }
      updateComponents?: unknown
    }
    if (parsed.updateDataModel) return String(parsed.updateDataModel.path ?? '/')
    if (parsed.updateComponents) return '<components>'
    return '<unknown>'
  } catch {
    return '<unparseable>'
  }
}

function a2uiMessagesBytes(messages: string[]): number {
  return messages.reduce((total, message) => total + Buffer.byteLength(message, 'utf8'), 0)
}

/**
 * 钉钉一次 update 只接受 100 条消息、总计 256 KiB。把当前帧拆成多个请求，
 * 避免 24 块正文 + 澄清题组时被统一报 param.invalid；FINISH/FAILED 不拆分，
 * 终态由 putFinalStatus 的紧凑降级路径保证一次收口。
 */
function chunkA2uiMessages(
  messages: string[],
  maxMessages = A2UI_MAX_MESSAGES,
  maxBytes = A2UI_MAX_PAYLOAD_BYTES,
): string[][] {
  if (messages.length === 0) return []
  const chunks: string[][] = []
  let current: string[] = []
  let currentBytes = 0
  for (const message of messages) {
    const bytes = Buffer.byteLength(message, 'utf8')
    if (
      current.length > 0 &&
      (current.length + 1 > maxMessages || currentBytes + bytes > maxBytes)
    ) {
      chunks.push(current)
      current = []
      currentBytes = 0
    }
    current.push(message)
    currentBytes += bytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function richToolsMarkdown(details: DingTalkToolRecord[], tools: string[]): string {
  if (!details.length) {
    return tools.map((tool, index) => `${index + 1}. 🔧 **${tool}**`).join('\n')
  }
  return details
    .map((tool, index) => {
      // 只有执行中的工具才展开参数和中间结果；结束后只保留工具名和耗时，
      // 避免折叠区里堆满参数，把真正的回答正文挤下去。
      if (tool.status === 'running') {
        const args = tool.args && Object.keys(tool.args).length ? `\n   参数：${compactValue(tool.args)}` : ''
        const summary = tool.summary ? `\n   结果：${compactValue(tool.summary)}` : ''
        return `${index + 1}. **${tool.name}** · 执行中${args}${summary}`
      }
      const failed = tool.status === 'error' ? ' · 失败' : ''
      return `${index + 1}. **${tool.name}**${failed}${formatDuration(tool.durationMs)}`
    })
    .join('\n\n')
}

function richToolsPreview(
  details: DingTalkToolRecord[],
  tools: string[],
  active: boolean,
): string {
  const running = details.find((tool) => tool.status === 'running')
  if (running) return `${running.name} · 执行中`
  if (!details.length) {
    if (!tools.length) return ''
    return active ? `${tools.at(-1)} · 执行中` : `${tools.length} 个`
  }
  const failed = details.filter((tool) => tool.status === 'error').length
  if (details.length === 1) {
    const only = details[0]
    return `${only.name}${only.status === 'error' ? ' · 失败' : ''}${formatDuration(only.durationMs)}`
  }
  const totalMs = details.reduce((sum, tool) => sum + (Number(tool.durationMs) || 0), 0)
  return `${details.length} 个${failed > 0 ? ` · ${failed} 个失败` : ''}${totalMs > 0 ? ` · ${compactDuration(totalMs)}` : ''}`
}

function richHasTools(state: DingTalkRichCardState): boolean {
  return (state.tools ?? []).length > 0 || (state.toolDetails ?? []).length > 0
}

/** 只有真的有工具在跑时才显示“工具调用中”并保留流光；工具结束后切回“工具”。 */
function richToolRunning(state: DingTalkRichCardState): boolean {
  return (state.toolDetails ?? []).some((tool) => tool.status === 'running')
}

/**
 * “思考结束”只由正文开始或收口决定，不能因为出现工具就提前切成“已思考”。
 * 工具执行期间仍要显示“思考中”标题和下方一行推理摘要。
 */
function richThinkingDone(state: DingTalkRichCardState): boolean {
  return Boolean(state.thinkingDone)
}

/**
 * 会话列表外层摘要取机器人回复正文：建卡时先放中性品牌文案，
 * 收口时再把摘要替换成正文（旧模板走 sys_lastMessageI18n，A2UI 走场域信息更新）。
 * 只放正文，不带品牌前缀，和 Hermes 等插件在会话列表里的观感一致。
 */
export function dingTalkConversationSummary(text: string): string {
  const oneLine = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!oneLine) return 'EAB 企业智能助手'
  const limit = 60
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine
}

export function renderDingTalkProgressCard(progress: DingTalkCardProgress): string {
  // 旧模板卡只能显示一段 msgContent，不能做真正的折叠。
  // 思考标题只在正文开始/收口后切“已深度思考”；工具执行期间仍保持“正在思考中”。
  const blocks: string[] = []
  const usedTools = progress.tools ?? []
  const detailNames = (progress.toolDetails ?? []).map((tool) => tool.name).filter(Boolean)
  const toolNames = usedTools.length > 0 ? usedTools : detailNames
  const thinkingDone = Boolean(progress.thinkingDone)
  blocks.push(thinkingDone ? '**✦ 已深度思考**' : '**✦ 正在思考中…**')
  if (!thinkingDone) {
    const preview = livePreviewLine(progress.reasoning || '正在分析你的问题…', 90)
    if (preview) blocks.push(`> ${preview}`)
  }
  if (progress.tool) blocks.push(`**🛠️ 工具调用中…**\n_${progress.tool}_`)
  else if (toolNames.length > 0) blocks.push(`**🛠️ 工具调用中…**\n_${toolNames[toolNames.length - 1]}_`)
  if (progress.toolDetails?.length) blocks.push(richToolsMarkdown(progress.toolDetails, toolNames))
  if (progress.answer.trim()) blocks.push(progress.answer.trim())
  return blocks.join('\n\n')
}

export function renderDingTalkFinalCard(answer: string, _reasoning: string, _tools: string[]): string {
  // 旧模板卡不支持折叠面板：完成时用正文覆盖掉思考/工具，避免用户看到一大段过程。
  // 需要保留可展开过程时走 A2UI 卡片（见 DingTalkAICardStream）。
  return answer.trim() || '（本轮没有返回文字回答）'
}

/**
 * 一张卡片的生命周期：start → update* → finish。
 * update 是 latest-wins：模型连续吐 token 时只保留最后一帧，避免把钉钉接口打爆。
 */
export class DingTalkCardStream {
  private phase: 'idle' | 'active' | 'finishing' | 'finished' | 'failed' = 'idle'
  private cardInstanceId = ''
  private pendingText: string | null = null
  private pendingSince = 0
  private lastSentLength = 0
  private scheduled: NodeJS.Timeout | null = null
  private worker: Promise<void> | null = null
  private finishPromise: Promise<boolean> | null = null
  private closing = false
  private lastUpdateAt = 0

  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly userId: string,
    private readonly robotCode: string,
    private readonly logger: Pick<Console, 'warn'> = console,
  ) {}

  get providerMessageIds(): string[] {
    return this.cardInstanceId ? [this.cardInstanceId] : []
  }

  private async token(): Promise<string> {
    return dingTalkAccessToken(this.appId, this.appSecret)
  }

  /** 卡片接口偶发 403 是 token 传播延迟，和 dsh-im 一样退避 1 秒重试一次。 */
  private async cardRequest(
    path: string,
    options: { method?: string; token: string; body: unknown },
  ): Promise<Record<string, unknown>> {
    try {
      return await requestJson(`${DINGTALK_API}${path}`, options)
    } catch (error) {
      if (!(error instanceof DingTalkHttpError) || error.status !== 403) throw error
      await sleep(1_000)
      return requestJson(`${DINGTALK_API}${path}`, options)
    }
  }

  private async putStreaming(text: string, finalize: boolean, isError = false): Promise<void> {
    const token = await this.token()
    await this.cardRequest('/v1.0/card/streaming', {
      method: 'PUT',
      token,
      body: {
        outTrackId: this.cardInstanceId,
        guid: randomUUID(),
        key: 'msgContent',
        content: normalizeCardMarkdown(text).replace(/\n+$/, ''),
        isFull: true,
        isFinalize: finalize,
        isError,
      },
    })
  }

  private async putInstance(
    text: string,
    flowStatus: '2' | '3' | '5',
    conversationSummary?: string,
  ): Promise<void> {
    const token = await this.token()
    await this.cardRequest('/v1.0/card/instances', {
      method: 'PUT',
      token,
      body: {
        outTrackId: this.cardInstanceId,
        cardData: cardData(text, flowStatus, conversationSummary),
        cardUpdateOptions: { updateCardDataByKey: true },
      },
    })
  }

  /** 先建卡并投递，再启动同一条卡片的流式内容。返回 false 表示必须回退文字消息。 */
  async start(initialText: string, conversationSummary?: string): Promise<boolean> {
    if (this.phase !== 'idle') return false
    this.phase = 'idle' // 保持 idle 直到真正创建成功，避免半成品进入 active
    try {
      const token = await this.token()
      const cardInstanceId = `eab_${randomUUID()}`
      const robotCode = this.robotCode || this.appId
      const target = { userId: this.userId, robotCode }
      const summary = conversationSummary || 'EAB 企业智能助手'
      const created = await this.cardRequest('/v1.0/card/instances/createAndDeliver', {
        token,
        body: {
          outTrackId: cardInstanceId,
          userIdType: 1,
          openSpaceId: `dtv1.card//IM_ROBOT.${target.userId}`,
          imRobotOpenDeliverModel: {
            spaceType: 'IM_ROBOT',
            robotCode,
            extension: { dynamicSummary: 'true' },
          },
          cardTemplateId: AI_CARD_TEMPLATE_ID,
          cardData: cardData(initialText, '2'),
          callbackType: 'STREAM',
          // 旧模板无法在 update 里改 summary；会话列表用这个国际化摘要兜底，
          // 避免 create 时写死的「正在思考」一直留在外层。
          imRobotOpenSpaceModel: {
            supportForward: true,
            lastMessageI18n: { ZH_CN: summary, EN_US: summary },
          },
        },
      })

      const delivery = (created.result as { deliverResults?: Array<{ success?: boolean; errorMsg?: string }> } | undefined)
        ?.deliverResults?.[0]
      if (delivery && delivery.success === false) {
        throw new Error(delivery.errorMsg || '钉钉卡片没有投递成功')
      }

      this.cardInstanceId = cardInstanceId
      this.phase = 'active'
      this.lastUpdateAt = Date.now()
      this.lastSentLength = initialText.length
      try {
        await this.putStreaming(initialText, false)
      } catch (error) {
        // 卡片已经可见，createAndDeliver 里带了同一段思考文案；这里失败不影响后续 finish 原地替换。
        this.logger.warn?.('[eab] 钉钉卡片启动流失败：', (error as Error).message)
      }
      return true
    } catch (error) {
      this.phase = 'failed'
      this.logger.warn?.('[eab] 钉钉 AI 卡片创建失败，回退文字消息：', (error as Error).message)
      return false
    }
  }

  /**
   * 服务重启后复用已经投递到聊天里的旧模板卡。
   * 只在 idle 状态可用；失败时置 failed，由调用方决定是否回退新卡/文字消息。
   */
  async resume(outTrackId: string, initialText: string): Promise<boolean> {
    if (this.phase !== 'idle') return false
    const id = String(outTrackId ?? '').trim()
    if (!id) return false
    this.cardInstanceId = id
    this.phase = 'active'
    this.lastUpdateAt = Date.now()
    this.lastSentLength = initialText.length
    try {
      await this.putStreaming(initialText, false)
      return true
    } catch (error) {
      this.phase = 'failed'
      this.logger.warn?.('[eab] 钉钉旧卡片续用失败：', (error as Error).message)
      return false
    }
  }

  /** 旧模板卡续用失败时尽力把它收口，避免旧消息一直停在「处理中」。 */
  async closeAfterResumeFailure(outTrackId: string, text: string): Promise<boolean> {
    const id = String(outTrackId ?? '').trim()
    if (!id || this.phase === 'finished') return false
    this.cardInstanceId = id
    this.phase = 'failed'
    try {
      return await this.fail(text)
    } catch (error) {
      this.logger.warn('[eab] 钉钉旧卡片收口失败：', (error as Error).message)
      return false
    }
  }

  private schedule(): void {
    if (this.phase !== 'active' || this.worker || this.pendingText === null) return
    if (this.scheduled) {
      clearTimeout(this.scheduled)
      this.scheduled = null
    }
    const now = Date.now()
    const elapsed = now - this.lastUpdateAt
    const newChars = this.pendingText.length - this.lastSentLength
    const enoughChars = newChars >= MIN_UPDATE_CHARS
    const waitedEnough = this.pendingSince > 0 && now - this.pendingSince >= MAX_UPDATE_WAIT_MS
    if (!enoughChars && !waitedEnough) {
      const wait = Math.max(0, this.pendingSince + MAX_UPDATE_WAIT_MS - now)
      this.scheduled = setTimeout(() => {
        this.scheduled = null
        this.drain()
      }, wait)
      return
    }
    const delay = Math.max(0, UPDATE_INTERVAL_MS - elapsed)
    if (delay > 0) {
      this.scheduled = setTimeout(() => {
        this.scheduled = null
        this.drain()
      }, delay)
      return
    }
    this.drain()
  }

  private drain(): void {
    if (this.phase !== 'active' || this.worker || this.pendingText === null) return
    const text = this.pendingText
    this.pendingText = null
    this.pendingSince = 0
    this.worker = this.putStreaming(text, false)
      .then(() => {
        this.lastSentLength = text.length
        this.lastUpdateAt = Date.now()
      })
      .catch((error) => {
        if (this.phase !== 'active') return
        this.phase = 'failed'
        this.logger.warn?.('[eab] 钉钉卡片流更新失败：', (error as Error).message)
      })
      .finally(() => {
        this.worker = null
        if (this.phase === 'active' && this.pendingText !== null) this.schedule()
      })
  }

  /** 模型连续吐字时只保留最新一帧；phase 不对直接丢弃。 */
  update(text: string): void {
    if (this.phase !== 'active') return
    if (this.pendingText === text) return
    if (this.pendingText === null) this.pendingSince = Date.now()
    this.pendingText = text
    this.schedule()
  }

  async finish(finalText: string, conversationSummary?: string): Promise<boolean> {
    if (this.phase === 'finished') return true
    if (this.phase === 'finishing') return this.finishPromise ?? false
    if (this.phase !== 'active') return false

    this.phase = 'finishing'
    this.pendingText = null
    if (this.scheduled) {
      clearTimeout(this.scheduled)
      this.scheduled = null
    }
    const active = this.worker
    this.finishPromise = (async () => {
      if (active) await active
      if (this.phase !== 'finishing') return false
      try {
        await this.putStreaming(finalText, true)
        if (this.phase !== 'finishing') return false
        await this.putInstance(finalText, '3')
        // 会话列表摘要单独 best-effort：即使钉钉不接受 sys_lastMessageI18n，
        // 也不能让已经收口的卡片回退成文字消息。
        try {
          await this.putInstance(finalText, '3', conversationSummary ?? finalText)
        } catch (error) {
          this.logger.warn?.('[eab] 钉钉卡片更新外层摘要失败：', (error as Error).message)
        }
        this.phase = 'finished'
        return true
      } catch (error) {
        this.phase = 'failed'
        this.logger.warn?.('[eab] 钉钉卡片收口失败：', (error as Error).message)
        return false
      }
    })()
    return this.finishPromise
  }

  /** 异常退出时把卡片收成失败态，避免用户看到一张永远「思考中」的卡片。 */
  async fail(text: string): Promise<boolean> {
    if (this.phase === 'finished' || !this.cardInstanceId || this.closing) return false
    this.phase = 'failed'
    this.closing = true
    this.pendingText = null
    if (this.scheduled) {
      clearTimeout(this.scheduled)
      this.scheduled = null
    }
    if (this.worker) await this.worker.catch(() => undefined)
    const results = await Promise.allSettled([
      this.putStreaming(text, false, true),
      this.putInstance(text, '5'),
    ])
    this.closing = false
    return results.some((result) => result.status === 'fulfilled')
  }
}

const A2UI_CATALOG_ID = 'https://dingtalk.com/card/a2ui/catalogs/public/catalog.json'
const A2UI_SURFACE_PREFIX = 'eab_a2ui_surface_'
const A2UI_PERMISSION_COOLDOWN_MS = 5 * 60_000

// 应用没开通 AICard.Instance.Write 时，每次私聊都先撞一次 403 再等 1 秒重试，
// 用户会明显感觉机器人启动慢。这里做短时熔断，冷却期内直接走旧模板卡。
let a2uiDisabledUntil = 0

const A2UI_STATUS = {
  // PROCESSING 只用于创建首帧；卡片已经存在后继续推内容必须切到 INPUTTING。
  // 官方“机器人更新卡片”文档：PROCESSING=处理中（创建时用），INPUTTING=输入中（流式内容产出）。
  processing: 'PROCESSING',
  inputting: 'INPUTTING',
  // 官方 JSON 卡文档的终态枚举名是 FINISH（不是 FINISHED）。
  finished: 'FINISH',
  failed: 'FAILED',
} as const

/** 活跃帧的 flowStatus：都表示卡片仍在进行中。 */
function isActiveFlowStatus(status: string): boolean {
  return status === A2UI_STATUS.processing || status === A2UI_STATUS.inputting
}

/**
 * 进程内仍在活跃态的 A2UI 卡：创建/续用成功时登记，收口后移除。
 *
 * 真机验证（2026-12-05）：卡片一旦被 FINISH/FAILED 收口，之后所有 INPUTTING
 * 更新都会被 400 param.invalid 拒绝，卡片永久停在那一刻。所以“顺手发一帧”
 * 的动作（面板切换、退出告示）都必须先看相位：活跃态用 INPUTTING，终态才用 FINISH。
 */
const liveA2UICards = new Map<string, DingTalkAICardStream>()
/** 本进程内已收口的卡：只有确定收口过才敢发 FINISH，未知一律按活跃处理（发 FINISH 会锁死卡）。 */
const closedA2UICards = new Set<string>()
/**
 * 就地收口、但仍保持 PROCESSING 的卡：普通回合收口不再发 FINISH，
 * 这样用户点“思考与工具”还能展开看过程；面板切换按 PROCESSING 更新即可。
 */
const settledA2UICards = new Set<string>()

function registerLiveA2UICard(id: string, card: DingTalkAICardStream): void {
  if (!id) return
  liveA2UICards.set(id, card)
  closedA2UICards.delete(id)
}

function unregisterLiveA2UICard(id: string): void {
  if (!id) return
  liveA2UICards.delete(id)
  closedA2UICards.add(id)
}

/**
 * 进程正常退出前，给仍在活跃的卡发一帧“服务正在重启”。
 * 只改正文、仍是 INPUTTING，重启后可以在同一张卡里继续写。
 */
export async function pingLiveDingTalkCards(text: string): Promise<number> {
  let pinged = 0
  for (const card of liveA2UICards.values()) {
    try {
      if (await card.pingActive(text)) pinged += 1
    } catch {
      // 退出路径上任何失败都不该影响进程收尾。
    }
  }
  return pinged
}

// 钉钉一次 A2UI update 最多接受 100 条 a2uiMessages，超出统一报 param.invalid。
const A2UI_MAX_MESSAGES = 95
// 官方限制总请求体不超过 256 KiB；留出协议字段与重试余量，单条消息再单独设上限。
const A2UI_MAX_PAYLOAD_BYTES = 192 * 1024
const A2UI_MAX_MESSAGE_BYTES = 128 * 1024
// 卡片不是全文阅读器；单段正文/思考过大时截断，避免一条 updateDataModel
// 就把整个请求顶到 256 KiB 上限。完整内容仍在网页工作台。
const CARD_TEXT_MAX_BYTES = Math.min(56 * 1024, A2UI_MAX_MESSAGE_BYTES - 8 * 1024)
const CARD_TEXT_TRUNCATED = '\n\n…（内容过长，卡片仅显示前 56 KB，完整内容请在工作台查看）'
// 建卡后立刻刷新可能撞上卡片尚未就绪；失败后按退避重试，覆盖官方示例
// “创建后等待 3 秒再更新”的就绪窗口，连续 4 次仍失败才判死。
const A2UI_RETRY_DELAYS_MS = [200, 900, 2000] as const
const A2UI_MAX_UPDATE_FAILURES = A2UI_RETRY_DELAYS_MS.length + 1

/**
 * 澄清按钮的卡片归属。按钮事件里的 context 可能因客户端实现差异丢失，
 * 回调时用 outTrackId 反查会话和选项作为兜底；只保留最近少量卡片。
 */
const clarifyCardStates = new Map<string, DingTalkClarifyState>()
/**
 * 已消费完的模型选择卡。即使钉钉侧旧卡没被成功收口，用户再点同一张卡
 * 也不能重新触发 Agent 回合、又冒出一条独立消息。
 */
const consumedClarifyCards = new Set<string>()

/** 卡片状态持久化接口；测试/未配置时只用进程内 Map。 */
export interface DingTalkClarifyCardStore {
  load(outTrackId: string): DingTalkClarifyState | null
  save(outTrackId: string, state: DingTalkClarifyState): void
  remove?(outTrackId: string): void
}

let clarifyCardStore: DingTalkClarifyCardStore | null = null

export function configureDingTalkClarifyCardStore(store: DingTalkClarifyCardStore | null): void {
  clarifyCardStore = store
}

function normalizeClarifyKind(kind: unknown): DingTalkClarifyKind {
  return kind === 'multiple' || kind === 'text' ? kind : 'single'
}

function cloneClarifyState(clarify: DingTalkClarifyState): DingTalkClarifyState {
  const questions = (clarify.questions ?? []).map((question) => ({
    id: String(question.id ?? ''),
    question: String(question.question ?? ''),
    options: (question.options ?? []).slice(0, MAX_CLARIFY_CARD_OPTIONS).map((option) => ({
      id: String(option.id ?? ''),
      label: String(option.label ?? ''),
      description: String(option.description ?? ''),
    })),
    kind: normalizeClarifyKind(question.kind),
    placeholder: String(question.placeholder ?? ''),
    allowCustom: question.allowCustom === undefined ? true : Boolean(question.allowCustom),
  }))
  const answers: Record<string, DingTalkClarifyAnswer> = {}
  for (const [key, answer] of Object.entries(clarify.answers ?? {})) {
    const blanks = (answer?.blanks ?? []).map((value) => String(value))
    answers[key] = {
      selected: (answer?.selected ?? []).map((value) => String(value)),
      text: String(answer?.text ?? ''),
      ...(blanks.length > 0 ? { blanks } : {}),
    }
  }
  return {
    sessionId: String(clarify.sessionId ?? ''),
    question: String(clarify.question ?? ''),
    options: (clarify.options ?? []).slice(0, MAX_CLARIFY_CARD_OPTIONS).map((option) => ({
      id: String(option.id ?? ''),
      label: String(option.label ?? ''),
      description: String(option.description ?? ''),
    })),
    kind: normalizeClarifyKind(clarify.kind),
    placeholder: String(clarify.placeholder ?? ''),
    allowCustom: Boolean(clarify.allowCustom),
    flowId: String(clarify.flowId ?? ''),
    step: Number(clarify.step ?? 1) || 1,
    messageId: String(clarify.messageId ?? ''),
    ...(questions.length > 0 ? { questions } : {}),
    ...(Object.keys(answers).length > 0 ? { answers } : {}),
    index: Math.max(0, Math.trunc(Number(clarify.index ?? 0) || 0)),
    ...(clarify.origin === 'model-picker' ? { origin: 'model-picker' as const } : {}),
    ...(clarify.badge !== undefined ? { badge: String(clarify.badge) } : {}),
    ...(clarify.hint !== undefined ? { hint: String(clarify.hint) } : {}),
  }
}

function rememberClarifyCard(outTrackId: string, clarify: DingTalkClarifyState | null | undefined): void {
  if (!outTrackId || !clarify) return
  const state = cloneClarifyState(clarify)
  clarifyCardStates.set(outTrackId, state)
  try {
    clarifyCardStore?.save(outTrackId, state)
  } catch (error) {
    console.warn('[eab] 钉钉澄清卡状态持久化失败：', error)
  }
  while (clarifyCardStates.size > 200) {
    const oldest = clarifyCardStates.keys().next().value
    if (!oldest) break
    clarifyCardStates.delete(oldest)
  }
}

/**
 * 建卡后立即登记澄清状态。
 *
 * `finish()` 在带澄清时会自动登记，但如果首次更新失败、卡片选项已经可见，
 * 用户仍然能点；这里显式登记一次，保证回调不依赖 finish 是否成功。
 */
export function registerDingTalkClarifyCard(
  outTrackId: string,
  clarify: DingTalkClarifyState | null | undefined,
): void {
  rememberClarifyCard(String(outTrackId ?? '').trim(), clarify)
}

function readClarifyCardState(outTrackId: string): DingTalkClarifyState | null {
  const cached = clarifyCardStates.get(outTrackId)
  if (cached) return cloneClarifyState(cached)
  if (!clarifyCardStore) return null
  try {
    const loaded = clarifyCardStore.load(outTrackId)
    if (!loaded) return null
    const state = cloneClarifyState(loaded)
    clarifyCardStates.set(outTrackId, state)
    return cloneClarifyState(state)
  } catch (error) {
    console.warn('[eab] 钉钉澄清卡状态读取失败：', error)
    return null
  }
}

export function dingTalkClarifyCardState(outTrackId: string): DingTalkClarifyState | null {
  return readClarifyCardState(outTrackId)
}

/** 卡片已经消费完（例如模型点选走静默切换）后立即注销，避免旧卡继续被点击。 */
export function forgetDingTalkClarifyCard(outTrackId: string): void {
  const id = String(outTrackId ?? '').trim()
  if (!id) return
  clarifyCardStates.delete(id)
  consumedClarifyCards.add(id)
  while (consumedClarifyCards.size > 500) {
    const oldest = consumedClarifyCards.values().next().value
    if (!oldest) break
    consumedClarifyCards.delete(oldest)
  }
  try {
    clarifyCardStore?.remove?.(id)
  } catch (error) {
    console.warn('[eab] 钉钉澄清卡注销失败：', (error as Error).message)
  }
}

/** 这个卡片是否已经完成过一次不需要再跑 Agent 的消费（例如模型点选）。 */
export function isDingTalkClarifyCardConsumed(outTrackId: string): boolean {
  return consumedClarifyCards.has(String(outTrackId ?? '').trim())
}

/** 题组回调：把某道题的草稿写回登记表，供同一张卡翻页/统一提交时读取。 */
export function updateDingTalkClarifyDraft(
  outTrackId: string,
  index: number,
  answer: DingTalkClarifyAnswer,
): DingTalkClarifyState | null {
  const state = readClarifyCardState(outTrackId)
  if (!state) return null
  const questions = state.questions ?? []
  if (index < 0 || index >= questions.length) return null
  const next = cloneClarifyState(state)
  const blanks = answer.blanks?.map((value) => String(value)) ?? []
  next.answers = { ...(next.answers ?? {}), [String(index + 1)]: {
    selected: answer.selected.map((value) => String(value)),
    text: String(answer.text ?? ''),
    ...(blanks.length > 0 ? { blanks } : {}),
  } }
  next.index = index
  clarifyCardStates.set(outTrackId, next)
  try {
    clarifyCardStore?.save(outTrackId, next)
  } catch (error) {
    console.warn('[eab] 钉钉澄清卡草稿持久化失败：', error)
  }
  return cloneClarifyState(next)
}

/** 题组翻页后更新当前页序号；不改变草稿。 */
export function updateDingTalkClarifyIndex(outTrackId: string, index: number): DingTalkClarifyState | null {
  const state = readClarifyCardState(outTrackId)
  if (!state) return null
  const questions = state.questions ?? []
  if (index < 0 || index >= questions.length) return null
  const next = cloneClarifyState(state)
  next.index = index
  clarifyCardStates.set(outTrackId, next)
  try {
    clarifyCardStore?.save(outTrackId, next)
  } catch (error) {
    console.warn('[eab] 钉钉澄清卡翻页持久化失败：', error)
  }
  return cloneClarifyState(next)
}


export interface DingTalkCardAttachment {
  fileName: string
  url: string
  previewUrl?: string
  size?: number
  mimeType?: string
  description?: string
}

export interface DingTalkClarifyOption {
  id: string
  label: string
  description?: string
}

export type DingTalkClarifyKind = 'single' | 'multiple' | 'text'

/** 题组里的一道题；卡片一次只展示当前页。 */
export interface DingTalkClarifyQuestion {
  id?: string
  question: string
  options: DingTalkClarifyOption[]
  kind?: DingTalkClarifyKind
  placeholder?: string
  allowCustom?: boolean
}

/** 用户在某道题上已填的草稿；多题统一提交前只存在服务端。 */
export interface DingTalkClarifyAnswer {
  selected: string[]
  text: string
  /** 填空题按横线拆开后的逐空答案；老调用方没有这个字段时回退 text。 */
  blanks?: string[]
}

/** 卡片底部的可点击澄清选项；sessionId 只用于回调校验，不展示在界面上。 */
export interface DingTalkClarifyState {
  sessionId: string
  question: string
  options: DingTalkClarifyOption[]
  /** 单选/多选/填空；旧卡片没有这个字段时按单选处理。 */
  kind?: DingTalkClarifyKind
  /** 填空题输入框提示；多选时作为补充说明。 */
  placeholder?: string
  allowCustom?: boolean
  /** 同一个 AI 消息/卡片的续跑标识；网页据此隐藏“我选择了…”的中间用户消息。 */
  flowId?: string
  /** 当前澄清页序号，从 1 开始；按钮回调按页做幂等，避免同一张卡只能点一次。 */
  step?: number
  /** 触发这次澄清的 assistant 消息 ID；回调续跑时直接更新这条消息，而不是新插一条。 */
  messageId?: string
  /** 多题模式：一次 ask_user 下发的整组题；单题模式为空。 */
  questions?: DingTalkClarifyQuestion[]
  /** 多题模式下每道题的草稿，key 是题序号（从 1 开始）。 */
  answers?: Record<string, DingTalkClarifyAnswer>
  /** 多题模式当前页，0-based；单题模式为 0。 */
  index?: number
  /** 模型选择卡没有对应的 assistant 消息，回调不能按历史消息兜底恢复。 */
  origin?: 'model-picker'
  /**
   * 审批类澄清：卡片已经有结论时，用一行状态替代「需要你确认方向 + 两个按钮」。
   * badge 覆盖顶部标签，hint 覆盖副标题；options 传空数组即可收起所有可点行。
   */
  badge?: string
  hint?: string
}

export interface DingTalkRichCardState {
  answer: string
  reasoning: string
  tools: string[]
  /** 卡片所属 EAB 会话；仅用于 A2UI 点击回调切换思考/工具面板，不参与渲染。 */
  sessionId?: string
  thinkingDone?: boolean
  /** 思考阶段的实际耗时；历史卡没有持久化时只显示“思考”。 */
  thinkingMs?: number
  toolDetails?: DingTalkToolRecord[]
  /** 钉盘落盘后由 File 组件展示；最多三个，避免卡片过重。 */
  attachments?: DingTalkCardAttachment[]
  /** 收口时若有澄清请求，卡片底部渲染 2–4 个可点击方向。 */
  clarify?: DingTalkClarifyState | null
  /** “思考与工具”面板是否展开；由卡片实例在本次回合内沿用。 */
  processExpanded?: boolean
}

function cloneRichState(state: DingTalkRichCardState): DingTalkRichCardState {
  return {
    answer: String(state.answer ?? ''),
    reasoning: String(state.reasoning ?? ''),
    tools: (state.tools ?? []).filter((tool) => typeof tool === 'string' && tool.trim()).map((tool) => tool.trim()),
    sessionId: String(state.sessionId ?? ''),
    thinkingDone: Boolean(state.thinkingDone),
    thinkingMs: Math.max(0, Math.trunc(Number(state.thinkingMs) || 0)),
    toolDetails: (state.toolDetails ?? []).map((tool) => ({
      ...tool,
      args: tool.args ? { ...tool.args } : undefined,
      summary: tool.summary ?? '',
      durationMs: tool.durationMs ?? 0,
    })),
    attachments: (state.attachments ?? []).slice(0, 3).map((attachment) => ({ ...attachment })),
    clarify: state.clarify ? cloneClarifyState(state.clarify) : null,
    processExpanded: Boolean(state.processExpanded),
  }
}

function richTextLength(state: DingTalkRichCardState): number {
  return (
    String(state.answer ?? '').length +
    String(state.reasoning ?? '').length +
    (state.clarify ? String(state.clarify.question ?? '').length : 0)
  )
}

function richStateChanged(current: DingTalkRichCardState, previous: DingTalkRichCardState): boolean {
  return (
    current.answer !== previous.answer ||
    current.reasoning !== previous.reasoning ||
    Boolean(current.thinkingDone) !== Boolean(previous.thinkingDone) ||
    Math.max(0, Math.trunc(Number(current.thinkingMs) || 0)) !==
      Math.max(0, Math.trunc(Number(previous.thinkingMs) || 0)) ||
    (current.tools ?? []).length !== (previous.tools ?? []).length ||
    JSON.stringify(current.toolDetails ?? []) !== JSON.stringify(previous.toolDetails ?? []) ||
    JSON.stringify(current.attachments ?? []) !== JSON.stringify(previous.attachments ?? []) ||
    JSON.stringify(current.clarify ?? null) !== JSON.stringify(previous.clarify ?? null)
  )
}

function richStructureChanged(current: DingTalkRichCardState, previous: DingTalkRichCardState): boolean {
  return (
    Boolean(current.thinkingDone) !== Boolean(previous.thinkingDone) ||
    Math.max(0, Math.trunc(Number(current.thinkingMs) || 0)) !==
      Math.max(0, Math.trunc(Number(previous.thinkingMs) || 0)) ||
    (current.tools ?? []).length !== (previous.tools ?? []).length ||
    JSON.stringify(current.toolDetails ?? []) !== JSON.stringify(previous.toolDetails ?? []) ||
    Boolean(current.clarify) !== Boolean(previous.clarify)
  )
}

interface DingTalkRichCardData {
  answer: {
    blocks: Array<{
      text: string
      table: {
        meta: Array<{ colKey: string; colName: string; type: 'text' }>
        data: Array<Record<string, string>>
      }
      chart: DingTalkA2UIChart | null
    }>
  }
  /**
   * 思考与工具合成一个面板：钉钉上它们本来就是同一条过程链，
   * 分两行折叠会让用户以为“思考”和“调工具”是两件事。
   */
  process: { text: string; preview: string; header: string }
  attachments: Array<{
    fileName: string
    url: string
    previewUrl: string
    size: number
    mimeType: string
    description: string
  }>
  clarify: {
    sessionId: string
    badge: string
    hint: string
    kind: DingTalkClarifyKind
    question: string
    displayQuestion: string
    blanks: string[]
    placeholder: string
    progress: string
    selected: string[]
    text: string
    total: number
    index: number
    canPrev: boolean
    canNext: boolean
    isLast: boolean
    options: Array<{
      id: string
      label: string
      description: string
    }>
    pickerOptions: Array<{
      label: string
      value: string
    }>
  }
  thinkingDone: boolean
  ui: {
    showProcess: boolean
    showProcessPreview: boolean
    showProcessHeader: boolean
    processExpanded: boolean
    showAttachments: boolean
    showAttachment0: boolean
    showAttachment1: boolean
    showAttachment2: boolean
    showClarify: boolean
    showClarifyProgress: boolean
    showClarifySingle: boolean
    showClarifyMultiple: boolean
    showClarifyText: boolean
    showClarifyBlanks: boolean
    showClarifySubmit: boolean
    showClarifyNav: boolean
    showClarifyPrev: boolean
    showClarifyNext: boolean
    showClarifyCustom: boolean
    showClarifyOption0: boolean
    showClarifyOption1: boolean
    showClarifyOption2: boolean
    showClarifyOption3: boolean
    showClarifyDesc0: boolean
    showClarifyDesc1: boolean
    showClarifyDesc2: boolean
    showClarifyDesc3: boolean
    [key: `showClarifyOption${number}`]: boolean
    [key: `showClarifyDesc${number}`]: boolean
    [key: `showAnswerUnit${number}`]: boolean
    [key: `showAnswerText${number}`]: boolean
    [key: `showAnswerTable${number}`]: boolean
    [key: `showAnswerChart${number}`]: boolean
  }
}

interface DingTalkAnswerTable {
  meta: Array<{ colKey: string; colName: string; type: 'text' }>
  data: Array<Record<string, string>>
}

interface DingTalkAnswerBlock {
  text: string
  table: DingTalkAnswerTable
  chart: DingTalkA2UIChart | null
}

/**
 * A2UI 组件树里预留的正文块数。真实业务回答经常有“总览 + 多部门明细 + 收尾”
 * 多张表，6 块会把后面的表降级成纯文本；这里留足 24 块，覆盖 9 张表左右的回答。
 */
const MAX_ANSWER_BLOCKS = 24
/**
 * 澄清/模型选择卡的单卡选项上限。
 *
 * A2UI 的澄清选项是 Column 里的整行 Row，没有平台层面的“4 个按钮”限制；
 * 这里按 24 个放开，让 /model 能列出当前员工全部可见模型，避免只显示前 4 个。
 * 仍保留上限是为了防止异常模型目录生成过大的组件树，而不是产品交互限制。
 */
const MAX_CLARIFY_CARD_OPTIONS = 24
type ClarifyOptionUiKey = `showClarifyOption${number}` | `showClarifyDesc${number}`

function plainTableCell(value: string): string {
  return String(value ?? '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .trim()
}

function emptyAnswerTable(): DingTalkAnswerTable {
  return { meta: [], data: [] }
}

function emptyAnswerBlocks(): DingTalkAnswerBlock[] {
  return Array.from({ length: MAX_ANSWER_BLOCKS }, () => ({
    text: '',
    table: emptyAnswerTable(),
    chart: null,
  }))
}

/**
 * 手机卡片正文区约 320px，5 列一定放不下。文件清单这类表把
 * “文件名 + 路径”合成一列、丢掉纯序号列，压到 3 列才能完整显示。
 */
function compactAnswerTable(table: DingTalkAnswerTable): DingTalkAnswerTable {
  const normal = (value: string): string => value.replace(/\s+/g, '').toLowerCase()
  const labels = table.meta.map((column) => column.colName)
  const indexColumn = labels.findIndex((label) => /^(#|序号|no\.?)$/i.test(label.trim()))
  const nameColumn = labels.findIndex((label) => /文件名|文件名称|名称|filename|name/i.test(label))
  const pathColumn = labels.findIndex((label) => /路径|目录|path/i.test(label))
  // 只有“文件清单”才需要合并名称/路径并压到 3 列；普通业务表必须保留全部列，
  // 交给 Table 的横向滚动显示，否则桌面端会像手机一样只剩前 3 列。
  const isFileTable =
    labels.some((label) => /文件名|文件名称|filename/i.test(label)) ||
    (nameColumn >= 0 && pathColumn >= 0)
  if (!isFileTable || table.meta.length <= 3) {
    return table
  }

  const mergedFile = nameColumn >= 0
  const outputLabels: string[] = []
  const outputKeys: Array<number | 'file'> = []
  if (mergedFile) {
    outputLabels.push('文件')
    outputKeys.push('file')
  }
  labels.forEach((label, index) => {
    if (index === indexColumn || index === nameColumn || index === pathColumn) return
    // 文件清单里 3 列是上限：优先保留大小、更新时间，其余列不再挤进来。
    if (mergedFile && outputLabels.length >= 3) return
    if (!mergedFile && outputLabels.length >= 3) return
    outputLabels.push(label)
    outputKeys.push(index)
  })

  if (outputLabels.length === 0) return table
  const meta = outputLabels.map((colName, index) => ({
    colKey: `c${index}`,
    colName,
    type: 'text' as const,
  }))
  const data = table.data.map((row) => {
    const next: Record<string, string> = {}
    outputKeys.forEach((key, index) => {
      if (key === 'file') {
        const name = normal(String(row[`c${nameColumn}`] ?? '')) ? String(row[`c${nameColumn}`] ?? '') : ''
        const path = pathColumn >= 0 ? String(row[`c${pathColumn}`] ?? '') : ''
        next[`c${index}`] = path && path !== name ? `${name}（${path}）` : name || path
      } else {
        next[`c${index}`] = String(row[`c${key}`] ?? '')
      }
    })
    return next
  })
  return { meta, data }
}

/**
 * 把回答拆成“普通 Markdown 段 + 原生 A2UI Table 段 + 原生 Chart 段”。
 * 钉钉 A2UI 的 Markdown 组件没有横向滚动，宽表格会被裁；原生 Table 才有 scrollAreaWidth，
 * 所以这里保留真表格，交给 Table 组件内部横滚，而不是把表格改写成竖排列表。
 * chart 代码块如果继续留在 Markdown 里，钉钉客户端会直接显示 JSON；
 * 这里在围栏闭合后解析成 Chart 数据，流式未闭合时先不显示，避免露半截 JSON。
 */
function parseAnswerBlocks(value: string): DingTalkAnswerBlock[] {
  const lines = String(value ?? '').replace(/\r\n?/g, '\n').split('\n')
  const blocks: Array<DingTalkAnswerBlock & { kind: 'text' | 'table' | 'chart' }> = []
  let textLines: string[] = []
  let inFence = false
  let inChartFence = false
  let chartLines: string[] = []
  let index = 0

  const cellsOf = (line: string): string[] =>
    line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())

  const isSeparator = (cells: string[]): boolean =>
    cells.length >= 2 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, '')))

  const flushText = (): void => {
    const text = textLines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
    textLines = []
    if (text) {
      blocks.push({ kind: 'text', text, table: emptyAnswerTable(), chart: null })
    }
  }

  const flushChart = (partial = false): void => {
    const raw = chartLines.join('\n').trim()
    chartLines = []
    if (!raw) return
    flushText()
    const renders = partial
      ? parseDingTalkChartPartials(raw, { nativeOnly: true })
      : parseDingTalkChartRenders(raw, { nativeOnly: true })
    if (renders.length === 0) {
      if (partial) {
        // JSON 还没长出可渲染的数据点：先给一段占位骨架，下一帧再换成真图表。
        blocks.push({
          kind: 'text',
          text: '图表生成中…',
          table: emptyAnswerTable(),
          chart: null,
        })
        return
      }
      blocks.push({
        kind: 'text',
        text: `这个图表类型在钉钉消息里无法保持原图，已不画近似图；请到网页端查看。钉钉可直接画：${DINGTALK_CHART_HINT}。`,
        table: emptyAnswerTable(),
        chart: null,
      })
      return
    }
    const previousText = [...blocks].reverse().find((block) => block.kind === 'text')?.text ?? ''
    const previousLines = previousText
      .split('\n')
      .map((line) => compactCardText(line))
      .filter(Boolean)
    renders.forEach((render) => {
      const title = render.title.trim()
      // JSON 里的标题通常和正文小标题重复；同一行已经写过就不再单独加一行。
      const titleAlreadyShown = Boolean(title) && previousLines.includes(compactCardText(title))
      blocks.push({
        kind: 'chart',
        text: title && !titleAlreadyShown ? `**${title}**` : '',
        table: emptyAnswerTable(),
        chart: render.chart,
      })
    })
  }

  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (/^\s*```/.test(line)) {
      if (inChartFence) {
        inChartFence = false
        flushChart()
        index += 1
        continue
      }
      if (!inFence) {
        const language = line.trim().replace(/^```/, '').trim().toLowerCase()
        if (/^chart(?:\s|$)/.test(language)) {
          inChartFence = true
          index += 1
          continue
        }
        inFence = true
        textLines.push(line)
      } else {
        inFence = false
        textLines.push(line)
      }
      index += 1
      continue
    }
    if (inChartFence) {
      chartLines.push(line)
      index += 1
      continue
    }
    if (inFence) {
      textLines.push(line)
      index += 1
      continue
    }

    const header = cellsOf(line)
    const separator = lines[index + 1] ? cellsOf(lines[index + 1] ?? '') : []
    if (header.length >= 2 && line.includes('|') && isSeparator(separator)) {
      const rows: string[][] = []
      let rowIndex = index + 2
      while (rowIndex < lines.length && (lines[rowIndex] ?? '').includes('|')) {
        const row = cellsOf(lines[rowIndex] ?? '')
        if (row.length < 2 || isSeparator(row)) break
        rows.push(row)
        rowIndex += 1
      }

      flushText()
      const columns = Math.max(header.length, ...rows.map((row) => row.length))
      const labels = Array.from({ length: columns }, (_, column) =>
        plainTableCell(header[column] ?? '') || `列${column + 1}`,
      )
      const meta = labels.map((colName, column) => ({
        colKey: `c${column}`,
        colName,
        type: 'text' as const,
      }))
      const data = rows.map((row) =>
        Object.fromEntries(
          labels.map((_, column) => [`c${column}`, plainTableCell(row[column] ?? '')]),
        ),
      )
      const table = compactAnswerTable({ meta, data })
      blocks.push({ kind: 'table', text: '', table, chart: null })
      index = rowIndex
      continue
    }

    textLines.push(line)
    index += 1
  }
  // 流式还没等到闭合围栏时不要把半截 JSON 当正文；用已经完整的数据点先长出一张草图。
  if (inChartFence) {
    inChartFence = false
    flushChart(true)
  }
  flushText()

  // 超出预留块数时优先保住图表：图表一旦变成一行“已省略”就彻底没了，
  // 而文字/表格可以合并压缩。先给每张图表留槽，再用剩余槽位放文字和表格。
  if (blocks.length > MAX_ANSWER_BLOCKS) {
    const chartBlocks = blocks.filter((block) => block.kind === 'chart').slice(0, MAX_ANSWER_BLOCKS)
    const otherBlocks = blocks.filter((block) => block.kind !== 'chart')
    const roomForOther = Math.max(0, MAX_ANSWER_BLOCKS - chartBlocks.length - 1)
    const keptOthers = otherBlocks.slice(0, roomForOther)
    const droppedOthers = otherBlocks.slice(roomForOther)
    const kept = blocks.filter(
      (block) => chartBlocks.includes(block) || keptOthers.includes(block),
    )
    const tail = droppedOthers
      .map((block) => {
        if (block.kind === 'text') return block.text
        return block.table.data
          .map((row) => Object.values(row).join(' · '))
          .join('\n')
      })
      .filter(Boolean)
      .join('\n\n')
    if (tail && kept.length < MAX_ANSWER_BLOCKS) {
      kept.push({
        kind: 'text',
        text: tail,
        table: emptyAnswerTable(),
        chart: null,
      })
    }
    blocks.length = 0
    blocks.push(...kept.slice(0, MAX_ANSWER_BLOCKS))
  }

  const padded = emptyAnswerBlocks()
  blocks.forEach((block, blockIndex) => {
    padded[blockIndex] = { text: block.text, table: block.table, chart: block.chart }
  })
  return padded
}

/** 比较卡片正文和澄清题干时去掉 Markdown 修饰与空白，避免“同一道题渲染两遍”。 */
function compactCardText(text: string): string {
  return String(text || '')
    .replace(/\*\*|__|`/g, '')
    .replace(/^[#>\s-]+/gm, '')
    .replace(/\s+/g, '')
    .trim()
}

/** 填空题里连续下划线/全角下划线代表一个空；最多拆 8 个输入框，避免卡片过重。 */
const CLARIFY_BLANK_PATTERN = /_{2,}|＿{2,}/g
const MAX_CLARIFY_BLANKS = 8

function countClarifyBlanks(text: string): number {
  return (String(text || '').match(CLARIFY_BLANK_PATTERN) ?? []).length
}

function clarifyQuestionWithBlankLabels(text: string): string {
  let index = 0
  return String(text || '').replace(CLARIFY_BLANK_PATTERN, () => `〔空${++index}〕`)
}

function richCardData(
  state: DingTalkRichCardState,
  active: boolean,
): DingTalkRichCardData {
  const reasoning = state.reasoning.trim()
  const reasoningText = capCardText(reasoning)
  const tools = state.tools ?? []
  const details = state.toolDetails ?? []
  const hasTools = richHasTools(state)
  const thinkingDone = richThinkingDone(state)
  const toolRunning = richToolRunning(state)
  // 思考与工具同属一条过程链，合成一个面板：正文里先放思考，再放工具动作。
  const toolsMarkdown = hasTools ? richToolsMarkdown(details, tools) : ''
  const processText = capCardText([
    reasoningText ? flattenMarkdownTables(reasoningText) : '',
    toolsMarkdown,
  ].filter(Boolean).join('\n\n'))
  const thinkingPreviewText = reasoningText || (active && !thinkingDone ? '正在分析你的问题…' : '')
  // 思考进行中跟网页一样取最新尾文，避免长段落没有换行时摘要一直停在开头；
  // 思考结束后再收回首行摘要，保留可读的结论入口。
  const thinkingPreview =
    active && !thinkingDone && reasoning
      ? livePreviewLine(reasoning, 96)
      : previewLine(thinkingPreviewText, 96)
  const toolsPreview = hasTools ? richToolsPreview(details, tools, active) : ''
  // 工具还在跑时，收起态入口优先交代当前动作；工具收口后回到思考首句。
  const processPreview = toolRunning || toolsPreview.endsWith('执行中')
    ? toolsPreview
    : (thinkingPreview || toolsPreview)
  const processHeader = richPanelHeader(
    richProcessTitle({
      thinkingDone,
      thinkingMs: state.thinkingMs,
      hasThinking: Boolean(reasoning),
      hasTools,
      toolRunning: toolRunning || toolsPreview.endsWith('执行中'),
      toolCount: details.length || tools.length,
    }),
    processPreview,
  )
  const answerText = capCardText(state.answer.trim())
  const answerBlocks = parseAnswerBlocks(answerText)  // 不在正文里拼光标或 loading 图标：流式刷新本身已经能表达“还在生成”。
  // 光标既会破坏 Markdown（表格/代码块尾部尤其明显），也容易在收口失败时残留。
  const attachments = (state.attachments ?? []).slice(0, 3).map((attachment) => ({
    fileName: String(attachment.fileName ?? ''),
    url: String(attachment.url ?? ''),
    previewUrl: String(attachment.previewUrl ?? attachment.url ?? ''),
    size: Number(attachment.size ?? 0),
    mimeType: String(attachment.mimeType ?? ''),
    description: String(attachment.description ?? '钉盘在线预览'),
  }))
  const clarifyQuestions = state.clarify?.questions ?? []
  const clarifyTotal = clarifyQuestions.length
  const clarifyIndex = Math.min(
    Math.max(0, Math.trunc(Number(state.clarify?.index ?? 0) || 0)),
    Math.max(0, clarifyTotal - 1),
  )
  const currentClarify = clarifyTotal > 0 ? clarifyQuestions[clarifyIndex] : null
  const clarifyKind: DingTalkClarifyKind = normalizeClarifyKind(
    currentClarify?.kind ?? state.clarify?.kind,
  )
  const clarifyQuestion = String(currentClarify?.question ?? state.clarify?.question ?? '')
  const hasClarify = Boolean(clarifyQuestion.trim())
  const clarifyAnswer = state.clarify?.answers?.[String(clarifyIndex + 1)]
  const clarifyBlankCount = clarifyKind === 'text' ? countClarifyBlanks(clarifyQuestion) : 0
  const useClarifyBlankFields = clarifyBlankCount > 0 && clarifyBlankCount <= MAX_CLARIFY_BLANKS
  const clarifyBlanks = useClarifyBlankFields
    ? Array.from({ length: clarifyBlankCount }, (_, index) => String(clarifyAnswer?.blanks?.[index] ?? ''))
    : []
  const clarifyDisplayQuestion = useClarifyBlankFields
    ? clarifyQuestionWithBlankLabels(clarifyQuestion)
    : clarifyQuestion
  const clarifyIsBatch = clarifyTotal > 1
  const clarifyLooksLikeQuiz = /第\s*[0-9一二三四五六七八九十百]+\s*题|(?:\*\*)?(?:判断|选择|填空|问答)题|作答|答题/.test(clarifyQuestion)
  // 题组/单题的正文里已经包含当前题干时，正文区不要再渲染一遍：
  // 题干统一由 clarifyQuestion 展示，避免钉钉里出现“同一道题上下两遍”。
  // 只在“题卡场景”或正文与题干完全相同时去重，保留普通澄清前的分析正文。
  const clarifyCompact = compactCardText(clarifyQuestion)
  const answerCompact = compactCardText(answerText)
  const answerContainsClarifyQuestion = Boolean(clarifyCompact) && answerCompact.includes(clarifyCompact)
  const shouldSuppressDuplicateAnswer = hasClarify
    && answerContainsClarifyQuestion
    && (answerCompact === clarifyCompact || clarifyIsBatch || clarifyLooksLikeQuiz)
  const visibleAnswerBlocks = shouldSuppressDuplicateAnswer ? emptyAnswerBlocks() : answerBlocks
  const clarifyStep = Math.max(1, Math.trunc(Number(state.clarify?.step) || 1))
  const clarifySelected = (clarifyAnswer?.selected ?? []).map((value) => String(value))
  const clarifyText = String(clarifyAnswer?.text ?? '')
  const clarifyOptions = (currentClarify?.options ?? state.clarify?.options ?? []).slice(0, MAX_CLARIFY_CARD_OPTIONS).map((option) => {
    const id = String(option.id ?? '')
    const label = String(option.label ?? '')
    const description = String(option.description ?? '')
    // 单选的选中态没有 ChoicePicker 的勾选框；在描述前加显式标记，
    // 让钉钉客户端上“已选”和未选一眼能分开。
    const selected = clarifyKind === 'single' && (clarifySelected.includes(id) || clarifySelected.includes(label))
    return {
      id,
      label,
      description: selected ? `✓ 已选${description ? ` · ${description}` : ''}` : description,
    }
  })
  const clarifyPlaceholder = String(
    currentClarify?.placeholder ?? state.clarify?.placeholder ?? '',
  )
  const clarifyIsLast = clarifyIsBatch && clarifyIndex === clarifyTotal - 1
  const clarifyCanPrev = clarifyIsBatch && clarifyIndex > 0
  const clarifyCanNext = clarifyIsBatch && clarifyIndex < clarifyTotal - 1
  const clarifyProgress = clarifyIsBatch
    ? `第 ${clarifyIndex + 1} / ${clarifyTotal} 题`
    : hasClarify && clarifyStep > 1
      ? `第 ${clarifyStep} 题`
      : ''
  // 审批类澄清在决定之后只剩一行状态，调用方直接给 badge/hint；
  // 其余澄清仍按题型给默认文案。
  const clarifyBadgeDefault = hasClarify
    ? clarifyIsBatch || clarifyLooksLikeQuiz
      ? clarifyKind === 'text'
        ? '请填写答案'
        : '请选择答案'
      : clarifyKind === 'text'
        ? '需要你填写答案'
        : clarifyKind === 'multiple'
          ? '需要你多选'
          : '需要你确认方向'
    : ''
  const clarifyHintDefault = hasClarify
    ? clarifyIsBatch
      ? '**一题一页作答**，可点“上一题/下一题”切换；最后一题点“提交全部”。'
      : clarifyKind === 'text'
        ? useClarifyBlankFields
          ? '**请逐个填写每个空后提交**'
          : clarifyPlaceholder || '**请填写答案后提交**'
        : clarifyKind === 'multiple'
          ? '**请选择所有符合的选项**，然后点“提交多选”'
          : state.clarify?.allowCustom !== false
            ? '**请选择一个方向继续**，也可以直接回复你自己的方向'
            : '**请选择一个方向继续**'
    : ''
  const clarifyBadgeText = state.clarify?.badge ?? clarifyBadgeDefault
  const clarifyHintText = state.clarify?.hint ?? clarifyHintDefault
  const clarifyUi = {} as Record<ClarifyOptionUiKey, boolean>
  for (let index = 0; index < MAX_CLARIFY_CARD_OPTIONS; index += 1) {
    clarifyUi[`showClarifyOption${index}`] = false
    clarifyUi[`showClarifyDesc${index}`] = false
  }
  clarifyOptions.forEach((option, optionIndex) => {
    clarifyUi[`showClarifyOption${optionIndex}`] = clarifyKind === 'single' && Boolean(option.label)
    clarifyUi[`showClarifyDesc${optionIndex}`] = clarifyKind === 'single' && Boolean(option.description)
  })
  const answerUi: Record<string, boolean> = {}
  visibleAnswerBlocks.forEach((block, blockIndex) => {
    const hasText = Boolean(block.text.trim())
    const hasTable = block.table.meta.length > 0
    const hasChart = Boolean(block.chart)
    answerUi[`showAnswerText${blockIndex}`] = hasText
    answerUi[`showAnswerTable${blockIndex}`] = hasTable
    answerUi[`showAnswerChart${blockIndex}`] = hasChart
    answerUi[`showAnswerUnit${blockIndex}`] = hasText || hasTable || hasChart
  })
  return {
    // 正文拆成文本段、原生表格段和原生图表段；表格横滚，图表点击可看大图。
    answer: { blocks: visibleAnswerBlocks },
    process: {
      // 展开后一条链：先思考，再工具动作；不再拆成两个折叠行。
      text: processText,
      // 收起态保留一行入口：标题 + 当前动作或思考首句。
      preview: processPreview,
      header: processHeader,
    },
    attachments,
    clarify: {
      sessionId: String(state.clarify?.sessionId ?? ''),
      badge: clarifyBadgeText,
      hint: clarifyHintText,
      kind: clarifyKind,
      question: clarifyQuestion,
      displayQuestion: clarifyDisplayQuestion,
      blanks: clarifyBlanks,
      placeholder: clarifyPlaceholder || '请输入你的答案…',
      progress: clarifyProgress,
      selected: clarifySelected,
      text: clarifyText,
      total: clarifyTotal,
      index: clarifyIndex,
      canPrev: clarifyCanPrev,
      canNext: clarifyCanNext,
      isLast: clarifyIsLast,
      options: clarifyOptions,
      pickerOptions: clarifyOptions.map((option) => ({ label: option.label, value: option.id })),
    },
    thinkingDone,
    ui: {
      // 思考与工具共用一条入口：思考阶段也在同一行交代“正在做什么”，
      // 收口后若既没思考也没工具就整块隐藏，不留“思考”空壳。
      showProcess: active || Boolean(reasoning) || hasTools,
      showProcessPreview: Boolean(processPreview),
      showProcessHeader: active || Boolean(reasoning) || hasTools,
      processExpanded: Boolean(state.processExpanded),
      showAttachments: attachments.length > 0,
      showAttachment0: attachments.length > 0,
      showAttachment1: attachments.length > 1,
      showAttachment2: attachments.length > 2,
      showClarify: hasClarify,
      showClarifyProgress: hasClarify && (clarifyIsBatch || clarifyStep > 1),
      showClarifySingle: hasClarify && clarifyKind === 'single' && clarifyOptions.length > 0,
      showClarifyMultiple: hasClarify && clarifyKind === 'multiple',
      showClarifyText: hasClarify && clarifyKind === 'text' && !useClarifyBlankFields,
      showClarifyBlanks: hasClarify && clarifyKind === 'text' && useClarifyBlankFields,
      showClarifySubmit: hasClarify && (clarifyIsBatch ? clarifyIsLast : clarifyKind === 'multiple' || clarifyKind === 'text'),
      showClarifyNav: clarifyIsBatch,
      showClarifyPrev: clarifyCanPrev,
      showClarifyNext: clarifyCanNext,
      showClarifyCustom: hasClarify && clarifyKind === 'single' && state.clarify?.allowCustom !== false,
      showClarifyOption0: false,
      showClarifyOption1: false,
      showClarifyOption2: false,
      showClarifyOption3: false,
      showClarifyDesc0: false,
      showClarifyDesc1: false,
      showClarifyDesc2: false,
      showClarifyDesc3: false,
      ...clarifyUi,
      ...answerUi,
    },
  }
}

/**
 * 思考/工具用 CollapsiblePanel 收起，默认只占标题一行；正文 Markdown 放在最后。
 * 生命周期沿用 dsh-im 的单卡流式，但组件树换成官方 A2UI 的可折叠面板。
 */
function richCardComponents(
  active: boolean,
  thinkingDone = false,
  clarify?: DingTalkClarifyState | null,
  toolRunning = false,
  _thinkingMs?: number,
  sessionId = '',
): Array<Record<string, unknown>> {
  const clarifyQuestions = clarify?.questions ?? []
  const clarifyTotal = clarifyQuestions.length
  const clarifyIndex = Math.min(
    Math.max(0, Math.trunc(Number(clarify?.index ?? 0) || 0)),
    Math.max(0, clarifyTotal - 1),
  )
  const currentClarify = clarifyTotal > 0 ? clarifyQuestions[clarifyIndex] : null
  const clarifyKind: DingTalkClarifyKind = normalizeClarifyKind(
    currentClarify?.kind ?? clarify?.kind,
  )
  const clarifyRawQuestion = String(currentClarify?.question ?? clarify?.question ?? '')
  const clarifyBlankCount = clarifyKind === 'text' ? countClarifyBlanks(clarifyRawQuestion) : 0
  const useClarifyBlankFields = clarifyBlankCount > 0 && clarifyBlankCount <= MAX_CLARIFY_BLANKS
  const clarifyStep = Math.max(1, Math.trunc(Number(clarify?.step) || 1))
  // 输入框 ID 按“当前页 + 步骤”变化：A2UI 客户端会保留同名 TextField 的本地输入态，
  // 若翻页后沿用 clarifyBlank0，上一题的文字会带到下一题。换 ID 等于强制换组件实例。
  const clarifyFieldKey = `${clarifyIndex}_${clarifyStep}`
  const clarifyBlankId = (index: number) => `clarifyBlank_${clarifyFieldKey}_${index}`
  const clarifyTextFieldId = `clarifyTextField_${clarifyFieldKey}`
  const clarifyOptions = (currentClarify?.options ?? clarify?.options ?? []).slice(0, MAX_CLARIFY_CARD_OPTIONS).map((option) => ({
    id: String(option.id ?? ''),
    label: String(option.label ?? ''),
    description: String(option.description ?? ''),
  }))
  const clarifyOptionIndexes = Array.from({ length: clarifyOptions.length }, (_, index) => index)
  const clarifyIsBatch = clarifyTotal > 1
  // 只让“进行中”的标题做流光，不碰面板内容、正文和终态；
  // 这样 iOS 上是标题文字扫光，不会整块面板一起动。
  const thinkingShimmer = active && !thinkingDone
  return [
    {
      id: 'root',
      component: 'Card',
      child: 'rootColumn',
      // 交给钉钉按当前主题解析底色，避免写死白底在桌面端变成一块灰边白卡。
      backgroundColorToken: 'common_bg_color',
      padding: 18,
      cornerRadius: 16,
    },
    {
      id: 'rootColumn',
      component: 'Column',
      children: ['processBlock', 'answerRow', 'clarifyBlock', 'attachmentBlock'],
      gap: 12,
    },
    {
      // 思考与工具是同一段过程：一条入口，展开后先思考正文、再工具动作。
      id: 'processBlock',
      component: 'Column',
      children: ['processHeaderRow', 'processBody'],
      gap: 2,
      visible: { path: '/ui/showProcess' },
    },
    {
      // 入口是 Row + Text(weight=1) + 独立箭头：手机宽度不足时只有预览被省略，
      // 箭头永远留在行尾，不会像单个 Text 那样被省略号一起挤掉。
      id: 'processHeaderRow',
      component: 'Row',
      align: 'center',
      gap: 2,
      children: ['processHeader', 'processChevron'],
      visible: { path: '/ui/showProcessHeader' },
    },
    {
      // 字号用 body，贴近网页端 12–13px 的入口，不使用更小的 caption。
      id: 'processHeader',
      component: 'Text',
      text: { path: '/process/header' },
      maxLine: 1,
      weight: 1,
      variant: 'body',
      customLightColor: '#667085',
      customDarkColor: '#98A2B3',
      ...(thinkingShimmer || toolRunning ? { textEffect: 'shimmer' } : {}),
      onLinkClick: {
        event: {
          name: 'eab_panel_toggle',
          context: {
            action: 'panel_toggle',
            panel: 'process',
            sessionId,
          },
        },
      },
      fallbackMarkdown: '思考与工具',
    },
    {
      id: 'processChevron',
      component: 'Text',
      text: '›',
      maxLine: 1,
      variant: 'body',
      customLightColor: '#667085',
      customDarkColor: '#98A2B3',
      visible: { path: '/ui/showProcessHeader' },
      onLinkClick: {
        event: {
          name: 'eab_panel_toggle',
          context: {
            action: 'panel_toggle',
            panel: 'process',
            sessionId,
          },
        },
      },
    },
    {
      id: 'processBody',
      component: 'Markdown',
      content: { path: '/process/text' },
      visible: { path: '/ui/processExpanded' },
    },
    {
      // 正文是唯一渲染主体；保持纯 Markdown，不加光标或 loading 图标。
      id: 'answerRow',
      component: 'Row',
      align: 'end',
      gap: 0,
      children: ['answerBlocks'],
    },
    {
      id: 'answerBlocks',
      component: 'Column',
      gap: 8,
      weight: 1,
      children: Array.from({ length: MAX_ANSWER_BLOCKS }, (_, index) => `answerUnit${index}`),
    },
    ...Array.from({ length: MAX_ANSWER_BLOCKS }, (_, index) => [
      {
        id: `answerUnit${index}`,
        component: 'Column',
        gap: 6,
        visible: { path: `/ui/showAnswerUnit${index}` },
        children: [`answerText${index}`, `answerTable${index}`, `answerChart${index}`],
      },
      {
        id: `answerText${index}`,
        component: 'Markdown',
        content: { path: `/answer/blocks/${index}/text` },
        visible: { path: `/ui/showAnswerText${index}` },
      },
      {
        // 原生 Table 才有 scrollAreaWidth；宽表格在这里横向滚动，不再被裁列。
        id: `answerTable${index}`,
        component: 'Table',
        data: { path: `/answer/blocks/${index}/table` },
        scrollAreaWidth: 320,
        cellPadding: 6,
        maxLine: 3,
        zebra: true,
        visible: { path: `/ui/showAnswerTable${index}` },
      },
      {
        // 钉钉 A2UI 公共 catalog 的原生图表；点击图表可查看大图。
        id: `answerChart${index}`,
        component: 'Chart',
        data: { path: `/answer/blocks/${index}/chart` },
        aspectRatio: '2:1',
        visible: { path: `/ui/showAnswerChart${index}` },
      },
    ]).flat(),
    {
      // 澄清区做成一张浅色面板：顶部标签说明当前状态，下面每个方向是一整行可点击卡片。
      id: 'clarifyBlock',
      component: 'Column',
      children: ['clarifyProgress', 'clarifyBadge', 'clarifyQuestion', 'clarifyHint', 'clarifyOptions', 'clarifyPicker', 'clarifyBlanks', clarifyTextFieldId, 'clarifyNav', 'clarifySubmit'],
      gap: 8,
      visible: { path: '/ui/showClarify' },
    },
    {
      id: 'clarifyProgress',
      component: 'Text',
      text: { path: '/clarify/progress' },
      variant: 'caption',
      maxLine: 1,
      visible: { path: '/ui/showClarifyProgress' },
    },
    {
      id: 'clarifyBadge',
      component: 'Tag',
      text: { path: '/clarify/badge' },
      theme: 'warning',
      variant: 'filled',
      visible: { path: '/ui/showClarify' },
    },
    {
      id: 'clarifyQuestion',
      component: 'Markdown',
      content: { path: '/clarify/displayQuestion' },
      visible: { path: '/ui/showClarify' },
    },
    {
      id: 'clarifyHint',
      component: 'Markdown',
      content: { path: '/clarify/hint' },
      visible: { path: '/ui/showClarify' },
    },
    {
      id: 'clarifyOptions',
      component: 'Column',
      children: clarifyOptionIndexes.map((index) => `clarifyOptionCard${index}`),
      gap: 8,
      visible: { path: '/ui/showClarifySingle' },
    },
    {
      // 多选题用官方 ChoicePicker(multipleSelection) 绑定字符串数组；
      // 用户勾完再点提交，避免每勾一项就触发一次回调。
      id: 'clarifyPicker',
      component: 'ChoicePicker',
      variant: 'multipleSelection',
      displayStyle: 'checkbox',
      options: clarifyOptions.map((option) => ({ label: option.label, value: option.id })),
      value: { path: '/clarify/selected' },
      visible: { path: '/ui/showClarifyMultiple' },
    },
    {
      // 填空题按题干里的横线拆成多个输入框；每个空单独绑定一个数据路径。
      id: 'clarifyBlanks',
      component: 'Column',
      children: Array.from({ length: useClarifyBlankFields ? clarifyBlankCount : 0 }, (_, index) => clarifyBlankId(index)),
      gap: 8,
      visible: { path: '/ui/showClarifyBlanks' },
    },
    ...Array.from({ length: useClarifyBlankFields ? clarifyBlankCount : 0 }, (_, index) => ({
      id: clarifyBlankId(index),
      component: 'TextField',
      variant: 'shortText',
      label: `第 ${index + 1} 空`,
      placeholder: `请输入第 ${index + 1} 空`,
      value: { path: `/clarify/blanks/${index}` },
      visible: { path: '/ui/showClarifyBlanks' },
    })),
    {
      // 没有横线的填空仍保留原来的单输入框。
      id: clarifyTextFieldId,
      component: 'TextField',
      variant: 'shortText',
      label: '你的答案',
      placeholder: { path: '/clarify/placeholder' },
      value: { path: '/clarify/text' },
      visible: { path: '/ui/showClarifyText' },
    },
    {
      id: 'clarifyNav',
      component: 'Row',
      children: ['clarifyPrev', 'clarifyNext'],
      gap: 8,
      visible: { path: '/ui/showClarifyNav' },
    },
    {
      id: 'clarifyPrev',
      component: 'Button',
      child: 'clarifyPrevLabel',
      variant: 'text',
      action: {
        event: {
          name: 'eab_clarify_nav',
          context: {
            action: 'clarify_nav',
            direction: 'prev',
            sessionId: clarify?.sessionId ?? '',
            step: clarifyStep,
            index: clarifyIndex,
            selected: { path: '/clarify/selected' },
            text: { path: '/clarify/text' },
            blanks: { path: '/clarify/blanks' },
          },
        },
      },
      visible: { path: '/ui/showClarifyPrev' },
    },
    {
      id: 'clarifyPrevLabel',
      component: 'Text',
      text: '上一题',
      maxLine: 1,
    },
    {
      id: 'clarifyNext',
      component: 'Button',
      child: 'clarifyNextLabel',
      variant: 'text',
      action: {
        event: {
          name: 'eab_clarify_nav',
          context: {
            action: 'clarify_nav',
            direction: 'next',
            sessionId: clarify?.sessionId ?? '',
            step: clarifyStep,
            index: clarifyIndex,
            selected: { path: '/clarify/selected' },
            text: { path: '/clarify/text' },
            blanks: { path: '/clarify/blanks' },
          },
        },
      },
      visible: { path: '/ui/showClarifyNext' },
    },
    {
      id: 'clarifyNextLabel',
      component: 'Text',
      text: '下一题',
      maxLine: 1,
    },
    {
      id: 'clarifySubmit',
      component: 'Button',
      child: 'clarifySubmitLabel',
      action: {
        event: {
          name: 'eab_clarify_submit',
          context: {
            action: clarifyKind === 'multiple' ? 'clarify_multi' : 'clarify_text',
            sessionId: clarify?.sessionId ?? '',
            step: clarifyStep,
            index: clarifyIndex,
            // ChoicePicker/TextField 的值在客户端数据模型里，按钮点击时由 A2UI 解析成真实值。
            selected: { path: '/clarify/selected' },
            text: { path: '/clarify/text' },
            blanks: { path: '/clarify/blanks' },
          },
        },
      },
      visible: { path: '/ui/showClarifySubmit' },
    },
    {
      id: 'clarifySubmitLabel',
      component: 'Text',
      text: clarifyIsBatch ? '提交全部' : clarifyKind === 'multiple' ? '提交多选' : '提交答案',
      maxLine: 1,
    },
    // 用带背景/圆角的 Row 承载整个选项，并把 action 挂在 Row 上：
    // 这样整行都能点，不再只有文字宽度的小按钮；Button 的 child 只能放 Text，
    // 无法同时放标题和描述，也不方便做整行卡片。
    ...clarifyOptionIndexes.map((index) => ({
      id: `clarifyOptionCard${index}`,
      component: 'Row',
      children: [`clarifyOptionBody${index}`, `clarifyOptionArrow${index}`],
      gap: 8,
      align: 'center',
      padding: 12,
      cornerRadius: 12,
      backgroundColor: index === 0 ? '#141F7A4D' : '#0A1F7A4D',
      borderWidth: 1,
      borderColor: '#261F7A4D',
      visible: { path: `/ui/showClarifyOption${index}` },
      action: {
        event: clarifyIsBatch
          ? {
              name: 'eab_clarify_nav',
              context: {
                action: 'clarify_nav',
                // 题组单选：点选项先存草稿；非最后一页直接进下一题，最后一页只记选中。
                direction: clarifyIndex < clarifyTotal - 1 ? 'next' : 'pick',
                sessionId: clarify?.sessionId ?? '',
                step: clarifyStep,
                index: clarifyIndex,
                optionId: clarifyOptions[index]?.id ?? '',
                optionLabel: clarifyOptions[index]?.label ?? '',
                selected: { path: '/clarify/selected' },
                text: { path: '/clarify/text' },
              },
            }
          : {
              name: 'eab_clarify_select',
              // A2UI 的交互事件不会自动完成请求闭环，业务标识直接放进 context，
              // Stream 卡片回调里再从 cardPrivateData.params 校验并续跑同一会话。
              context: {
                action: 'clarify_select',
                sessionId: clarify?.sessionId ?? '',
                optionId: clarifyOptions[index]?.id ?? '',
                optionLabel: clarifyOptions[index]?.label ?? '',
              },
            },
      },
    })),
    ...clarifyOptionIndexes.map((index) => ({
      id: `clarifyOptionBody${index}`,
      component: 'Column',
      gap: 3,
      weight: 1,
      children: [`clarifyOptionLabel${index}`, `clarifyOptionDesc${index}`],
      visible: { path: `/ui/showClarifyOption${index}` },
    })),
    ...clarifyOptionIndexes.flatMap((index) => [
      {
        id: `clarifyOptionLabel${index}`,
        component: 'Text',
        text: { path: `/clarify/options/${index}/label` },
        maxLine: 2,
      },
      {
        id: `clarifyOptionDesc${index}`,
        component: 'Text',
        variant: 'caption',
        text: { path: `/clarify/options/${index}/description` },
        maxLine: 2,
        visible: { path: `/ui/showClarifyDesc${index}` },
      },
      {
        id: `clarifyOptionArrow${index}`,
        component: 'Text',
        text: '›',
        maxLine: 1,
        visible: { path: `/ui/showClarifyOption${index}` },
      },
    ]),
    {
      // 钉盘文件卡片：File 组件整行点击走 previewUrl，钉钉客户端会打开自己的
      // 在线预览页；url 仍保留给行尾打开按钮。
      id: 'attachmentBlock',
      component: 'Column',
      children: ['attachment0', 'attachment1', 'attachment2'],
      gap: 8,
      visible: { path: '/ui/showAttachments' },
    },
    ...[0, 1, 2].map((index) => ({
      id: `attachment${index}`,
      component: 'File',
      fileName: { path: `/attachments/${index}/fileName` },
      url: { path: `/attachments/${index}/url` },
      previewUrl: { path: `/attachments/${index}/previewUrl` },
      size: { path: `/attachments/${index}/size` },
      mimeType: { path: `/attachments/${index}/mimeType` },
      description: { path: `/attachments/${index}/description` },
      visible: { path: `/ui/showAttachment${index}` },
      fallbackMarkdown: '文件',
    })),
  ]
}

function a2uiMessage(payload: Record<string, unknown>): string {
  return JSON.stringify({ version: 'v1.0', ...payload })
}

export function buildDingTalkA2UIArtifactAnnotations(surfaceId: string): Array<{
  surfaceId: string
  componentId: string
  type: 'artifact'
}> {
  // 钉钉用标为 artifact 的组件生成会话列表里的文本；正文现在拆成多个段，
  // 每个 Markdown 段都标上，避免“只有表格没有正文”时摘要为空。
  return Array.from({ length: MAX_ANSWER_BLOCKS }, (_, index) => ({
    surfaceId,
    componentId: `answerText${index}`,
    type: 'artifact' as const,
  }))
}

export function buildDingTalkA2UICreateMessages(
  surfaceId: string,
  state: DingTalkRichCardState,
): string[] {
  return [
    a2uiMessage({
      createSurface: {
        surfaceId,
        catalogId: A2UI_CATALOG_ID,
      },
    }),
    a2uiMessage({
      updateDataModel: {
        surfaceId,
        path: '/',
        value: richCardData(state, true),
      },
    }),
    a2uiMessage({
      updateComponents: {
        surfaceId,
        components: richCardComponents(
          true,
          richThinkingDone(state),
          // 建卡时就带澄清/审批选项的卡（工具执行审批卡是典型：建卡即等人点按钮，
          // 之后不会再有更新帧）必须把 clarify 一起下发，否则选项组件根本不存在，
          // 用户只看到一段正文，没有任何可点的行。
          state.clarify,
          richToolRunning(state),
          state.thinkingMs,
          state.sessionId,
        ),
      },
    }),
  ]
}

export function buildDingTalkA2UIUpdateMessages(
  surfaceId: string,
  state: DingTalkRichCardState,
  active: boolean,
  previous?: DingTalkRichCardState,
): string[] {
  const data = richCardData(state, active)
  const previousData = previous ? richCardData(previous, active) : null
  const messages: string[] = []
  const pushData = (path: string, value: unknown, previousValue: unknown) => {
    if (previousData && value === previousValue) return
    messages.push(a2uiMessage({ updateDataModel: { surfaceId, path, value } }))
  }

  if (!previousData || JSON.stringify(data.answer) !== JSON.stringify(previousData.answer)) {
    messages.push(a2uiMessage({ updateDataModel: { surfaceId, path: '/answer', value: data.answer } }))
  }
  pushData('/process/text', data.process.text, previousData?.process.text)
  pushData('/process/preview', data.process.preview, previousData?.process.preview)
  pushData('/process/header', data.process.header, previousData?.process.header)
  // UI 字段逐项更新，不整份下发：用户点开后服务端仍以为 processExpanded=false，
  // 整份 /ui 会在下一帧把刚展开的面板重新收起。
  // 没有上一帧时（首次渲染 / resume / 澄清卡收口）整份下发一次即可；
  // 题组有 3 道题时逐项 /ui 会把消息数推到 100+，被钉钉以 param.invalid 拒绝。
  if (previousData) {
    for (const key of Object.keys(data.ui) as Array<keyof DingTalkRichCardData['ui']>) {
      pushData(`/ui/${String(key)}`, data.ui[key], previousData.ui[key])
    }
  } else {
    messages.push(a2uiMessage({ updateDataModel: { surfaceId, path: '/ui', value: data.ui } }))
  }
  if (!previousData || JSON.stringify(data.attachments) !== JSON.stringify(previousData.attachments)) {
    pushData('/attachments', data.attachments, previousData?.attachments)
  }
  if (!previousData || JSON.stringify(data.clarify) !== JSON.stringify(previousData.clarify)) {
    pushData('/clarify', data.clarify, previousData?.clarify)
  }

  // 只在“某个面板的结构/标题真的变了”时重发对应组件；纯流式阶段只更新数据。
  // 工具开始/结束不再顺带重发思考面板，避免把正在播放的标题流光打断。
  // 思考/工具标题和首句都在数据路径里，纯流式只更新数据即可；
  // 但标题流光（textEffect）是组件静态属性，进入/离开“进行中”时必须重发头部组件。
  // 澄清区会换组件 ID（输入框按页重建），也需要重发对应组件。
  const finalFrame = !active
  const thinkingChanged =
    !previous ||
    Boolean(state.thinkingDone) !== Boolean(previous.thinkingDone) ||
    Math.max(0, Math.trunc(Number(state.thinkingMs) || 0)) !==
      Math.max(0, Math.trunc(Number(previous.thinkingMs) || 0))
  const toolsChanged =
    !previous ||
    (state.tools ?? []).length !== (previous.tools ?? []).length ||
    JSON.stringify(state.toolDetails ?? []) !== JSON.stringify(previous.toolDetails ?? [])
  const clarifyChanged =
    Boolean(state.clarify || previous?.clarify) &&
    (finalFrame ||
      !previous ||
      JSON.stringify(state.clarify ?? null) !== JSON.stringify(previous.clarify ?? null))
  if (thinkingChanged || toolsChanged || clarifyChanged) {
    const terminal = richCardComponents(
      active,
      Boolean(data.thinkingDone),
      state.clarify,
      richToolRunning(state),
      state.thinkingMs,
      state.sessionId,
    )
    const structuralIds = new Set<string>()
    // 思考/工具状态变化都只影响同一条入口的标题与流光。
    if (thinkingChanged || toolsChanged) structuralIds.add('processHeader')
    if (clarifyChanged) {
      // 输入框 ID 带页序号，不能再靠固定 ID 列表筛选；澄清区变化时整体重发 clarify* 组件。
      for (const component of terminal) {
        const id = String(component.id ?? '')
        if (id.startsWith('clarify')) structuralIds.add(id)
      }
    }
    if (structuralIds.size > 0) {
      messages.push(
        a2uiMessage({
          updateComponents: {
            surfaceId,
            components: terminal.filter((component) => structuralIds.has(String(component.id))),
          },
        }),
      )
    }
  }
  return messages
}

/**
 * 终态/活跃兜底：把数据压到 11 条以内。钉钉单次 update 超过 100 条会统一报
 * param.invalid；正文/头部/附件/澄清外，UI 显隐整包下发一次即可。
 */
function compactDataMessages(
  surfaceId: string,
  state: DingTalkRichCardState,
  active: boolean,
): string[] {
  const data = richCardData(state, active)
  return [
    a2uiMessage({ updateDataModel: { surfaceId, path: '/answer', value: data.answer } }),
    a2uiMessage({ updateDataModel: { surfaceId, path: '/process/text', value: data.process.text } }),
    a2uiMessage({ updateDataModel: { surfaceId, path: '/process/preview', value: data.process.preview } }),
    a2uiMessage({ updateDataModel: { surfaceId, path: '/process/header', value: data.process.header } }),
    a2uiMessage({ updateDataModel: { surfaceId, path: '/ui', value: data.ui } }),
    a2uiMessage({ updateDataModel: { surfaceId, path: '/attachments', value: data.attachments } }),
    a2uiMessage({ updateDataModel: { surfaceId, path: '/clarify', value: data.clarify } }),
    // 整包刷新不再强制收起：展开态由卡片实例自己记，用户点开后继续流式也不回弹。
    a2uiMessage({
      updateDataModel: { surfaceId, path: '/ui/processExpanded', value: Boolean(data.ui.processExpanded) },
    }),
  ]
}

function compactFinalDataMessages(surfaceId: string, state: DingTalkRichCardState): string[] {
  return compactDataMessages(surfaceId, state, false)
}

/**
 * 钉钉新版 A2UI AI 卡片。需要应用开通 AICard.Instance.Write；
 * 旧模板卡不支持折叠面板，所以这里单独走 /v1.0/card/ai/instances/*。
 */
export class DingTalkAICardStream {
  private phase: 'idle' | 'active' | 'finishing' | 'finished' | 'failed' = 'idle'
  private cardInstanceId = ''
  private surfaceId = ''
  private pendingState: DingTalkRichCardState | null = null
  private lastSentState: DingTalkRichCardState | null = null
  private pendingSince = 0
  private lastSentChars = 0
  private scheduled: NodeJS.Timeout | null = null
  private worker: Promise<void> | null = null
  private finishPromise: Promise<boolean> | null = null
  private closing = false
  private lastUpdateAt = 0
  /** 连续刷新失败次数；瞬时网络错误不应直接判死整张流式卡。 */
  private updateFailures = 0
  /** 失败退避到期时间；期间保持最新状态待发，不提前打接口。 */
  private retryAt = 0
  /** 某些卡片对 updateComponents 组合返回 400 时，后续只推数据。 */
  private skipComponentUpdates = false
  /** 用户是否展开过“思考与工具”面板；每一帧都沿用，避免点开后又被收回。 */
  private panelExpanded = false
  /** 单条数据也被拒时，降级为整包数据刷新，保证卡片仍能继续流式。 */
  private compactUpdates = false

  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly userId: string,
    private readonly robotCode: string,
    private readonly logger: Pick<Console, 'warn'> = console,
  ) {}

  get providerMessageIds(): string[] {
    return this.cardInstanceId ? [this.cardInstanceId] : []
  }

  private async token(): Promise<string> {
    return dingTalkAccessToken(this.appId, this.appSecret)
  }

  private async cardRequest(
    path: string,
    options: { method?: string; token: string; body: unknown },
  ): Promise<Record<string, unknown>> {
    try {
      return await requestJson(`${DINGTALK_API}${path}`, options)
    } catch (error) {
      if (!(error instanceof DingTalkHttpError) || error.status !== 403) throw error
      await sleep(1_000)
      return requestJson(`${DINGTALK_API}${path}`, options)
    }
  }

  private async putUpdate(
    inputState: DingTalkRichCardState,
    flowStatus: string,
    active: boolean,
    previous?: DingTalkRichCardState | null,
    forceTree = false,
  ): Promise<boolean> {
    // 展开态跟着卡片实例走：用户点开后，后续流式帧和整包刷新都不能把它收回。
    const state = this.panelExpanded
      ? { ...inputState, processExpanded: true }
      : inputState
    if (this.compactUpdates && isActiveFlowStatus(flowStatus)) {
      await this.putUpdateMessages(compactDataMessages(this.surfaceId, state, true), flowStatus)
      return true
    }
    let messages = buildDingTalkA2UIUpdateMessages(
      this.surfaceId,
      state,
      active,
      A2UI_DELTA_UPDATES && previous ? previous : undefined,
    )
    if (this.skipComponentUpdates) {
      messages = messages.filter((message) => !message.includes('"updateComponents"'))
    }
    // 活跃态一次只能发一条，消息数过多时要先压成整包数据（答案/思考/工具/UI/附件/澄清六类），
    // 否则 100 条澄清字段会变成 100 次 update 请求，既慢又容易触发流控。
    if (isActiveFlowStatus(flowStatus) && messages.length > 12) {
      messages = compactDataMessages(this.surfaceId, state, true)
    }
    // 续用旧卡时组件树可能还是上一版（思考、工具两块折叠行）：
    // 这里整棵下发一次，把 rootColumn 换成新的单一过程面板。
    if (forceTree) {
      messages = messages.filter((message) => !message.includes('"updateComponents"'))
      messages.push(
        a2uiMessage({
          updateComponents: {
            surfaceId: this.surfaceId,
            components: richCardComponents(
              active,
              richThinkingDone(state),
              state.clarify,
              richToolRunning(state),
              state.thinkingMs,
              state.sessionId,
            ).filter((component) => String(component.id ?? '') !== 'root'),
          },
        }),
      )
    }
    if (messages.length === 0) return false
    try {
      await this.putUpdateMessages(messages, flowStatus)
      return true
    } catch (error) {
      if (
        !isActiveFlowStatus(flowStatus) ||
        !(error instanceof DingTalkHttpError) ||
        error.status !== 400
      ) {
        throw error
      }
      console.info('[eab] 钉钉 A2UI 更新被拒，尝试降级：', error.message)
      // 第一层：先去掉 updateComponents，只推数据。历史上终态帧带组件时
      // 多次出现 400，去掉组件后同一批数据可以正常更新。
      const dataOnly = messages.filter((message) => !message.includes('"updateComponents"'))
      if (dataOnly.length > 0 && dataOnly.length !== messages.length) {
        try {
          await this.putUpdateMessages(dataOnly, flowStatus)
          this.skipComponentUpdates = true
          console.info('[eab] 钉钉 A2UI 组件更新被拒，本次及后续改为只推数据')
          return true
        } catch (retryError) {
          error = retryError
        }
      }
      // 第二层：单条 updateDataModel 仍被拒时，整包刷新数据与 UI 显隐，
      // 避免同一非法字段反复重试；后续帧也走这条紧凑路径。
      try {
        await this.putUpdateMessages(compactDataMessages(this.surfaceId, state, true), flowStatus)
        this.skipComponentUpdates = true
        this.compactUpdates = true
        console.info('[eab] 钉钉 A2UI 数据更新被拒，已降级为整包数据刷新')
        return true
      } catch (compactError) {
        throw compactError
      }
    }
  }

  private async putUpdateMessages(
    messages: string[],
    flowStatus: string,
    options: { allowChunks?: boolean } = {},
  ): Promise<void> {
    if (messages.length === 0) return
    // 活跃帧可能因为 24 块正文 + 澄清题组超过 95 条；按条数与字节拆成多个
    // 连续 update。终态不拆，避免第一包就把卡片收口、后续包变成非法更新。
    const allowChunks = options.allowChunks ?? isActiveFlowStatus(flowStatus)
    // 真机验证：INPUTTING/CONFIRMING 等活跃状态下，单次 update 只接受 1 条
    // a2uiMessages；2 条起稳定返回 400 param.invalid（终态 FINISH 可多条）。
    // 因此活跃帧必须逐条拆成独立请求，每条各带新的 outUpdateId。
    const onePerRequest = isActiveFlowStatus(flowStatus)
    const chunks = onePerRequest ? messages.map((message) => [message]) : allowChunks ? chunkA2uiMessages(messages) : [messages]
    const token = await this.token()
    let sent = 0
    let lastError: unknown = null
    for (const [index, chunk] of chunks.entries()) {
      try {
        await this.cardRequest('/v1.0/card/ai/instances/update', {
          method: 'PUT',
          token,
          body: {
            outTrackId: this.cardInstanceId,
            outUpdateId: randomUUID(),
            flowStatus,
            a2uiMessages: chunk,
          },
        })
        sent += 1
      } catch (error) {
        if (error instanceof DingTalkHttpError && error.status === 400) {
          const paths = chunk.slice(0, 6).map(a2uiMessagePath).join(',')
          this.logger.warn?.(
            `[eab] 钉钉 A2UI 更新被拒：outTrackId=${this.cardInstanceId} phase=${this.phase} flowStatus=${flowStatus} 批次=${index + 1}/${chunks.length} 消息数=${chunk.length} 字节=${a2uiMessagesBytes(chunk)} 含组件=${chunk.some((message) => message.includes('"updateComponents"'))} 路径=${paths} 错误=${(error as Error).message}`,
          )
        }
        lastError = error
        // 只有明确的 HTTP 400 才按“单条坏字段”跳过；网络错误/5xx 仍应让整帧失败，
        // 由外层退避重试，避免把断网误判成内容非法。
        if (onePerRequest && chunks.length > 1 && error instanceof DingTalkHttpError && error.status === 400) {
          continue
        }
        throw error
      }
    }
    if (sent === 0 && lastError) throw lastError
  }

  /**
   * 会话列表文本的主路径是 create 时把 answer 组件标成 artifact；
   * lastMessageI18n 作为国际化摘要补充在收口后刷新。
   */
  private async putLastMessage(summary: string): Promise<void> {
    const token = await this.token()
    const updated = await this.cardRequest('/v1.0/card/instances/spaces', {
      method: 'PUT',
      token,
      body: {
        outTrackId: this.cardInstanceId,
        imRobotOpenSpaceModel: {
          supportForward: false,
          lastMessageI18n: { ZH_CN: summary, EN_US: summary },
        },
      },
    })
    if (updated.result === false) throw new Error('钉钉卡片场域信息未更新（result=false）')
    // 摘要正文是用户私人内容：不写终端、不写日志，只留长度便于判断是否更新成功。
    console.info(`[eab] 钉钉 A2UI 外层摘要已更新 len=${summary.length}`)
  }

  /**
   * 只推进 flowStatus，不重发正文：会话列表的“正在回复中…”由这个状态决定。
   * 数据字段沿用当前渲染值（面板展开态），既满足接口至少一条消息的要求，
   * 也不会把用户刚展开的过程面板收回去。
   */
  private async putFlowStatus(status: string): Promise<void> {
    await this.putUpdateMessages([
      a2uiMessage({
        updateDataModel: {
          surfaceId: this.surfaceId,
          path: '/ui/processExpanded',
          value: Boolean(this.panelExpanded),
        },
      }),
    ], status)
  }

  /**
   * flowStatus 枚举名以接口实际校验为准。FINISH 本身是合法值（已用真实卡验证 200），
   * 但在终态帧里同时带 updateComponents 时，钉钉会返回 400 且错误文案仍是
   * “flowStatus is not valid”。因此整包失败后依次降级：只发数据消息 -> 只推进状态，
   * 保证已经在流式阶段渲染的正文能被正常收口，不再回退成第二条纯文本。
   */
  private async putFinalStatus(
    state: DingTalkRichCardState,
    candidates: string[],
  ): Promise<void> {
    let lastError: unknown = null
    for (const status of candidates) {
      try {
        // 终态必须沿用上一帧做增量：整份 data 有 100+ 条 updateDataModel，
        // 钉钉会直接返回 param.invalid（错误文案却常被误读成 flowStatus 非法）。
        await this.putUpdate(state, status, false, this.lastSentState)
        return
      } catch (error) {
        lastError = error
        if (!(error instanceof DingTalkHttpError) || error.status !== 400) throw error
        // FINISH 已经是实测合法的终态名；它失败说明是消息体而不是枚举名，直接降级。
        if (status === A2UI_STATUS.finished) break
      }
    }

    // 只有完成态才做上面两条降级；失败态仍按原候选名尝试，失败就交给调用方处理。
    if (!candidates.includes(A2UI_STATUS.finished)) {
      throw lastError instanceof Error ? lastError : new Error('A2UI 终态更新失败')
    }

    // 降级 1：去掉 updateComponents，只把数据模型推到终态。
    // 仍然优先用增量；增量仍超限时退回到 9 条左右的紧凑终态数据。
    try {
      let messages = buildDingTalkA2UIUpdateMessages(
        this.surfaceId,
        state,
        false,
        A2UI_DELTA_UPDATES ? this.lastSentState ?? undefined : undefined,
      ).filter((message) => !message.includes('"updateComponents"'))
      if (messages.length > A2UI_MAX_MESSAGES) {
        messages = compactFinalDataMessages(this.surfaceId, state)
      }
      if (messages.length > 0) {
        await this.putUpdateMessages(messages, A2UI_STATUS.finished)
        this.lastSentState = cloneRichState(state)
        return
      }
    } catch (error) {
      lastError = error
      this.logger.warn?.('[eab] 钉钉 A2UI 终态数据更新失败，继续仅推进状态：', (error as Error).message)
    }

    // 降级 2：正文已经由流式帧写入时，只切状态即可；这条请求已实测 200。
    try {
      await this.putUpdateMessages(
        [
          a2uiMessage({
            updateDataModel: {
              surfaceId: this.surfaceId,
              path: '/ui/showProcess',
              value: true,
            },
          }),
        ],
        A2UI_STATUS.finished,
      )
      return
    } catch (error) {
      lastError = error
    }

    throw lastError instanceof Error ? lastError : new Error('A2UI 终态更新失败')
  }

  /** 先建卡并投放，首帧即带上折叠面板，避免先出现一条纯文字再补卡。 */
  async start(
    initialState: DingTalkRichCardState,
    conversationSummary?: string,
    options: { outTrackId?: string; surfaceId?: string } = {},
  ): Promise<boolean> {
    if (this.phase !== 'idle') return false
    if (Date.now() < a2uiDisabledUntil) {
      this.phase = 'failed'
      return false
    }
    try {
      const token = await this.token()
      const provided = String(options.outTrackId ?? '').trim()
      const suffix = provided
        ? provided.startsWith('eab_a2ui_')
          ? provided.slice('eab_a2ui_'.length)
          : ''
        : randomUUID().replace(/-/g, '')
      if (!suffix) {
        this.phase = 'failed'
        return false
      }
      const outTrackId = provided || `eab_a2ui_${suffix}`
      const surfaceId = String(options.surfaceId ?? '').trim() || `${A2UI_SURFACE_PREFIX}${suffix}`
      const robotCode = this.robotCode || this.appId
      const state = cloneRichState(initialState)
      const summary = conversationSummary || 'EAB 企业智能助手'
      const created = await this.cardRequest('/v1.0/card/ai/instances/createAndDeliver', {
        token,
        body: {
          userIdType: 1,
          outTrackId,
          openSpaceId: `dtv1.card//im_robot.${this.userId}`,
          imRobotOpenDeliverModel: { robotCode },
          // 会话列表文本由 a2uiAnnotations 标为 artifact 的 answer 组件生成；
          // lastMessageI18n 仍保留为国际化摘要，收口后再用 /v1.0/card/instances/spaces 更新。
          imRobotOpenSpaceModel: {
            supportForward: false,
            lastMessageI18n: { ZH_CN: summary, EN_US: summary },
          },
          protocolVersion: '1.0',
          flowStatus: A2UI_STATUS.processing,
          a2uiMessages: buildDingTalkA2UICreateMessages(surfaceId, state),
          a2uiAnnotations: buildDingTalkA2UIArtifactAnnotations(surfaceId),
          summary,
          callbackType: 'STREAM',
        },
      })

      const delivery = (created.result as { deliverResults?: Array<{ success?: boolean; errorMsg?: string }> } | undefined)
        ?.deliverResults?.[0]
      if (delivery && delivery.success === false) {
        throw new Error(delivery.errorMsg || '钉钉 A2UI 卡片没有投递成功')
      }

      this.cardInstanceId = outTrackId
      this.surfaceId = surfaceId
      this.phase = 'active'
      this.lastUpdateAt = Date.now()
      this.lastSentState = cloneRichState(state)
      this.lastSentChars = richTextLength(state)
      a2uiDisabledUntil = 0
      this.updateFailures = 0
      this.retryAt = 0
      this.skipComponentUpdates = false
      this.compactUpdates = false
      registerLiveA2UICard(outTrackId, this)
      console.info('[eab] 钉钉 A2UI 新卡已创建：', outTrackId, 'initial=PROCESSING')
      return true
    } catch (error) {
      this.phase = 'failed'
      if (
        error instanceof DingTalkHttpError &&
        error.status === 403 &&
        /AICard\.Instance\.Write|AICard/i.test(error.message)
      ) {
        a2uiDisabledUntil = Date.now() + A2UI_PERMISSION_COOLDOWN_MS
      }
      this.logger.warn?.('[eab] 钉钉 A2UI 卡片创建失败，回退旧卡片：', (error as Error).message)
      return false
    }
  }

  /**
   * 切换“思考与工具”面板的显隐，不重建整张卡。
   * 展开态记在卡片实例上，后续流式/整包刷新都沿用，避免刚点开就被下一帧收回。
   */
  async togglePanel(
    outTrackId: string,
    panel: 'process' | 'thinking' | 'tools',
    expanded: boolean,
  ): Promise<boolean> {
    const id = String(outTrackId ?? '').trim()
    if (!id.startsWith('eab_a2ui_')) return false
    // 旧卡片发的是 thinking / tools，现在都归到同一块过程面板。
    if (panel !== 'process' && panel !== 'thinking' && panel !== 'tools') return false
    this.cardInstanceId = id
    this.surfaceId = `${A2UI_SURFACE_PREFIX}${id.slice('eab_a2ui_'.length)}`
    this.panelExpanded = Boolean(expanded)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const token = await this.token()
        await this.cardRequest('/v1.0/card/ai/instances/update', {
          method: 'PUT',
          token,
          body: {
            outTrackId: id,
            outUpdateId: randomUUID(),
            // 面板切换只是改一处数据，卡片该继续活跃还是已经收口要按相位决定：
            // 就地收口的卡仍是 PROCESSING，只有真正 FINISH 过的卡才发 FINISH。
            // 错发 FINISH 会把整卡锁死，错发 INPUTTING 最多被 400 拒绝一次。
            flowStatus: settledA2UICards.has(id)
              ? A2UI_STATUS.processing
              : closedA2UICards.has(id)
                ? A2UI_STATUS.finished
                : A2UI_STATUS.inputting,
            a2uiMessages: [
              a2uiMessage({
                updateDataModel: {
                  surfaceId: this.surfaceId,
                  path: '/ui/processExpanded',
                  value: Boolean(expanded),
                },
              }),
            ],
          },
        })
        return true
      } catch (error) {
        // 真机上偶发 system.dependencyUnavailable（500），通常是卡片收口与点击
        // 同时打到更新接口；退避一次再试，失败才交给回调层提示。
        if (attempt === 0 && error instanceof DingTalkHttpError && error.status >= 500) {
          await sleep(300)
          continue
        }
        this.logger.warn?.('[eab] 钉钉 A2UI 面板切换失败：', (error as Error).message)
        return false
      }
    }
    return false
  }

  /**
   * 用户点击澄清按钮后复用原卡片，而不是再发一条新消息。
   * surfaceId 与 outTrackId 的 suffix 在创建时一一对应，这里按同一规则还原。
   */
  async resume(outTrackId: string, initialState: DingTalkRichCardState): Promise<boolean> {
    if (this.phase !== 'idle') return false
    const id = String(outTrackId ?? '').trim()
    if (!id.startsWith('eab_a2ui_')) return false
    const suffix = id.slice('eab_a2ui_'.length)
    if (!suffix) return false
    this.cardInstanceId = id
    this.surfaceId = `${A2UI_SURFACE_PREFIX}${suffix}`
    this.phase = 'active'
    const state = cloneRichState(initialState)
    this.lastSentState = null
    this.lastSentChars = 0
    this.lastUpdateAt = 0
    // 新的一轮从头收起；同时整棵组件树下发，覆盖上一版“思考/工具”两行结构。
    this.panelExpanded = Boolean(initialState.processExpanded)
    try {
      // 续用旧卡继续产出：卡片已存在，状态用 INPUTTING，不能再退回创建态。
      await this.putUpdate(state, A2UI_STATUS.inputting, true, null, true)
      this.lastSentState = state
      this.lastSentChars = richTextLength(state)
      this.lastUpdateAt = Date.now()
      this.updateFailures = 0
      this.retryAt = 0
      this.skipComponentUpdates = false
      this.compactUpdates = false
      registerLiveA2UICard(id, this)
      console.info('[eab] 钉钉 A2UI 卡片已续用：', id)
      return true
    } catch (error) {
      this.phase = 'failed'
      unregisterLiveA2UICard(id)
      this.logger.warn?.('[eab] 钉钉 A2UI 卡片续用失败：', (error as Error).message)
      return false
    }
  }

  /**
   * 题组翻页：只更新同一张卡的当前页，不触发模型。
   * 与 resume 不同，这里不要求客户端 phase=idle，因为卡片还在等待用户作答。
   */
  /**
   * 网页工作台已经作答时，把同一张澄清卡真正收口成完成态。
   * 不能复用 updateClarify：那条路径刻意保持 PROCESSING 以便继续翻页，
   * 用在“网页已答完”的场景会让钉钉卡片一直停在处理中。
   */
  async completeClarify(outTrackId: string, state: DingTalkRichCardState): Promise<boolean> {
    const id = String(outTrackId ?? '').trim()
    if (!id.startsWith('eab_a2ui_')) return false
    this.cardInstanceId = id
    this.surfaceId = `${A2UI_SURFACE_PREFIX}${id.slice('eab_a2ui_'.length)}`
    try {
      this.compactUpdates = false
      this.skipComponentUpdates = false
      await this.putFinalStatus(cloneRichState(state), [A2UI_STATUS.finished])
      this.phase = 'finished'
      return true
    } catch (error) {
      this.logger.warn?.('[eab] 钉钉澄清卡片收口失败：', (error as Error).message)
      return false
    }
  }

  async updateClarify(outTrackId: string, state: DingTalkRichCardState): Promise<boolean> {
    const id = String(outTrackId ?? '').trim()
    if (!id.startsWith('eab_a2ui_')) return false
    this.cardInstanceId = id
    this.surfaceId = `${A2UI_SURFACE_PREFIX}${id.slice('eab_a2ui_'.length)}`
    try {
      this.compactUpdates = false
      this.skipComponentUpdates = false
      // 题组翻页仍在等待用户作答：保持 PROCESSING，只换数据与组件，不推进终态。
      // 真机上 CONFIRMING 不在该接口接受的枚举内，会让整次更新失败并回退成文字。
      await this.putUpdate(state, A2UI_STATUS.processing, true, null)
      return true
    } catch (error) {
      this.logger.warn?.('[eab] 钉钉题组翻页更新失败：', (error as Error).message)
      return false
    }
  }

  /**
   * 续用失败后尽力收口原卡。瞬时失败时旧卡还能从「处理中」拉回来；
   * 卡片确实失效时这次调用也会失败，调用方仍会新建卡，保证用户拿到回答。
   */
  async closeAfterResumeFailure(outTrackId: string, text: string): Promise<boolean> {
    const id = String(outTrackId ?? '').trim()
    if (!id.startsWith('eab_a2ui_')) return false
    if (this.phase === 'finished') return false
    this.cardInstanceId = id
    this.surfaceId = `${A2UI_SURFACE_PREFIX}${id.slice('eab_a2ui_'.length)}`
    this.phase = 'failed'
    try {
      return await this.fail(text)
    } catch (error) {
      this.logger.warn('[eab] 钉钉 A2UI 旧卡收口失败：', (error as Error).message)
      return false
    }
  }

  /**
   * 把一张已经收口的卡改写成“这一轮被打断”的说明。
   *
   * 真机验证（2026-12-05）：FINISH 的卡接受 FINISH 更新（正文能改），
   * INPUTTING 一律 400。所以只能覆盖一次，不能把终态卡拉回流式。
   */
  async overwriteAnswer(outTrackId: string, text: string): Promise<boolean> {
    const id = String(outTrackId ?? '').trim()
    if (!id.startsWith('eab_a2ui_')) return false
    this.cardInstanceId = id
    this.surfaceId = `${A2UI_SURFACE_PREFIX}${id.slice('eab_a2ui_'.length)}`
    try {
      const token = await this.token()
      await this.cardRequest('/v1.0/card/ai/instances/update', {
        method: 'PUT',
        token,
        body: {
          outTrackId: id,
          outUpdateId: randomUUID(),
          flowStatus: A2UI_STATUS.finished,
          a2uiMessages: [
            a2uiMessage({
              updateDataModel: { surfaceId: this.surfaceId, path: '/answer', value: text },
            }),
          ],
        },
      })
      console.info('[eab] 已收口的钉钉 A2UI 卡片已改写成中断说明：', id)
      return true
    } catch (error) {
      this.logger.warn?.('[eab] 钉钉 A2UI 旧卡改写失败：', (error as Error).message)
      return false
    }
  }

  /** 退出前给活跃卡发一帧说明，保持 INPUTTING，重启后可继续在同一张卡里续写。 */
  async pingActive(text: string): Promise<boolean> {
    if (this.phase !== 'active' || !this.cardInstanceId) return false
    const base = cloneRichState(
      this.lastSentState ?? {
        answer: '',
        reasoning: '',
        tools: [],
        thinkingDone: false,
        toolDetails: [],
        sessionId: '',
      },
    )
    try {
      await this.putUpdate({ ...base, answer: text }, A2UI_STATUS.inputting, true, null)
      return true
    } catch {
      return false
    }
  }

  private schedule(): void {
    if (this.phase !== 'active' || this.worker || this.pendingState === null) return
    if (this.lastSentState && !richStateChanged(this.pendingState, this.lastSentState)) return
    if (this.scheduled) {
      clearTimeout(this.scheduled)
      this.scheduled = null
    }
    const now = Date.now()
    if (this.retryAt > now) {
      this.scheduled = setTimeout(() => {
        this.scheduled = null
        this.drain()
      }, this.retryAt - now)
      return
    }
    this.retryAt = 0
    const elapsed = now - this.lastUpdateAt
    const newChars = richTextLength(this.pendingState) - this.lastSentChars
    const structureChanged = this.lastSentState
      ? richStructureChanged(this.pendingState, this.lastSentState)
      : true
    const enoughChars = newChars >= MIN_UPDATE_CHARS
    const waitedEnough = this.pendingSince > 0 && now - this.pendingSince >= MAX_UPDATE_WAIT_MS
    if (!enoughChars && !waitedEnough && !structureChanged) {
      const wait = Math.max(0, this.pendingSince + MAX_UPDATE_WAIT_MS - now)
      this.scheduled = setTimeout(() => {
        this.scheduled = null
        this.drain()
      }, wait)
      return
    }
    const delay = Math.max(0, UPDATE_INTERVAL_MS - elapsed)
    if (delay > 0) {
      this.scheduled = setTimeout(() => {
        this.scheduled = null
        this.drain()
      }, delay)
      return
    }
    this.drain()
  }

  private drain(): void {
    if (this.phase !== 'active' || this.worker || this.pendingState === null) return
    const state = this.pendingState
    this.pendingState = null
    this.pendingSince = 0
    this.worker = this.putUpdate(state, A2UI_STATUS.inputting, true, this.lastSentState)
      .then((sent) => {
        if (!sent) return
        this.lastSentState = state
        this.lastSentChars = richTextLength(state)
        this.lastUpdateAt = Date.now()
        this.updateFailures = 0
        this.retryAt = 0
      })
      .catch((error) => {
        if (this.phase !== 'active') return
        this.updateFailures += 1
        const failures = this.updateFailures
        if (failures >= A2UI_MAX_UPDATE_FAILURES) {
          this.logger.warn?.(
            `[eab] 钉钉 A2UI 卡片更新失败（第 ${failures} 次，停止流式，保留卡片等待终态）：`,
            (error as Error).message,
          )
          this.phase = 'failed'
          return
        }
        const retryDelay = A2UI_RETRY_DELAYS_MS[failures - 1] ?? 2000
        console.info(
          `[eab] 钉钉 A2UI 卡片更新失败（第 ${failures}/${A2UI_MAX_UPDATE_FAILURES} 次，${retryDelay}ms 后重试）：`,
          (error as Error).message,
        )
        // 建卡后立刻刷新可能撞上卡片尚未就绪；按 200/900/2000ms 退避，
        // 覆盖官方示例“创建后等待 3 秒再更新”的就绪窗口。
        if (this.pendingState === null) this.pendingState = cloneRichState(state)
        this.retryAt = Date.now() + retryDelay
        // 失败也算一次发送窗口，避免退避期间又被 150ms 调度器提前拉起。
        this.lastUpdateAt = Date.now()
      })
      .finally(() => {
        this.worker = null
        if (this.phase === 'active' && this.pendingState !== null) this.schedule()
      })
  }

  update(state: DingTalkRichCardState): void {
    if (this.phase !== 'active') return
    if (this.lastSentState && !richStateChanged(state, this.lastSentState)) return
    if (this.pendingState === null) this.pendingSince = Date.now()
    this.pendingState = cloneRichState(state)
    this.schedule()
  }

  async finish(finalState: DingTalkRichCardState, conversationSummary?: string): Promise<boolean> {
    if (this.phase === 'finished') return true
    if (this.phase === 'finishing') return this.finishPromise ?? false
    // 刷新连续失败后仍允许尝试终态：否则卡片会永久停在 PROCESSING，
    // 客户端表现就是“文字停在处理中不动”。
    if (!this.cardInstanceId || (this.phase !== 'active' && this.phase !== 'failed')) return false

    this.phase = 'finishing'
    this.updateFailures = 0
    this.pendingState = null
    if (this.scheduled) {
      clearTimeout(this.scheduled)
      this.scheduled = null
    }
    const summary = conversationSummary ? dingTalkConversationSummary(conversationSummary) : ''
    const active = this.worker
    this.finishPromise = (async () => {
      if (active) await active
      if (this.phase !== 'finishing') return false
      try {
        /**
         * 带澄清选项的卡片不能收口成 FINISH：用户点击后还要在同一张卡上继续。
         * 钉钉真机上，已完成卡片不接受回退，也不接受 CONFIRMING 这类中间枚举；
         * 这里沿用此前验证过的 PROCESSING，只把 spinner 关掉并渲染选项，
         * 下一轮回调直接对同一个 outTrackId 继续 update。
         */
        if (finalState.clarify) {
          await this.putUpdate(cloneRichState(finalState), A2UI_STATUS.processing, false, null)
          settledA2UICards.add(this.cardInstanceId)
          rememberClarifyCard(this.cardInstanceId, finalState.clarify)
          if (summary) {
            try {
              await this.putLastMessage(summary)
            } catch (error) {
              this.logger.warn?.('[eab] 钉钉 A2UI 卡片更新外层摘要失败：', (error as Error).message)
            }
          }
          this.phase = 'finished'
          return true
        }
        /**
         * 收口分两步：先写一帧 PROCESSING 把正文与过程落卡（这一帧失败也能重来），
         * 再单独把 flowStatus 推到 FINISH。钉钉会话列表的副标题跟 flowStatus 走，
         * 只停在 PROCESSING 就会一直显示“正在回复中…”，看不到这一轮的回复正文。
         * FINISH 后仍接受 FINISH 状态的数据更新，所以展开过程照常可用。
         */
        await this.putUpdate(cloneRichState(finalState), A2UI_STATUS.processing, false, this.lastSentState)
        settledA2UICards.add(this.cardInstanceId)
        rememberClarifyCard(this.cardInstanceId, finalState.clarify)
        // 外层摘要失败不能让已经收口的卡片回退成文字消息。
        if (summary) {
          try {
            await this.putLastMessage(summary)
          } catch (error) {
            this.logger.warn?.('[eab] 钉钉 A2UI 卡片更新外层摘要失败：', (error as Error).message)
          }
        }
        try {
          await this.putFlowStatus(A2UI_STATUS.finished)
          settledA2UICards.delete(this.cardInstanceId)
          this.phase = 'finished'
          unregisterLiveA2UICard(this.cardInstanceId)
        } catch (error) {
          // 收不上 FINISH 时保留 PROCESSING：卡片至少还能展开过程，不能整卡作废。
          this.logger.warn?.('[eab] 钉钉 A2UI 终态未推进，保留处理中：', (error as Error).message)
          this.phase = 'finished'
          return true
        }
        return true
      } catch (error) {
        this.phase = 'failed'
        unregisterLiveA2UICard(this.cardInstanceId)
        this.logger.warn?.('[eab] 钉钉 A2UI 卡片收口失败：', (error as Error).message)
        return false
      }
    })()
    return this.finishPromise
  }

  async fail(text: string): Promise<boolean> {
    if (this.phase === 'finished' || !this.cardInstanceId || this.closing) return false
    this.phase = 'failed'
    this.closing = true
    this.pendingState = null
    if (this.scheduled) {
      clearTimeout(this.scheduled)
      this.scheduled = null
    }
    if (this.worker) await this.worker.catch(() => undefined)
    unregisterLiveA2UICard(this.cardInstanceId)
    const results = await Promise.allSettled([
      this.putFinalStatus({ answer: text, reasoning: '', tools: [] }, [A2UI_STATUS.failed, 'ERROR']),
    ])
    this.closing = false
    return results.some((result) => result.status === 'fulfilled')
  }
}

/** 钉钉机器人给用户消息打表情标签；openMsgId 与 openConversationId 缺一不可。 */
const REACTION_NAME = {
  thinking: '🤔思考中',
  done: '✅已完成',
  error: '❌处理失败',
} as const
const REACTION_TEXT_ID = '2659900'
const REACTION_BACKGROUND_ID = 'im_bg_1'

export class DingTalkReaction {
  private started = false
  private phase: 'idle' | 'active' | 'finished' = 'idle'

  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly robotCode: string,
    private readonly openMsgId: string,
    private readonly openConversationId: string,
    private readonly logger: Pick<Console, 'warn'> = console,
  ) {}

  get available(): boolean {
    return Boolean(this.openMsgId && this.openConversationId)
  }

  private async send(action: 'reply' | 'recall', emotionName: string): Promise<boolean> {
    if (!this.available) return false
    try {
      const token = await dingTalkAccessToken(this.appId, this.appSecret)
      const body = await requestJson(`${DINGTALK_API}/v1.0/robot/emotion/${action}`, {
        method: 'POST',
        token,
        body: {
          robotCode: this.robotCode || this.appId,
          openMsgId: this.openMsgId,
          openConversationId: this.openConversationId,
          emotionType: 2,
          emotionName,
          textEmotion: {
            emotionId: REACTION_TEXT_ID,
            emotionName,
            text: emotionName,
            backgroundId: REACTION_BACKGROUND_ID,
          },
        },
      })
      if (body.success === false) return false
      if (body.errcode !== undefined && Number(body.errcode) !== 0) return false
      return true
    } catch (error) {
      this.logger.warn?.('[eab] 钉钉表情标签失败：', (error as Error).message)
      return false
    }
  }

  async start(): Promise<boolean> {
    if (this.phase !== 'idle') return false
    if (!this.available) {
      this.logger.warn?.('[eab] 钉钉表情标签跳过：缺少 openMsgId 或 openConversationId')
      return false
    }
    this.phase = 'active'
    this.started = await this.send('reply', REACTION_NAME.thinking)
    return this.started
  }

  async finish(ok: boolean): Promise<boolean> {
    if (this.phase === 'finished') return false
    if (this.phase === 'idle') return false
    this.phase = 'finished'
    // 与 dsh-im 一致：先撤回「思考中」，撤回失败重试一次；撤不干净时不叠加终态标签。
    let recalled = await this.send('recall', REACTION_NAME.thinking)
    if (!this.started || !recalled) {
      await sleep(1_000)
      recalled = (await this.send('recall', REACTION_NAME.thinking)) || recalled
    }
    if (!recalled) return false
    return this.send('reply', ok ? REACTION_NAME.done : REACTION_NAME.error)
  }
}
