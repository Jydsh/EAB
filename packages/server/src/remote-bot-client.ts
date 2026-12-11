/**
 * 远程 Bot 出站客户端（通用 HTTP 对话适配器）。
 *
 * 边界：
 * - 只做同步一问一答：POST 登记端点，body 里以 `{{message}}` 占位符带入本轮问题；
 * - 鉴权头在注册表解析后传入，不进入错误与审计；
 * - 响应按配置的 `responsePath`（点分路径，索引可写数字）抽取文本；未配置时兜底常见对话字段；
 * - 限制超时与响应体积，避免远端慢响应/大报文拖垮本轮对话。
 */
import { EC, EabError } from '@eab/domain'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000
const MAX_RESPONSE_BYTES = 256 * 1024
const MAX_TEXT_CHARS = 20_000

/** 管理员填的地址原样使用；只允许 http/https，禁止在 URL 内夹带账号密码。 */
export function normalizeBotEndpoint(raw: unknown): string {
  const text = String(raw ?? '').trim()
  if (!text) throw new EabError(EC.VALIDATION, '远程 Bot 地址不能为空')
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new EabError(EC.VALIDATION, '远程 Bot 地址格式不正确', { hint: '填写完整的 http/https 地址' })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EabError(EC.VALIDATION, '远程 Bot 只支持 http/https 地址')
  }
  if (url.username || url.password) {
    throw new EabError(EC.VALIDATION, '远程 Bot 地址不能包含账号密码，凭证请单独登记')
  }
  url.hash = ''
  return url.href
}

function interpolate(value: unknown, message: string): unknown {
  if (typeof value === 'string') {
    return value.includes('{{message}}') ? value.split('{{message}}').join(message) : value
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, message))
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(record)) out[key] = interpolate(child, message)
    return out
  }
  return value
}

/**
 * 构造请求体。模板为空时默认 `{ message }`；模板须是 JSON 对象字符串，
 * 其中任意字符串里的 `{{message}}` 会被替换为本轮问题。
 */
export function buildBotRequestBody(template: string, message: string): Record<string, unknown> {
  const trimmed = String(template ?? '').trim()
  if (!trimmed) return { message }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new EabError(EC.VALIDATION, '远程 Bot 请求体模板不是合法 JSON', {
      hint: '模板须为 JSON 对象；用 {{message}} 占位本轮问题',
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EabError(EC.VALIDATION, '远程 Bot 请求体模板须为 JSON 对象')
  }
  return interpolate(parsed, message) as Record<string, unknown>
}

export interface RemoteBotCallTarget {
  readonly endpoint: string
  readonly headers: Record<string, string>
  readonly body: Record<string, unknown>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** POST 对话端点，返回解析后的 JSON；远端返回纯文本时退化为字符串。 */
export async function callRemoteBot(target: RemoteBotCallTarget): Promise<unknown> {
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1_000, target.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  const innerSignal = target.signal
  innerSignal?.addEventListener('abort', onAbort)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(target.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/plain',
        ...target.headers,
      },
      body: JSON.stringify(target.body),
      signal: controller.signal,
    })
    const text = await response.text()
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new EabError(EC.UPSTREAM, '远程 Bot 响应超过大小上限')
    }
    if (!response.ok) {
      throw new EabError(EC.UPSTREAM, `远程 Bot 返回 HTTP ${response.status}${text ? `：${text.slice(0, 300)}` : ''}`)
    }
    const trimmed = text.trim()
    if (!trimmed) return ''
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return trimmed
    }
  } catch (error) {
    if (error instanceof EabError) throw error
    if (error instanceof Error && error.name === 'AbortError') {
      throw new EabError(EC.UPSTREAM, `远程 Bot 请求超时（${Math.round(timeoutMs / 1000)} 秒）`, {
        hint: '检查远端服务是否在线，或稍后重试',
      })
    }
    throw new EabError(EC.UPSTREAM, `远程 Bot 请求失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
    innerSignal?.removeEventListener('abort', onAbort)
  }
}

function readPath(payload: unknown, path: string): unknown {
  const segments = path.split('.').map((segment) => segment.trim()).filter(Boolean)
  let current: unknown = payload
  for (const segment of segments) {
    if (current && typeof current !== 'object') return undefined
    const record = current as Record<string, unknown>
    if (/^\d+$/.test(segment)) {
      const arr = current as unknown[]
      if (!Array.isArray(arr)) return undefined
      current = arr[Number(segment)]
    } else {
      current = record[segment]
    }
  }
  return current
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const FALLBACK_PATHS = [
  'output_text',
  'output',
  'reply',
  'text',
  'message',
  'answer',
  'content',
  'choices.0.message.content',
  'choices.0.text',
]

function truncate(text: string): string {
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…（已截断）` : text
}

/** 从远端响应抽取最终文本；路径配置优先，兜底常见对话字段，再退化为整体文本。 */
export function extractBotText(payload: unknown, responsePath: string): string {
  const configured = String(responsePath ?? '').trim()
  if (configured) {
    const direct = asText(readPath(payload, configured))
    if (direct) return truncate(direct)
  }
  for (const fallback of FALLBACK_PATHS) {
    const candidate = asText(readPath(payload, fallback))
    if (candidate) return truncate(candidate)
  }
  return truncate(asText(payload))
}
