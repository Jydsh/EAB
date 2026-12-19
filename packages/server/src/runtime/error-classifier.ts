/**
 * Runtime 错误分类（R1）。
 *
 * 只回答两个问题：这次失败能不能重试，该不该计入熔断。分类本身不做重试，
 * 由调用方按类别决定；尤其写操作超时不能自动重放，必须交给人工或对账。
 */

import { EC, EabError } from '@eab/domain'

export type RuntimeErrorCategory =
  | 'transient'
  | 'fixable'
  | 'permanent'
  | 'resource'
  | 'cancelled'
  | 'unknown_side_effect'

export type RuntimeErrorContext = {
  readonly kind?: 'model' | 'tool'
  /** 工具副作用：读、写、外部 API。写/外部超时不能自动重放。 */
  readonly effect?: 'read' | 'write' | 'external'
}

export type RuntimeErrorClass = {
  readonly category: RuntimeErrorCategory
  readonly retryable: boolean
  readonly breakerEligible: boolean
  readonly needsReconcile: boolean
  readonly message: string
}

const TRANSIENT_CODES = new Set<string>([EC.RATE_LIMITED, EC.UPSTREAM, EC.INTERNAL, EC.QUOTA_EXCEEDED])

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return ''
}

function statusOf(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const value = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } }
  for (const candidate of [value.status, value.statusCode, value.response?.status]) {
    const parsed = Number(candidate)
    if (Number.isFinite(parsed) && parsed >= 100) return parsed
  }
  return null
}

function codeOf(error: unknown): string {
  if (error instanceof EabError) return error.code
  if (error && typeof error === 'object') {
    const value = (error as { code?: unknown }).code
    if (typeof value === 'string') return value
  }
  return ''
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : ''
}

function isAbort(error: unknown): boolean {
  return nameOf(error) === 'AbortError' || codeOf(error) === 'ABORT_ERR'
}

function looksLikeTimeout(message: string): boolean {
  return /timeout|timed out|超时|ETIMEDOUT|ESOCKETTIMEDOUT|deadline/i.test(message)
}

function looksLikeNetwork(message: string): boolean {
  return /ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|network|fetch failed|连接重置|连接被拒绝|网络/i.test(message)
}

function looksLikeSchemaOrArgs(message: string): boolean {
  return /schema|参数|必填|required|invalid argument|invalid params|格式|类型错误|missing .*field/i.test(message)
}

function looksLikePermission(message: string): boolean {
  return /forbidden|unauthorized|permission|scope|权限|无权|未授权/i.test(message)
}

function looksLikeResource(message: string): boolean {
  return /lock|locked|busy|queue|队列|并发已满|正在执行|稍后重试|resource temporarily unavailable/i.test(message)
}

function result(
  category: RuntimeErrorCategory,
  message: string,
  _context: RuntimeErrorContext,
): RuntimeErrorClass {
  const retryable = category === 'transient' || category === 'resource'
  return {
    category,
    retryable,
    breakerEligible: category === 'transient' || category === 'unknown_side_effect',
    needsReconcile: category === 'unknown_side_effect',
    message: message.slice(0, 400),
  }
}

export function classifyRuntimeError(
  error: unknown,
  context: RuntimeErrorContext = {},
): RuntimeErrorClass {
  const message = messageOf(error)
  const code = codeOf(error)
  const status = statusOf(error)

  if (isAbort(error) || code === 'EAB_CANCELLED') {
    return result('cancelled', message, context)
  }

  if (code === EC.VALIDATION || code === EC.APPROVAL_REQUIRED) {
    return result('fixable', message, context)
  }
  if (code === EC.AUTH_REQUIRED || code === EC.FORBIDDEN || code === EC.SCOPE_DENIED || code === EC.NOT_FOUND) {
    return result('permanent', message, context)
  }
  if (code === EC.CONFLICT) {
    return result('resource', message, context)
  }
  if (TRANSIENT_CODES.has(code)) {
    return result('transient', message, context)
  }

  if (status !== null) {
    if (status === 401 || status === 403 || status === 404) {
      return result('permanent', message, context)
    }
    if (status === 409) return result('resource', message, context)
    if (status === 400 || status === 422) {
      return result(context.kind === 'tool' ? 'fixable' : 'permanent', message, context)
    }
    if (status === 408 || status === 425 || status === 429) {
      return result('transient', message, context)
    }
    if (status >= 500) return result('transient', message, context)
  }

  if (looksLikeSchemaOrArgs(message)) return result('fixable', message, context)
  if (looksLikePermission(message)) return result('permanent', message, context)
  if (looksLikeResource(message)) return result('resource', message, context)

  if (looksLikeTimeout(message) || looksLikeNetwork(message)) {
    // 写文件、发外部 API 的请求超时，不能假设对方没执行；必须对账而不是自动重放。
    if (context.kind === 'tool' && (context.effect === 'write' || context.effect === 'external')) {
      return result('unknown_side_effect', message, context)
    }
    return result('transient', message, context)
  }

  // 模型供应商的裸错误默认按瞬时处理；工具未知错误不要盲目计入熔断。
  return result(context.kind === 'model' ? 'transient' : 'permanent', message, context)
}

/** 给界面/日志用的人话分类名，不把原始错误内容暴露给用户。 */
export function runtimeErrorCategoryLabel(category: RuntimeErrorCategory): string {
  switch (category) {
    case 'transient':
      return '上游暂时不可用'
    case 'fixable':
      return '参数或前置条件不满足'
    case 'permanent':
      return '请求不被允许或目标不存在'
    case 'resource':
      return '资源繁忙'
    case 'cancelled':
      return '已取消'
    case 'unknown_side_effect':
      return '外部副作用未知，需要对账'
  }
}
